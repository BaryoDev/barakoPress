import type { ReactNode } from "react";
import { prerender } from "react-dom/static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The second sign-in step for viewers: an account that needs a code, on the password path and on the
 * social path. The CMS is a fetch stub that records what Press really sends it and answers like the
 * CMS does: one 400 for a wrong code, an expired challenge and a locked account. The cookie jar is
 * whatever `next/headers` is told, and every Set-Cookie asserted is the real header.
 */

const SECRET = "a-second-step-secret-that-is-long-enough-0123456789";
const CHALLENGE = "eyJhbGciOiJIUzI1NiJ9.mfa-challenge-claims.mfa-challenge-signature";
const AUTHENTICATOR_CODE = "482913";
const REFRESH = "refresh-token-the-browser-must-never-see";
const SOCIAL_CODE = "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c";
const DEVICE = "dev1ce0cookie0value0from0the0cms0start0route00";
const jwt = (claims: Record<string, unknown>) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signaturepart`;
const tokenFor = (seconds: number, tenant = "t") => jwt({ sub: "u-1", tenant, exp: Math.floor(Date.now() / 1000) + seconds });

type Written = { name: string; value: string; options: Record<string, unknown> };
let jar: Record<string, string> = {};
/** Writes of the viewer cookie, and of the challenge cookie. Every write also goes to `real`, Next's own cookie store. */
let viewerSets: Written[] = [];
let challengeSets: Written[] = [];
/** When set, `cookies().get` does not see the challenge cookie, so only the route's own write can clear it. */
let hideChallenge = false;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let real: any;
vi.mock("next/headers", () => ({
    headers: async () => new Headers({ host: "viewer.example" }),
    cookies: async () => ({
        get: (name: string) => (name in jar && !(hideChallenge && name.endsWith("press-mfa")) ? { name, value: jar[name] } : undefined),
        set: (name: string, value: string, options: Record<string, unknown>) => {
            if (name.endsWith("press-viewer")) viewerSets.push({ name, value, options });
            if (name.endsWith("press-mfa")) challengeSets.push({ name, value, options });
            if (options.maxAge === 0) delete jar[name];
            else jar[name] = value;
            real.set(name, value, options);
        },
    }),
}));
vi.mock("next/navigation", () => ({
    notFound: () => {
        throw Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    },
    redirect: (to: string) => {
        throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { digest: "NEXT_REDIRECT" });
    },
    permanentRedirect: (to: string) => {
        throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { digest: "NEXT_REDIRECT" });
    },
}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/link", () => ({
    default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));

const { MutableRequestCookiesAdapter, appendMutableCookies } = await import("next/dist/server/web/spec-extension/adapters/request-cookies.js");
const { RequestCookies } = await import("next/dist/compiled/@edge-runtime/cookies/index.js");
const { cookieName } = await import("./base-path.js");
const { defineConfig } = await import("./config.js");
const { forgetCachedReads } = await import("./delivery.js");
const { VIEWER_COOKIE } = await import("./viewer.js");
const { sealState } = await import("./viewer-social.js");
const { CHALLENGE_COOKIE, CHALLENGE_SECONDS, openChallenge, sealChallenge } = await import("./viewer-challenge.js");
const { createViewerLoginRoute } = await import("./routes/viewer-login.js");
const { createViewerSocialStartRoute, createViewerSocialCallbackRoute } = await import("./routes/viewer-social.js");
const { createViewerPage } = await import("./screens/page.js");
const { createBlockRegistry } = await import("./blocks/registry.js");

const CMS = "https://cms.test";
const site = { name: "Test", url: "https://test.example" };
const on = defineConfig({ site, cmsUrl: CMS, tenant: "t", viewerSessions: true });
const off = defineConfig({ site, cmsUrl: CMS, tenant: "t" });
const other = defineConfig({ site, cmsUrl: CMS, tenant: "u", viewerSessions: true });

interface Call {
    path: string;
    method: string;
    headers: Headers;
    body: string | null;
}
let calls: Call[] = [];
let loginAnswer: () => Response;
let verifyAnswer: (body: { challengeToken?: string; code?: string }) => Response;
let pageProps: Record<string, unknown>;

const GOOD_VERIFY = () =>
    Response.json({
        token: tokenFor(3600),
        expiry: new Date(Date.now() + 3_600_000).toISOString(),
        refreshToken: REFRESH,
        refreshTokenExpiry: new Date(Date.now() + 86_400_000).toISOString(),
    });
const MFA_REQUIRED = () => Response.json({ requiresMfa: true, mfaChallengeToken: CHALLENGE, message: "Enter the code from your authenticator app." });
const refused = (message: string) => Response.json({ statusCode: 400, message }, { status: 400 });

function cms() {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const body = typeof init?.body === "string" ? init.body : null;
        calls.push({ path: url.pathname, method: init?.method ?? "GET", headers: new Headers(init?.headers), body });
        if (url.pathname === "/api/auth/login") return loginAnswer();
        if (url.pathname === "/api/auth/mfa/verify") return verifyAnswer(JSON.parse(body ?? "{}"));
        if (url.pathname === "/api/auth/providers") return Response.json({ google: true, github: true, facebook: false });
        if (url.pathname === "/api/auth/social/exchange") return socialAnswer();
        if (url.pathname === "/api/public/page/home") {
            return Response.json({ id: "p1", slug: "home", data: { Title: "Home", Blocks: [{ type: "viewerSignIn", props: pageProps }] } });
        }
        return new Response("", { status: 404 });
    });
}
let socialAnswer: () => Response;

const verifies = () => calls.filter((c) => c.path === "/api/auth/mfa/verify");
const providerReads = () => calls.filter((c) => c.path === "/api/auth/providers");

let consoleSpies: { mock: { calls: unknown[][] } }[] = [];
const logged = () => JSON.stringify(consoleSpies.flatMap((s) => s.mock.calls));

beforeEach(() => {
    forgetCachedReads();
    jar = {};
    viewerSets = [];
    challengeSets = [];
    hideChallenge = false;
    real = MutableRequestCookiesAdapter.wrap(new RequestCookies(new Headers()));
    calls = [];
    pageProps = { next: "/members" };
    loginAnswer = MFA_REQUIRED;
    // Like the CMS: a wrong code and an expired challenge are the same 400. It does not refuse a challenge it has seen before.
    verifyAnswer = ({ challengeToken, code }) => {
        if (challengeToken !== CHALLENGE) return refused("Your sign-in session expired. Enter your password again.");
        if (code !== AUTHENTICATOR_CODE) return refused("Invalid code.");
        return GOOD_VERIFY();
    };
    socialAnswer = () => Response.json({ token: null, refreshToken: null, requiresMfa: true, mfaChallengeToken: CHALLENGE, club: "t" });
    vi.stubEnv("PRESS_SECRET", SECRET);
    vi.stubGlobal("fetch", cms());
    consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

const HOST = "viewer.example";
const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    new Request(`http://${HOST}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", host: HOST, "sec-fetch-site": "same-origin", ...headers },
        body: new URLSearchParams(fields).toString(),
    });
const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(`http://${HOST}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", host: HOST, ...headers },
        body: JSON.stringify(body),
    });
const loginForm = () => form("/api/viewer/login", { username: "ana", password: "pw", next: "/members" });
const verifyForm = (fields: Record<string, string>, cookie?: string, headers: Record<string, string> = {}) =>
    form("/api/viewer/login", fields, { ...(cookie ? { cookie } : {}), ...headers });
const startRequest = (query: Record<string, string>) =>
    new Request(`http://${HOST}/api/viewer/social?${new URLSearchParams(query)}`, { headers: { host: HOST, "sec-fetch-site": "same-origin" } });
const callbackRequest = (query: string, cookie: string) =>
    new Request(`http://${HOST}/auth/social${query}`, { headers: { host: HOST, "sec-fetch-site": "cross-site", cookie } });

/** The Set-Cookie lines a browser gets: the response's own, after Next merges in what `cookies().set` wrote. */
const setCookies = (res: Response) => {
    const merged = new Headers(res.headers);
    appendMutableCookies(merged, real);
    return merged.getSetCookie();
};
const cookieNamed = (res: Response, name: string) => setCookies(res).find((c) => c.startsWith(`${name}=`));
/** A cookie a browser deletes: empty, with the Max-Age and the past Expires that survive Next's merge. */
const expectCleared = (line: string | undefined, name: string, path = "/") => {
    expect(line).toBeDefined();
    expect(line).toContain(`${name}=;`);
    expect(line).toContain(`Path=${path}`);
    expect(line).toContain("Max-Age=0");
    expect(line).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
    expect(line).toContain("HttpOnly");
    expect(line).toContain("Secure");
};
/** RFC 6265 path-match: whether a browser sends a cookie of path `cookiePath` to `urlPath`. */
const pathMatches = (cookiePath: string, urlPath: string) =>
    urlPath === cookiePath || (urlPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || urlPath[cookiePath.length] === "/"));

/** The Cookie header a browser holding the challenge cookie sends. */
const held = () => `${cookieName(CHALLENGE_COOKIE)}=${jar[cookieName(CHALLENGE_COOKIE)]}`;

/** The first step on the password path, as a browser does it. Leaves the challenge cookie in the jar. */
async function passwordStep(config = on) {
    const res = await createViewerLoginRoute(config)(loginForm());
    return { res, cookie: held() };
}

/** The whole text a browser or a log could see of a response. */
const everything = async (res: Response) => [await res.clone().text(), ...res.headers.values(), ...setCookies(res)].join("\n");

describe("the first step, on the password path", () => {
    it("holds the challenge in an HttpOnly, Secure, same-site cookie and sends the visitor to the code screen", async () => {
        const { res } = await passwordStep();
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/members?signin=code");
        expect(challengeSets).toHaveLength(1);
        expect(challengeSets[0].name).toBe("__Host-press-mfa");
        expect(challengeSets[0].options).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: CHALLENGE_SECONDS });
        expect(CHALLENGE_SECONDS).toBe(300);
    });

    it("starts no viewer session", async () => {
        const { res } = await passwordStep();
        expect(viewerSets).toHaveLength(0);
        expect(cookieNamed(res, VIEWER_COOKIE)).toBeUndefined();
    });

    it("puts the challenge in no body, header, URL, cookie value or log line", async () => {
        const { res } = await passwordStep();
        expect(await everything(res)).not.toContain("mfa-challenge-claims");
        expect(logged()).not.toContain("mfa-challenge-claims");
        expect(jar[cookieName(CHALLENGE_COOKIE)]).not.toContain("mfa-challenge-claims");
        // Not readable in the cookie either: no part of the sealed value decodes to something holding it.
        const decoded = jar[cookieName(CHALLENGE_COOKIE)].split(".").map((part) => Buffer.from(part, "base64url").toString("latin1")).join("");
        expect(decoded).not.toContain("mfa-challenge-claims");
    });

    it("answers a JSON caller 202 with the step it is at, and the same cookie", async () => {
        const res = await createViewerLoginRoute(on)(json("/api/viewer/login", { username: "ana", password: "pw" }));
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ signedIn: false, step: "code" });
        expect(challengeSets).toHaveLength(1);
    });

    it("tells the visitor the site cannot take a second step when there is no secret to seal the challenge with", async () => {
        vi.stubEnv("PRESS_SECRET", undefined);
        vi.stubEnv("PRESS_PREVIEW_SECRET", undefined);
        const res = await createViewerLoginRoute(on)(loginForm());
        expect(res.headers.get("location")).toBe("/members?signin=mfa");
        expect(challengeSets).toHaveLength(0);
        expect(viewerSets).toHaveLength(0);
    });

    it.each([["a value with a space", "has a space"], ["no value", undefined], ["a number", 7]])(
        "holds nothing, and shows the plain line, when the CMS's challenge is %s",
        async (_name, challenge) => {
            loginAnswer = () => Response.json({ requiresMfa: true, mfaChallengeToken: challenge });
            const res = await createViewerLoginRoute(on)(loginForm());
            expect(res.headers.get("location")).toBe("/members?signin=unavailable");
            expect(challengeSets).toHaveLength(0);
        },
    );

    it("holds a long challenge, such as one carrying role grants, that a smaller bound would have refused", async () => {
        const long = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(2600)}.signature`;
        loginAnswer = () => Response.json({ requiresMfa: true, mfaChallengeToken: long });
        const res = await createViewerLoginRoute(on)(loginForm());
        expect(res.headers.get("location")).toBe("/members?signin=code");
        expect(openChallenge(jar[cookieName(CHALLENGE_COOKIE)], "t", SECRET)?.challenge).toBe(long);
        // The whole Set-Cookie value stays under what a browser keeps.
        const line = cookieNamed(res, CHALLENGE_COOKIE) ?? "";
        expect(line.length).toBeGreaterThan(3000);
        expect(line.length).toBeLessThan(4096);
    });

    it("refuses a challenge too large for a cookie with the plain line, and logs that once without its text", async () => {
        const huge = `eyJhbGciOiJIUzI1NiJ9.${"b".repeat(3000)}.signature`;
        loginAnswer = () => Response.json({ requiresMfa: true, mfaChallengeToken: huge });
        for (let i = 0; i < 2; i++) {
            const res = await createViewerLoginRoute(on)(loginForm());
            expect(res.headers.get("location")).toBe("/members?signin=unavailable");
            expect(await everything(res)).not.toContain(huge);
        }
        expect(challengeSets).toHaveLength(0);
        expect(viewerSets).toHaveLength(0);
        expect(logged().match(/too large for a cookie/g)).toHaveLength(1);
        expect(logged()).not.toContain("bbbbbbbbbb");
    });

    it("clears a challenge left from an earlier attempt when a later sign-in succeeds, and writes nothing when there is none", async () => {
        await passwordStep();
        expect(jar[cookieName(CHALLENGE_COOKIE)]).toBeDefined();
        loginAnswer = () => Response.json({ token: tokenFor(3600), expiry: new Date(Date.now() + 3_600_000).toISOString() });
        const res = await createViewerLoginRoute(on)(loginForm());
        expect(res.headers.get("location")).toBe("/members");
        expect(jar[cookieName(CHALLENGE_COOKIE)]).toBeUndefined();
        expectCleared(cookieNamed(res, CHALLENGE_COOKIE), CHALLENGE_COOKIE);
        challengeSets = [];
        await createViewerLoginRoute(on)(loginForm());
        expect(challengeSets).toHaveLength(0);
    });

    it("is unchanged for a CMS that never asks for a second step", async () => {
        loginAnswer = () => Response.json({ token: tokenFor(3600), expiry: new Date(Date.now() + 3_600_000).toISOString() });
        const res = await createViewerLoginRoute(on)(loginForm());
        expect(res.headers.get("location")).toBe("/members");
        expect(viewerSets).toHaveLength(1);
        expect(challengeSets).toHaveLength(0);
        expect(verifies()).toHaveLength(0);
    });
});

describe("the second step, on the password path", () => {
    it("posts the challenge and the code to the CMS with the tenant and no cookie, then lands on the return path with a viewer session", async () => {
        const { cookie } = await passwordStep();
        const res = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/members");
        expect(verifies()).toHaveLength(1);
        const [call] = verifies();
        expect(call.method).toBe("POST");
        expect(JSON.parse(call.body ?? "")).toEqual({ challengeToken: CHALLENGE, code: AUTHENTICATOR_CODE });
        expect(call.headers.get("x-tenant")).toBe("t");
        expect(call.headers.get("cookie")).toBeNull();
        expect(call.headers.get("authorization")).toBeNull();
        expect(viewerSets).toHaveLength(1);
        expect(viewerSets[0].name).toBe(VIEWER_COOKIE);
        expect(viewerSets[0].options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
        expect(Number(viewerSets[0].options.maxAge)).toBeGreaterThan(3500);
        expect(Number(viewerSets[0].options.maxAge)).toBeLessThanOrEqual(3600);
    });

    it("clears the challenge cookie when the code was right", async () => {
        const { cookie } = await passwordStep();
        const res = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expectCleared(cookieNamed(res, CHALLENGE_COOKIE), CHALLENGE_COOKIE);
        expect(jar[cookieName(CHALLENGE_COOKIE)]).toBeUndefined();
    });

    it("answers no-store with no referrer, and puts neither the challenge, the token nor the refresh token in the response", async () => {
        const { cookie } = await passwordStep();
        const res = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        const out = await everything(res);
        expect(out).not.toContain("mfa-challenge-claims");
        expect(out).not.toContain(REFRESH);
        // Only the viewer cookie holds the token.
        for (const line of setCookies(res).filter((l) => !l.startsWith(`${VIEWER_COOKIE}=`))) expect(line).not.toContain(jar[VIEWER_COOKIE]);
        expect(logged()).not.toContain("mfa-challenge-claims");
        expect(logged()).not.toContain(AUTHENTICATOR_CODE);
    });

    it("answers a JSON caller 200", async () => {
        const { cookie } = await passwordStep();
        const res = await createViewerLoginRoute(on)(json("/api/viewer/login", { code: AUTHENTICATOR_CODE }, { cookie }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ signedIn: true });
        expect(viewerSets).toHaveLength(1);
    });

    it("trims the code at its ends and sends it as typed otherwise", async () => {
        const { cookie } = await passwordStep();
        await createViewerLoginRoute(on)(verifyForm({ code: `  ${AUTHENTICATOR_CODE}  `, next: "/members" }, cookie));
        expect(JSON.parse(verifies()[0].body ?? "").code).toBe(AUTHENTICATOR_CODE);
    });

    describe("ends on the sign-in screen with the one generic line and no viewer cookie", () => {
        /**
         * The redirect, the generic line's reason, no viewer cookie, nothing readable in the response. `kept` says whether the
         * challenge cookie is still the visitor's afterwards, which it is for every refusal the CMS gives, and is not for a
         * cookie that could not be opened.
         */
        const screen = async (res: Response, kept: boolean, path = "/members") => {
            expect(res.status).toBe(303);
            expect(res.headers.get("location")).toBe(`${path}?signin=verify`);
            expect(viewerSets).toHaveLength(0);
            expect(jar[VIEWER_COOKIE]).toBeUndefined();
            if (kept) {
                expect(jar[cookieName(CHALLENGE_COOKIE)]).toBeDefined();
                // Only the write that made it: nothing cleared it, and nothing wrote it again.
                expect(challengeSets).toHaveLength(1);
            } else {
                expectCleared(cookieNamed(res, CHALLENGE_COOKIE), CHALLENGE_COOKIE);
            }
            const out = await everything(res);
            expect(out).not.toContain("mfa-challenge-claims");
            expect(out.toLowerCase()).not.toContain("expired");
            expect(out.toLowerCase()).not.toContain("locked");
            expect(out.toLowerCase()).not.toContain("invalid code");
        };
        const post = (cookie: string, code = AUTHENTICATOR_CODE, config = on) =>
            createViewerLoginRoute(config)(verifyForm({ code, next: "/members" }, cookie));

        it("for a wrong code, keeping the challenge", async () => {
            const { cookie } = await passwordStep();
            await screen(await post(cookie, "000000"), true);
            expect(verifies()).toHaveLength(1);
        });

        it("for a challenge the CMS says has expired, keeping the cookie, which dies by itself", async () => {
            verifyAnswer = () => refused("Your sign-in session expired. Enter your password again.");
            const { cookie } = await passwordStep();
            await screen(await post(cookie), true);
        });

        it("for a challenge whose cookie has expired, clearing it and not asking the CMS", async () => {
            const stale = sealChallenge(CHALLENGE, "/members", "t", SECRET, Date.now() - 10 * 60_000);
            await screen(await post(`${cookieName(CHALLENGE_COOKIE)}=${stale}`), false);
            expect(verifies()).toHaveLength(0);
        });

        it("for no challenge cookie at all, without asking the CMS or the CMS's login, going back to where the form said", async () => {
            const res = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }));
            expect(res.status).toBe(303);
            expect(res.headers.get("location")).toBe("/members?signin=verify");
            expect(viewerSets).toHaveLength(0);
            expect(challengeSets).toHaveLength(0);
            expect(calls.filter((c) => c.path === "/api/auth/login" || c.path === "/api/auth/mfa/verify")).toHaveLength(0);
        });

        it("for a challenge sealed for another tenant, clearing it and not asking the CMS", async () => {
            const { cookie } = await passwordStep(on);
            await screen(await post(cookie, AUTHENTICATOR_CODE, other), false);
            expect(verifies()).toHaveLength(0);
        });

        it("for a token the CMS issued for another tenant, keeping the challenge", async () => {
            verifyAnswer = () => Response.json({ token: tokenFor(3600, "u"), expiry: new Date(Date.now() + 3_600_000).toISOString() });
            const { cookie } = await passwordStep();
            await screen(await post(cookie), true);
            expect(verifies()).toHaveLength(1);
        });

        it("for a token that names no tenant", async () => {
            verifyAnswer = () => Response.json({ token: jwt({ sub: "u-1" }), expiry: new Date(Date.now() + 3_600_000).toISOString() });
            const { cookie } = await passwordStep();
            await screen(await post(cookie), true);
        });

        it("for a locked account, in the same words", async () => {
            verifyAnswer = () => refused("Account is locked due to multiple failed attempts. Please try again in 15 minute(s).");
            const { cookie } = await passwordStep();
            await screen(await post(cookie), true);
        });

        it("for the CMS's sign-in limit, keeping the challenge, and logs only the status", async () => {
            verifyAnswer = () => new Response("Too many requests. Please try again later.", { status: 429, headers: { "retry-after": "900" } });
            const { cookie } = await passwordStep();
            await screen(await post(cookie), true);
            expect(logged()).toContain("429");
            expect(logged()).not.toContain("Too many requests");
        });

        it("for a CMS with no second step route, and logs only the status", async () => {
            verifyAnswer = () => new Response("", { status: 404 });
            const { cookie } = await passwordStep();
            await screen(await post(cookie), true);
            expect(logged()).toContain("404");
        });

        it.each([
            ["a server error", () => new Response("boom", { status: 500 })],
            ["an answer that is not JSON", () => new Response("not json")],
            ["an answer that is not an object", () => Response.json([1])],
            ["a token with a space in it", () => Response.json({ token: "has a space", expiry: new Date(Date.now() + 3_600_000).toISOString() })],
            ["a token that has already run out", () => Response.json({ token: tokenFor(-60), expiry: new Date(Date.now() - 60_000).toISOString() })],
        ])("for %s", async (_name, answer) => {
            verifyAnswer = answer;
            const { cookie } = await passwordStep();
            await screen(await post(cookie), true);
        });

        it("for a CMS that cannot be reached", async () => {
            const { cookie } = await passwordStep();
            vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("down"))));
            await screen(await post(cookie), true);
        });

        const badCodes: [string, Record<string, string>][] = [
            ["no code", {}],
            ["an empty code", { code: "" }],
            ["a code of spaces", { code: "   " }],
            ["a code that is too long", { code: "1".repeat(65) }],
        ];
        it.each(badCodes)("for %s, without asking the CMS, keeping the challenge", async (_name, fields) => {
            const { cookie } = await passwordStep();
            // `code` is what makes it a second step, so the no-code case carries an empty one.
            await screen(await createViewerLoginRoute(on)(verifyForm({ code: "", ...fields, next: "/members" }, cookie)), true);
            expect(verifies()).toHaveLength(0);
        });

        it("for two challenge cookies, which someone else must have written, clearing them and not asking the CMS", async () => {
            const { cookie } = await passwordStep();
            await screen(await post(`${cookie}; ${cookie}`), false);
            expect(verifies()).toHaveLength(0);
        });
    });

    it("keeps the code form up for three wrong codes in a row, each one a call to the CMS and none a new password sign-in", async () => {
        const { cookie } = await passwordStep();
        const logins = () => calls.filter((c) => c.path === "/api/auth/login").length;
        expect(logins()).toBe(1);
        for (const attempt of [1, 2, 3]) {
            const res = await createViewerLoginRoute(on)(verifyForm({ code: `00000${attempt}`, next: "/members" }, cookie));
            expect(res.headers.get("location")).toBe("/members?signin=verify");
            expect(verifies()).toHaveLength(attempt);
            expect(jar[cookieName(CHALLENGE_COOKIE)]).toBeDefined();
            expect(challengeSets).toHaveLength(1);
        }
        expect(logins()).toBe(1);
        // The form is still the code form, with the one line.
        pageProps = { next: "/members", error: "verify" };
        const out = await new Response((await prerender(await createViewerPage(on, createBlockRegistry(on, []))({ params: Promise.resolve({ slug: "home" }), searchParams: Promise.resolve({}) }))).prelude).text();
        expect(out).toContain("viewer-second-step");
        expect(out.match(/role="alert"/g)).toHaveLength(1);
        // And the right code still finishes it.
        const done = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(done.headers.get("location")).toBe("/members");
        expect(viewerSets).toHaveLength(1);
    });

    it("clears the challenge cookie itself on a good code, not only through the session writer", async () => {
        const { cookie } = await passwordStep();
        // With the cookie hidden from `cookies().get`, `openSession` finds none to clear, so what clears it is the route's own write.
        hideChallenge = true;
        challengeSets = [];
        const res = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(res.headers.get("location")).toBe("/members");
        expect(challengeSets).toHaveLength(1);
        expect(challengeSets[0].options.maxAge).toBe(0);
        expectCleared(cookieNamed(res, CHALLENGE_COOKIE), CHALLENGE_COOKIE);
    });

    it("works on a site with no tenant, which binds the challenge to the empty tenant", async () => {
        const bare = defineConfig({ site, cmsUrl: CMS, viewerSessions: true });
        verifyAnswer = () => Response.json({ token: tokenFor(3600, "anything"), expiry: new Date(Date.now() + 3_600_000).toISOString() });
        const { cookie } = await passwordStep(bare);
        expect(openChallenge(jar[cookieName(CHALLENGE_COOKIE)], "", SECRET)).toEqual({ challenge: CHALLENGE, path: "/members" });
        const res = await createViewerLoginRoute(bare)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(res.headers.get("location")).toBe("/members");
        expect(verifies()[0].headers.get("x-tenant")).toBeNull();
        expect(viewerSets).toHaveLength(1);
        // A challenge sealed for a tenant does not open on it, and the other way round.
        const sealedForT = `${cookieName(CHALLENGE_COOKIE)}=${sealChallenge(CHALLENGE, "/members", "t", SECRET)}`;
        const refusedRes = await createViewerLoginRoute(bare)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, sealedForT));
        expect(refusedRes.headers.get("location")).toBe("/members?signin=verify");
        expect(verifies()).toHaveLength(1);
    });

    it("answers a JSON caller 401 for a refusal and 502 when the CMS did not answer, in the same words either way", async () => {
        const { cookie } = await passwordStep();
        const refusedRes = await createViewerLoginRoute(on)(json("/api/viewer/login", { code: "000000" }, { cookie }));
        expect(refusedRes.status).toBe(401);
        expect(await refusedRes.json()).toEqual({ error: "invalid" });
        verifyAnswer = () => new Response("boom", { status: 500 });
        const { cookie: again } = await passwordStep();
        const down = await createViewerLoginRoute(on)(json("/api/viewer/login", { code: AUTHENTICATOR_CODE }, { cookie: again }));
        expect(down.status).toBe(502);
        expect(await down.json()).toEqual({ error: "unavailable" });
    });

    it("sends a visitor back with no reason, asking the CMS nothing, when they use a different account", async () => {
        const { cookie } = await passwordStep();
        const res = await createViewerLoginRoute(on)(verifyForm({ cancel: "1", next: "/members" }, cookie));
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/members");
        expect(verifies()).toHaveLength(0);
        expect(viewerSets).toHaveLength(0);
        expectCleared(cookieNamed(res, CHALLENGE_COOKIE), CHALLENGE_COOKIE);
    });

    it("keeps the return path on this site whatever the form says", async () => {
        const res = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "//evil.example/x" }));
        expect(res.headers.get("location")).toBe("/?signin=verify");
        const encoded = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/%2f%2fevil.example" }));
        expect(encoded.headers.get("location")).toBe("/?signin=verify");
    });

    it("refuses a post from another site and leaves the challenge where it is", async () => {
        const { cookie } = await passwordStep();
        const res = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie, { "sec-fetch-site": "cross-site" }));
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "cross-site" });
        expect(verifies()).toHaveLength(0);
        // Nothing wrote the challenge cookie again, to clear it or otherwise, and it is still there for the visitor's own tab.
        expect(challengeSets).toHaveLength(1);
        expect(jar[cookieName(CHALLENGE_COOKIE)]).toBeDefined();
    });

    it("answers 404, and touches no cookie, unless the config turns viewer sessions on", async () => {
        const res = await createViewerLoginRoute(off)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }));
        expect(res.status).toBe(404);
        expect(verifies()).toHaveLength(0);
        expect(challengeSets).toHaveLength(0);
    });

});

describe("who is signing in", () => {
    const RENDERER_KEY = "renderer-key-for-tests-0123456789abcdef"; // allow-secret test fixture
    const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
    const behindProxy = defineConfig({ site, cmsUrl: CMS, tenant: "t", viewerSessions: true, sites: { visitorIpHeader: "X-Real-IP" } });
    const visitor = { "x-real-ip": "203.0.113.9", "user-agent": UA, "x-device-id": "device-abc-123" };
    const loginCalls = () => calls.filter((c) => c.path === "/api/auth/login");

    it("sends the visitor's address, user agent and device id with the password and with the code when the renderer key is set", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", RENDERER_KEY);
        const first = await createViewerLoginRoute(behindProxy)(form("/api/viewer/login", { username: "ana", password: "pw", next: "/members" }, visitor));
        expect(first.status).toBe(303);
        const second = await createViewerLoginRoute(behindProxy)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, held(), visitor));
        expect(second.headers.get("location")).toBe("/members");
        for (const sent of [loginCalls()[0].headers, verifies()[0].headers]) {
            expect(sent.get("x-barako-renderer-key")).toBe(RENDERER_KEY);
            expect(sent.get("x-barako-visitor-ip")).toBe("203.0.113.9");
            expect(sent.get("user-agent")).toBe(UA);
            expect(sent.get("x-device-id")).toBe("device-abc-123");
        }
    });

    it("sends none of the three with the password or with the code when the renderer key is not set", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", undefined);
        await createViewerLoginRoute(behindProxy)(form("/api/viewer/login", { username: "ana", password: "pw", next: "/members" }, visitor));
        await createViewerLoginRoute(behindProxy)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, held(), visitor));
        expect(loginCalls()).toHaveLength(1);
        expect(verifies()).toHaveLength(1);
        for (const sent of [loginCalls()[0].headers, verifies()[0].headers]) {
            expect(sent.get("x-barako-renderer-key")).toBeNull();
            expect(sent.get("x-barako-visitor-ip")).toBeNull();
            expect(sent.get("user-agent")).toBeNull();
            expect(sent.get("x-device-id")).toBeNull();
        }
    });

    it("logs none of the three", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", RENDERER_KEY);
        verifyAnswer = () => new Response("", { status: 502 });
        await createViewerLoginRoute(behindProxy)(form("/api/viewer/login", { username: "ana", password: "pw", next: "/members" }, visitor));
        await createViewerLoginRoute(behindProxy)(verifyForm({ code: AUTHENTICATOR_CODE }, held(), visitor));
        expect(logged()).toContain("the CMS answered the second step with 502");
        for (const value of ["203.0.113.9", UA, "device-abc-123"]) expect(logged()).not.toContain(value);
    });
});

describe("the second step on a plain http CMS", () => {
    const plain = defineConfig({ site, cmsUrl: "http://api:8080", tenant: "t", viewerSessions: true });

    it("posts the code to a host CMS_TRUSTED_HTTP_HOSTS lists, and starts a viewer session", async () => {
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "api");
        const { cookie } = await passwordStep(plain);
        const res = await createViewerLoginRoute(plain)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(res.headers.get("location")).toBe("/members");
        expect(verifies()).toHaveLength(1);
        expect(viewerSets).toHaveLength(1);
    });

    it("posts nothing once the host is no longer listed", async () => {
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "api");
        const { cookie } = await passwordStep(plain);
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "api.example.com");
        await createViewerLoginRoute(plain)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(verifies()).toHaveLength(0);
        expect(viewerSets).toHaveLength(0);
    });

    it("answers the first step as unavailable, with no challenge held, while the list is unset", async () => {
        await passwordStep(plain);
        expect(challengeSets).toHaveLength(0);
        expect(calls.filter((c) => c.path === "/api/auth/login")).toHaveLength(0);
    });
});

describe("the second step, on the social path", () => {
    const state = async () => {
        const res = await createViewerSocialStartRoute(on)(startRequest({ provider: "google", next: "/members" }));
        const line = res.headers.getSetCookie().find((c) => c.startsWith(`${cookieName("__Host-press-social")}=`)) ?? "";
        return line.split(";")[0].split("=").slice(1).join("=");
    };
    const callback = async (config = on) =>
        createViewerSocialCallbackRoute(config)(
            callbackRequest(`?code=${SOCIAL_CODE}`, `${cookieName("__Host-press-social")}=${await state()}; social_device=${DEVICE}`),
        );

    it("leads to the same code screen as the password path, with no viewer session", async () => {
        const res = await callback();
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/members?signin=code#");
        expect(viewerSets).toHaveLength(0);
        expect(openChallenge(jar[cookieName(CHALLENGE_COOKIE)], "t", SECRET)).toEqual({ challenge: CHALLENGE, path: "/members" });
        expect(await everything(res)).not.toContain("mfa-challenge-claims");
    });

    it("finishes with the code, and lands on the return path with a viewer session", async () => {
        await callback();
        const res = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, held()));
        expect(res.headers.get("location")).toBe("/members");
        expect(viewerSets).toHaveLength(1);
        expect(JSON.parse(verifies()[0].body ?? "")).toEqual({ challengeToken: CHALLENGE, code: AUTHENTICATOR_CODE });
    });

    it("holds no challenge for a club that is not this site's tenant", async () => {
        socialAnswer = () => Response.json({ requiresMfa: true, mfaChallengeToken: CHALLENGE, club: "u" });
        const res = await callback();
        expect(res.headers.get("location")).toBe("/members?signin=social#");
        expect(challengeSets).toHaveLength(0);
    });

    it("ends on the sign-in screen for a wrong code after a provider sign-in", async () => {
        await callback();
        const res = await createViewerLoginRoute(on)(verifyForm({ code: "000000", next: "/members" }, held()));
        expect(res.headers.get("location")).toBe("/members?signin=verify");
        expect(viewerSets).toHaveLength(0);
    });
});

describe("the sealed cookie", () => {
    const sealed = () => sealChallenge(CHALLENGE, "/members", "t", SECRET);

    it("opens for the tenant and secret it was sealed for, to the challenge and the path", () => {
        expect(openChallenge(sealed(), "t", SECRET)).toEqual({ challenge: CHALLENGE, path: "/members" });
    });

    it("does not open for another secret, another tenant or a value someone changed", () => {
        expect(openChallenge(sealed(), "t", `${SECRET}x`)).toBeNull();
        expect(openChallenge(sealed(), "u", SECRET)).toBeNull();
        expect(openChallenge(sealed(), "t", null)).toBeNull();
        expect(openChallenge(null, "t", SECRET)).toBeNull();
        const [iv, body, tag] = sealed().split(".");
        const flipped = `${body.startsWith("A") ? "B" : "A"}${body.slice(1)}`;
        expect(openChallenge(`${iv}.${flipped}.${tag}`, "t", SECRET)).toBeNull();
        expect(openChallenge(`${iv}.${body}.${tag.startsWith("A") ? "B" : "A"}${tag.slice(1)}`, "t", SECRET)).toBeNull();
        expect(openChallenge("not.a.cookie", "t", SECRET)).toBeNull();
    });

    it("is not the state cookie, which the same secret also signs", () => {
        expect(openChallenge(sealState("/members", "t", SECRET), "t", SECRET)).toBeNull();
    });

    it("expires with the CMS's challenge, and is refused when its expiry is further off than that", () => {
        const now = Date.now();
        expect(openChallenge(sealChallenge(CHALLENGE, "/members", "t", SECRET, now), "t", SECRET, now + (CHALLENGE_SECONDS - 5) * 1000)).not.toBeNull();
        expect(openChallenge(sealChallenge(CHALLENGE, "/members", "t", SECRET, now), "t", SECRET, now + (CHALLENGE_SECONDS + 5) * 1000)).toBeNull();
        expect(openChallenge(sealChallenge(CHALLENGE, "/members", "t", SECRET, now + 3_600_000), "t", SECRET, now)).toBeNull();
    });

    it("does not open for a challenge that is not shaped like one, or a return path that is not safe to follow", () => {
        expect(openChallenge(sealChallenge("has a space", "/members", "t", SECRET), "t", SECRET)).toBeNull();
        expect(openChallenge(sealChallenge(CHALLENGE, "//evil.example", "t", SECRET), "t", SECRET)).toBeNull();
        expect(openChallenge(sealChallenge(CHALLENGE, "/%2f%2fevil.example", "t", SECRET), "t", SECRET)).toBeNull();
    });
});

describe("under a base path", () => {
    it("scopes the cookie to the prefix under the other prefix, and the verify route is under it", async () => {
        vi.stubEnv("BASE_PATH", "/kape-ana");
        const { res, cookie } = await passwordStep();
        expect(res.headers.get("location")).toBe("/kape-ana/members?signin=code");
        expect(challengeSets[0].name).toBe("__Secure-press-mfa");
        expect(challengeSets[0].options).toMatchObject({ path: "/kape-ana", httpOnly: true, secure: true });
        expect(pathMatches(String(challengeSets[0].options.path), "/kape-ana/api/viewer/login")).toBe(true);
        const done = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(done.headers.get("location")).toBe("/kape-ana/members");
        expectCleared(cookieNamed(done, "__Secure-press-mfa"), "__Secure-press-mfa", "/kape-ana");
    });

    it("works under a base path of /api, which the CMS's own routes also start with", async () => {
        vi.stubEnv("BASE_PATH", "/api");
        const { res, cookie } = await passwordStep();
        expect(res.headers.get("location")).toBe("/api/members?signin=code");
        expect(challengeSets[0].options).toMatchObject({ path: "/api" });
        expect(pathMatches("/api", "/api/api/viewer/login")).toBe(true);
        const done = await createViewerLoginRoute(on)(verifyForm({ code: AUTHENTICATOR_CODE, next: "/members" }, cookie));
        expect(done.headers.get("location")).toBe("/api/members");
        const failed = await createViewerLoginRoute(on)(verifyForm({ code: "000000", next: "/members" }, cookie));
        expect(failed.headers.get("location")).toBe("/api/members?signin=verify");
    });
});

describe("the sign-in block", () => {
    const args = { params: Promise.resolve({ slug: "home" }), searchParams: Promise.resolve({}) };
    const html = async (config = on) =>
        (await new Response((await prerender(await createViewerPage(config, createBlockRegistry(config, []))(args))).prelude).text()).replaceAll("<!-- -->", "");

    it("draws the code form in place of the password form and the provider links while a challenge is held", async () => {
        await passwordStep();
        forgetCachedReads();
        const out = await html();
        expect(out).toContain('data-press="viewer-second-step"');
        expect(out).toContain('action="/api/viewer/login"');
        expect(out).toContain('name="code"');
        expect(out).toMatch(/autocomplete="one-time-code"/i);
        expect(out).toMatch(/name="next" value="\/members"/);
        expect(out).toContain("Verify");
        expect(out).not.toContain('name="password"');
        expect(out).not.toContain("viewer-sign-in");
        expect(out).not.toContain("Continue with");
        expect(providerReads()).toHaveLength(0);
    });

    it("draws a button that goes back, which posts without a code", async () => {
        await passwordStep();
        const out = await html();
        // React does not keep the order the attributes were written in, so each is checked on its own.
        const cancel = out.match(/<button[^>]*name="cancel"[^>]*>/)?.[0] ?? "";
        expect(cancel).toMatch(/value="1"/);
        expect(out).toMatch(/formnovalidate/i);
    });

    it("holds nothing of the challenge in the page", async () => {
        await passwordStep();
        const out = await html();
        expect(out).not.toContain("mfa-challenge-claims");
        expect(out).not.toContain(jar[cookieName(CHALLENGE_COOKIE)]);
    });

    it("shows no error line on the way in from the first step", async () => {
        await passwordStep();
        pageProps = { next: "/members", error: "code" };
        expect(await html()).not.toContain('role="alert"');
    });

    it("draws the password form and one generic line when the code screen was asked for and no challenge is held", async () => {
        pageProps = { next: "/members", error: "code" };
        const out = await html();
        expect(out).toContain('data-press="viewer-sign-in"');
        expect(out).not.toContain("viewer-second-step");
        expect(out).toContain("Could not sign in. Try again.");
        expect(out.match(/role="alert"/g)).toHaveLength(1);
    });

    it("keeps the code form, with the one generic line, after a failed code while the challenge is held", async () => {
        await passwordStep();
        pageProps = { next: "/members", error: "verify" };
        const out = await html();
        expect(out).toContain('data-press="viewer-second-step"');
        expect(out).not.toContain('name="password"');
        expect(out).toContain("Could not sign in. Try again.");
        expect(out.match(/role="alert"/g)).toHaveLength(1);
    });

    it("draws the password form and the generic line after a failed second step once the challenge is gone", async () => {
        pageProps = { next: "/members", error: "verify" };
        const out = await html();
        expect(out).toContain('data-press="viewer-sign-in"');
        expect(out).toContain("Could not sign in. Try again.");
        expect(out.match(/role="alert"/g)).toHaveLength(1);
    });

    it("says what to do when the site cannot take a second step", async () => {
        pageProps = { next: "/members", error: "mfa" };
        expect(await html()).toContain("which this site is not set up for. Sign in another way.");
    });

    it("draws the password form when the cookie in the jar is for another tenant or cannot be opened", async () => {
        jar[cookieName(CHALLENGE_COOKIE)] = sealChallenge(CHALLENGE, "/members", "u", SECRET);
        expect(await html()).toContain('data-press="viewer-sign-in"');
        jar[cookieName(CHALLENGE_COOKIE)] = "not-a-sealed-value";
        expect(await html()).toContain('data-press="viewer-sign-in"');
    });

    it("draws the password form when there is no secret to open the cookie with", async () => {
        jar[cookieName(CHALLENGE_COOKIE)] = sealChallenge(CHALLENGE, "/members", "t", SECRET);
        vi.stubEnv("PRESS_SECRET", undefined);
        vi.stubEnv("PRESS_PREVIEW_SECRET", undefined);
        expect(await html()).toContain('data-press="viewer-sign-in"');
    });

    it("posts the code form under the base path, including a base path of /api", async () => {
        vi.stubEnv("BASE_PATH", "/kape-ana");
        await passwordStep();
        expect(await html()).toContain('action="/kape-ana/api/viewer/login"');
        vi.stubEnv("BASE_PATH", "/api");
        jar = {};
        await passwordStep();
        expect(await html()).toContain('action="/api/api/viewer/login"');
    });

    it("keeps the return path in the form on this site whatever an editor wrote in next", async () => {
        await passwordStep();
        pageProps = { next: "//evil.example" };
        const out = await html();
        expect(out).not.toContain("evil.example");
        expect(out).toMatch(/name="next" value="\/"/);
    });
});
