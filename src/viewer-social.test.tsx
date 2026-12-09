import type { ReactNode } from "react";
import { prerender } from "react-dom/static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Social sign-in for viewers: the start route, the callback, the state cookie and the buttons.
 * The CMS is a fetch stub that records what Press really sends it, and the viewer cookie jar is
 * whatever `next/headers` is told. Every Set-Cookie asserted on the redirects is the real header.
 */

const SECRET = "a-social-secret-that-is-long-enough-0123456789";
const CODE = "q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c";
const DEVICE = "dev1ce0cookie0value0from0the0cms0start0route00";
const REFRESH = "refresh-token-the-browser-must-never-see";
const CHALLENGE = "mfa-challenge-token-the-browser-must-never-see";
const jwt = (claims: Record<string, unknown>) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signaturepart`;
const tokenFor = (seconds: number, tenant = "t") => jwt({ sub: "u-1", tenant, exp: Math.floor(Date.now() / 1000) + seconds });

type Written = { name: string; value: string; options: Record<string, unknown> };
let jar: Record<string, string> = {};
/** Writes of the viewer cookie only. Every write also goes to `real`, which is Next's own cookie store. */
let sets: Written[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let real: any;
vi.mock("next/headers", () => ({
    headers: async () => new Headers({ host: "viewer.example" }),
    cookies: async () => ({
        get: (name: string) => (name in jar ? { name, value: jar[name] } : undefined),
        set: (name: string, value: string, options: Record<string, unknown>) => {
            if (name.endsWith("press-viewer")) sets.push({ name, value, options });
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
const { forgetCachedReads, cacheTagFor, authProviders } = await import("./delivery.js");
const { VIEWER_COOKIE, signIn, signOut } = await import("./viewer.js");
const { returnPath } = await import("./site-path.js");
const { sealState, openState, SOCIAL_COOKIE } = await import("./viewer-social.js");
const { CHALLENGE_COOKIE, openChallenge } = await import("./viewer-challenge.js");
const { createViewerSocialStartRoute, createViewerSocialCallbackRoute } = await import("./routes/viewer-social.js");
const { createViewerPage } = await import("./screens/page.js");
const { createBlockRegistry } = await import("./blocks/registry.js");

const CMS = "https://cms.test";
const site = { name: "Test", url: "https://test.example" };
const on = defineConfig({ site, cmsUrl: CMS, tenant: "t", viewerSessions: true });
const off = defineConfig({ site, cmsUrl: CMS, tenant: "t" });
const other = defineConfig({ site, cmsUrl: CMS, tenant: "u", viewerSessions: true });
const quick = defineConfig({ site, cmsUrl: CMS, tenant: "t", viewerSessions: true, cmsTimeoutMs: 40 });

interface Call {
    path: string;
    search: string;
    method: string;
    headers: Headers;
    body: string | null;
    init: RequestInit | undefined;
}
let calls: Call[] = [];
let providersAnswer: () => Response | Promise<Response>;
let exchangeAnswer: (code: string, cookie: string | null) => Response | Promise<Response>;
const spent = new Set<string>();

const PROVIDERS = { facebook: false, google: true, linkedin: true, github: true, oidc: [{ name: "corp", displayName: "Corp" }] };
const GOOD = () =>
    Response.json({ token: tokenFor(7200), refreshToken: REFRESH, requiresMfa: false, mfaChallengeToken: null, club: "t" });

function cms() {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const body = typeof init?.body === "string" ? init.body : null;
        calls.push({ path: url.pathname, search: url.search, method: init?.method ?? "GET", headers: new Headers(init?.headers), body, init });
        if (url.pathname === "/api/auth/providers") return providersAnswer();
        if (url.pathname === "/api/auth/social/exchange") return exchangeAnswer((JSON.parse(body ?? "{}") as { code: string }).code, new Headers(init?.headers).get("cookie"));
        if (url.pathname === "/api/auth/login") return Response.json({ token: tokenFor(3600), expiry: new Date(Date.now() + 3_600_000).toISOString() });
        if (url.pathname === "/api/public/page/home") {
            return Response.json({
                id: "p1",
                slug: "home",
                data: { Title: "Home", Blocks: [{ type: "viewerSignIn", props: { next: "/members", error: "social" } }] },
            });
        }
        return new Response("", { status: 404 });
    });
}

const exchanges = () => calls.filter((c) => c.path === "/api/auth/social/exchange");
const providerReads = () => calls.filter((c) => c.path === "/api/auth/providers");

let consoleSpies: { mock: { calls: unknown[][] } }[] = [];
const logged = () => JSON.stringify(consoleSpies.flatMap((s) => s.mock.calls));

beforeEach(() => {
    forgetCachedReads();
    jar = {};
    sets = [];
    real = MutableRequestCookiesAdapter.wrap(new RequestCookies(new Headers()));
    calls = [];
    spent.clear();
    providersAnswer = () => Response.json(PROVIDERS);
    // Like the CMS: a code works once, and only with the device cookie it was made for.
    exchangeAnswer = (code, cookie) => {
        if (code !== CODE || spent.has(code) || cookie !== `social_device=${DEVICE}`) return Response.json({ statusCode: 400, message: "The sign-in code is not valid. Please sign in again." }, { status: 400 });
        spent.add(code);
        return GOOD();
    };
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
const startRequest = (query: Record<string, string>, headers: Record<string, string> = {}) =>
    new Request(`http://${HOST}/api/viewer/social?${new URLSearchParams(query)}`, {
        headers: { host: HOST, "sec-fetch-site": "same-origin", ...headers },
    });
const callbackRequest = (query: string, cookie?: string, extra: Record<string, string> = {}) =>
    new Request(`http://${HOST}/auth/social${query}`, { headers: { host: HOST, "sec-fetch-site": "cross-site", ...(cookie ? { cookie } : {}), ...extra } });

/** The Set-Cookie lines a browser gets: the response's own, after Next merges in what `cookies().set` wrote. */
const setCookies = (res: Response) => {
    const merged = new Headers(res.headers);
    appendMutableCookies(merged, real);
    return merged.getSetCookie();
};
const cookieNamed = (res: Response, name: string) => setCookies(res).find((c) => c.startsWith(`${name}=`));
const stateValue = (res: Response) => cookieNamed(res, cookieName(SOCIAL_COOKIE))?.split(";")[0].slice(cookieName(SOCIAL_COOKIE).length + 1) ?? "";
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

/** Starts a sign-in as a browser would, and returns the state cookie the route set. */
async function begin(next = "/members", provider = "google", config = on) {
    const res = await createViewerSocialStartRoute(config)(startRequest({ provider, next }));
    return { res, state: stateValue(res) };
}

const cookieHeader = (state: string, device: string | null = DEVICE) =>
    [`${cookieName(SOCIAL_COOKIE)}=${state}`, device === null ? "" : `social_device=${device}`, `${VIEWER_COOKIE}=old-session`, "theme=dark"].filter(Boolean).join("; ");

/** A Cookie header built from raw pairs, in the order given. */
const rawCookies = (...pairs: string[]) => pairs.join("; ");

/** A whole good sign-in: start, then the callback with the cookies the browser would hold. */
async function signedIn(next = "/members", config = on) {
    const { state } = await begin(next, "google", config);
    return createViewerSocialCallbackRoute(config)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
}

describe("the start route", () => {
    it("answers 404 and does nothing when viewer sessions are off", async () => {
        const res = await createViewerSocialStartRoute(off)(startRequest({ provider: "google", next: "/" }));
        expect(res.status).toBe(404);
        expect(calls).toHaveLength(0);
        expect(setCookies(res)).toEqual([]);
    });

    it("holds one return path per browser, so two overlapping sign-ins land on the page of the last one started", async () => {
        // The CMS takes no value from here to hand back, so a callback cannot say which start it answers.
        const first = await begin("/orders", "google");
        const second = await begin("/profile", "github");
        expect(cookieNamed(first.res, SOCIAL_COOKIE)?.split("=")[0]).toBe(cookieNamed(second.res, SOCIAL_COOKIE)?.split("=")[0]);
        // The browser replaced the first cookie with the second, so that is the one the first tab's callback sends.
        const done = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(second.state)));
        expect(done.headers.get("location")).toBe("/profile");
        expect(jar[VIEWER_COOKIE]).toBeDefined();
    });

    it("sends the visitor to the CMS start route on this host, with the tenant, and sets the state cookie", async () => {
        const { res } = await begin("/members", "github");
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/api/auth/github/start?club=t");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        expect(setCookies(res)).toHaveLength(1);
        expect(setCookies(res)[0]).toMatch(/^__Host-press-social=[\w-]+\.[\w-]{43}; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    });

    it("builds the location from fixed parts, never from the Host header or the query", async () => {
        const res = await createViewerSocialStartRoute(on)(startRequest({ provider: "google", next: "https://evil.example/" }, { host: "evil.example" }));
        expect(res.headers.get("location")).toBe("/api/auth/google/start?club=t");
        expect(res.headers.get("location")).not.toContain("evil");
    });

    it("asks the CMS which providers the tenant offers, with the tenant, and only then redirects", async () => {
        await begin("/members", "google");
        expect(providerReads()).toHaveLength(1);
        expect(providerReads()[0].search).toBe("?club=t");
        expect(providerReads()[0].headers.get("x-tenant")).toBe("t");
        expect(providerReads()[0].init?.signal).toBeInstanceOf(AbortSignal);
    });

    it.each([["linkedin"], ["facebook"], ["corp"], ["oidc"], ["../google"], ["google/../x"], ["GOOGLE"], [""], ["google\r\nSet-Cookie: a=b"]])(
        "does not redirect for the provider %j",
        async (provider) => {
            const res = await createViewerSocialStartRoute(on)(startRequest({ provider, next: "/members" }));
            expect(res.status).toBe(303);
            // Listed by the CMS and unknown to this site (linkedin, oidc), or not listed (facebook), or not a name at all.
            expect(res.headers.get("location")).toBe("/members?signin=social");
            expect(setCookies(res)).toEqual([]);
        },
    );

    it("answers with the sign-in screen when the provider list cannot be read", async () => {
        const notAnObject = [null, [], "google", 7, true].map((value) => () => Response.json(value));
        for (const answer of [() => new Response("", { status: 500 }), () => new Response("not json", { status: 200 }), () => Promise.reject(new Error("down")), ...notAnObject]) {
            forgetCachedReads();
            providersAnswer = answer;
            const res = await createViewerSocialStartRoute(on)(startRequest({ provider: "google", next: "/members" }));
            expect(res.status).toBe(303);
            expect(res.headers.get("location")).toBe("/members?signin=social");
            expect(setCookies(res)).toEqual([]);
        }
    });

    it("refuses a request that a page on another site started", async () => {
        const res = await createViewerSocialStartRoute(on)(startRequest({ provider: "google", next: "/" }, { "sec-fetch-site": "cross-site" }));
        expect(res.status).toBe(403);
        expect(calls).toHaveLength(0);
        expect(setCookies(res)).toEqual([]);
    });

    it("is off when there is no secret to sign the state cookie with", async () => {
        vi.stubEnv("PRESS_SECRET", undefined);
        vi.stubEnv("PRESS_PREVIEW_SECRET", undefined);
        const res = await createViewerSocialStartRoute(on)(startRequest({ provider: "google", next: "/members" }));
        expect(res.headers.get("location")).toBe("/members?signin=social");
        expect(setCookies(res)).toEqual([]);
        expect(calls).toHaveLength(0);
    });
});

describe("where the visitor goes after sign-in", () => {
    const refused = ["//evil.example", "https://evil.example", "/\\evil.example", "/%2f%2fevil.example", "/%2F%2Fevil.example", "/%5cevil.example", "/members\nSet-Cookie: a=b", "/%0d%0aSet-Cookie:a=b", "/" + "a".repeat(600), "/" + "\u754c".repeat(60), "/" + "a".repeat(512), "evil.example", "javascript:alert(1)", "/%zz"];

    it.each(refused.map((v) => [v]))("falls back to / for %j", (value) => {
        expect(returnPath(value)).toBe("/");
    });

    it.each(refused.map((v) => [v]))("ends a good sign-in at / for %j", async (value) => {
        const res = await signedIn(value);
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/");
        expect(jar[VIEWER_COOKIE]).toBeDefined();
    });

    it("measures the path the way it is kept, so a path the start signs is one the callback opens", async () => {
        // 56 three-byte characters are 504 characters once written out, and 60 are 540: the second is past what either end keeps.
        const wide = "/" + "\u754c".repeat(56);
        const longest = "/" + "a".repeat(511);
        expect(returnPath(wide)).toBe(`/${"%E7%95%8C".repeat(56)}`);
        expect(returnPath(longest)).toBe(longest);
        for (const next of [wide, longest]) {
            const { state } = await begin(next);
            expect(state.length).toBeLessThan(2048);
            const res = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
            expect(res.headers.get("location")).toBe(returnPath(next));
            expect(jar[VIEWER_COOKIE]).toBeDefined();
            jar = {};
            spent.clear();
        }
    });

    it("keeps a path on this site as it was written", () => {
        for (const value of ["/", "/members", "/members?tab=2#top", "/docs/a%20b", "/a%2Fb"]) expect(returnPath(value)).toBe(value);
    });

    it("sends a good sign-in back to the page it started from, query and fragment included", async () => {
        const res = await signedIn("/members?tab=2#top");
        expect(res.headers.get("location")).toBe("/members?tab=2#top");
    });

    it("does not follow a signed cookie whose path is unsafe", async () => {
        const forged = sealState("//evil.example", "t", SECRET);
        const res = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(forged)));
        expect(res.headers.get("location")).toBe("/?signin=social#");
        expect(exchanges()).toHaveLength(0);
    });
});

describe("the callback with a good code", () => {
    it("sets the viewer cookie and redirects to the stored path", async () => {
        const res = await signedIn("/members");
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/members");
        expect(sets).toHaveLength(1);
        expect(sets[0].name).toBe(VIEWER_COOKIE);
        expect(sets[0].options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
        expect(Number(sets[0].options.maxAge)).toBeGreaterThan(7100);
        expect(Number(sets[0].options.maxAge)).toBeLessThanOrEqual(7200);
    });

    it("answers no-store with no referrer, so the code does not leave in a Referer", async () => {
        const res = await signedIn();
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    });

    it("clears the state cookie and the device cookie, with the Max-Age and Expires still on them after Next merges the viewer cookie in", async () => {
        const res = await signedIn();
        expectCleared(cookieNamed(res, SOCIAL_COOKIE), SOCIAL_COOKIE);
        expectCleared(cookieNamed(res, "social_device"), "social_device");
    });

    it("puts the token in no header and no body of the response", async () => {
        const res = await signedIn();
        const text = await res.text();
        const everything = [text, ...res.headers.values()].join("\n");
        expect(everything).not.toContain(jar[VIEWER_COOKIE]);
        expect(everything).not.toContain(REFRESH);
        expect(everything).not.toContain(CODE);
        expect(res.headers.get("location")).not.toContain("token");
    });

    it("puts the token in no cookie but the viewer cookie, and the refresh token and the code in none", async () => {
        const res = await signedIn();
        const token = jar[VIEWER_COOKIE];
        const out = setCookies(res);
        expect(token).toBeDefined();
        // The cookies Next merges in from `cookies().set` are on this list, not only the response's own headers.
        expect(out.some((line) => line.startsWith(`${VIEWER_COOKIE}=`))).toBe(true);
        expect(out.join("\n")).not.toContain(REFRESH);
        expect(out.join("\n")).not.toContain(CODE);
        for (const line of out.filter((l) => !l.startsWith(`${VIEWER_COOKIE}=`))) expect(line).not.toContain(token);
    });

    it("asks the CMS to swap the code once, with the device cookie and the tenant", async () => {
        await signedIn();
        expect(exchanges()).toHaveLength(1);
        const [call] = exchanges();
        expect(call.method).toBe("POST");
        expect(call.search).toBe("");
        expect(JSON.parse(call.body ?? "")).toEqual({ code: CODE });
        expect(call.headers.get("cookie")).toBe(`social_device=${DEVICE}`);
        expect(call.headers.get("x-tenant")).toBe("t");
        // No address header is named in this config, so none is sent.
        expect(call.headers.get("x-barako-visitor-ip")).toBeNull();
        expect(call.init?.signal).toBeInstanceOf(AbortSignal);
        expect(call.init?.redirect).toBe("manual");
    });

    it("sends none of the visitor's other cookies to the CMS", async () => {
        await signedIn();
        const sent = exchanges()[0].headers;
        expect(sent.get("cookie")).not.toContain(VIEWER_COOKIE);
        expect(sent.get("cookie")).not.toContain("theme");
        expect(sent.get("cookie")).not.toContain(SOCIAL_COOKIE);
        expect(sent.get("authorization")).toBeNull();
    });

    it("lets the cookie live as long as the token, up to a day, and an hour when the token names no expiry", async () => {
        for (const [token, least, most] of [
            [tokenFor(7200), 7100, 7200],
            [tokenFor(10 * 86_400), 86_390, 86_400],
            [jwt({ sub: "u-1" }), 3600, 3600],
        ] as const) {
            sets = [];
            spent.clear();
            exchangeAnswer = () => Response.json({ token, refreshToken: REFRESH, requiresMfa: false, club: "t" });
            await signedIn();
            expect(Number(sets[0].options.maxAge)).toBeGreaterThanOrEqual(least);
            expect(Number(sets[0].options.maxAge)).toBeLessThanOrEqual(most);
        }
    });

    it("works through a base path, where the cookies are __Secure- and scoped to it", async () => {
        vi.stubEnv("BASE_PATH", "/kape-ana");
        const { res, state } = await begin("/members");
        expect(state).not.toBe("");
        expect(res.headers.get("location")).toBe("/kape-ana/api/auth/google/start?club=t");
        expect(setCookies(res)[0]).toMatch(/^__Secure-press-social=[\w-]+\.[\w-]{43}; Path=\/kape-ana; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
        const done = await createViewerSocialCallbackRoute(on)(
            callbackRequest(`?code=${CODE}`, [`__Secure-press-social=${state}`, `social_device=${DEVICE}`].join("; ")),
        );
        expect(done.headers.get("location")).toBe("/kape-ana/members");
        expect(sets[0].name).toBe("__Secure-press-viewer");
        expect(sets[0].options.path).toBe("/kape-ana");
        expectCleared(cookieNamed(done, "__Secure-press-social"), "__Secure-press-social", "/kape-ana");
        expectCleared(cookieNamed(done, "social_device"), "social_device");
    });

    // The one layout that works under a base path: `App:BaseUrl` is `https://host/kape-ana`, so the CMS sends the
    // provider back to `/kape-ana/api/auth/<provider>/callback` and the sign-in on to `/kape-ana/auth/social`, and the
    // proxy hands `/kape-ana/api/auth/` to the CMS with the prefix taken off. Each cookie has to reach each hop.
    it("sends every cookie to every hop of the layout where App:BaseUrl carries the base path", async () => {
        vi.stubEnv("BASE_PATH", "/kape-ana");
        const { res } = await begin("/members");
        const pathOf = (line: string | undefined) => /Path=([^;]+)/.exec(line ?? "")?.[1] ?? "";
        const stateCookiePath = pathOf(cookieNamed(res, "__Secure-press-social"));
        const CMS_COOKIE_PATH = "/"; // gg_state, gg_club and social_device: ExternalAuthSupport.ShortCookie
        const start = new URL(res.headers.get("location") ?? "", "https://host").pathname;
        expect(start).toBe("/kape-ana/api/auth/google/start");
        const providerCallback = "/kape-ana/api/auth/google/callback";
        const siteCallback = "/kape-ana/auth/social";
        for (const hop of [providerCallback, siteCallback]) expect(pathMatches(CMS_COOKIE_PATH, hop)).toBe(true);
        expect(pathMatches(stateCookiePath, siteCallback)).toBe(true);
        // With App:BaseUrl at the host root, the CMS would send the browser to /auth/social, which the state cookie never reaches.
        expect(pathMatches(stateCookiePath, "/auth/social")).toBe(false);
    });

    // The CMS's own routes live under /api, so a site served under `/api` is the case where a path that is
    // already under the prefix is not: `/api/auth/...` is the CMS's, and the proxy hands `/api/api/auth/` to it.
    it("puts the base path on the start link even when the base path is /api", async () => {
        vi.stubEnv("BASE_PATH", "/api");
        const { res, state } = await begin("/members");
        expect(res.headers.get("location")).toBe("/api/api/auth/google/start?club=t");
        expect(setCookies(res)[0]).toMatch(/^__Secure-press-social=[\w-]+\.[\w-]{43}; Path=\/api; /);
        const done = await createViewerSocialCallbackRoute(on)(
            callbackRequest(`?code=${CODE}`, [`__Secure-press-social=${state}`, `social_device=${DEVICE}`].join("; ")),
        );
        expect(done.headers.get("location")).toBe("/api/members");
    });

    it("scopes nothing to a path at the root of a host", async () => {
        const { res } = await begin("/members");
        expect(res.headers.get("location")).toBe("/api/auth/google/start?club=t");
        expect(pathMatches(/Path=([^;]+)/.exec(cookieNamed(res, SOCIAL_COOKIE) ?? "")?.[1] ?? "", "/auth/social")).toBe(true);
    });
});

describe("the viewer cookie has one writer", () => {
    const attributes = ({ name, options }: Written) => ({ name, ...options, maxAge: undefined });

    it("writes the same name and attributes for a password, a social sign-in and a sign-out", async () => {
        await signIn(on, { username: "ana", password: "pw" });
        await signedIn();
        await signOut();
        const [password, social, out] = sets;
        expect(attributes(password)).toEqual({ name: VIEWER_COOKIE, httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: undefined });
        expect(attributes(social)).toEqual(attributes(password));
        expect(attributes(out)).toEqual(attributes(password));
        expect(out.options.maxAge).toBe(0);
    });

    it("does the same under a base path", async () => {
        vi.stubEnv("BASE_PATH", "/kape-ana");
        await signIn(on, { username: "ana", password: "pw" });
        await signedIn();
        await signOut();
        expect(new Set(sets.map((s) => JSON.stringify(attributes(s))))).toHaveProperty("size", 1);
        expect(attributes(sets[0])).toMatchObject({ name: "__Secure-press-viewer", path: "/kape-ana" });
    });
});

describe("the callback without a good sign-in", () => {
    const screen = (res: Response, path = "/members", reason = "social") => {
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe(`${path}?signin=${reason}#`);
        expect(sets).toHaveLength(0);
        expect(jar[VIEWER_COOKIE]).toBeUndefined();
        expectCleared(cookieNamed(res, SOCIAL_COOKIE), SOCIAL_COOKIE);
        expectCleared(cookieNamed(res, "social_device"), "social_device");
        expectCleared(cookieNamed(res, "__Host-social_device"), "__Host-social_device");
    };

    it.each([["a bad code", "x".repeat(43)], ["a code the CMS has no record of", "unknown0code0".padEnd(43, "0")]])(
        "shows the sign-in screen for %s",
        async (_name, code) => {
            const { state } = await begin();
            screen(await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${code}`, cookieHeader(state))));
            expect(exchanges()).toHaveLength(1);
        },
    );

    it("shows the sign-in screen for a code that is already used, and sets no cookie the second time", async () => {
        const first = await signedIn();
        expect(first.headers.get("location")).toBe("/members");
        sets = [];
        jar = {};
        const { state } = await begin();
        screen(await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state))));
    });

    it("shows the sign-in screen for an expired code", async () => {
        exchangeAnswer = () => Response.json({ statusCode: 400, message: "The sign-in code is not valid. Please sign in again." }, { status: 400 });
        const { state } = await begin();
        screen(await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state))));
    });

    it("does not ask the CMS when the device cookie is missing or is not one the CMS sets", async () => {
        const { state } = await begin();
        for (const device of [null, "has a space", 'quo"te', "x".repeat(129)]) {
            sets = [];
            const res = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state, device)));
            screen(res);
        }
        expect(exchanges()).toHaveLength(0);
    });

    it("does not ask the CMS, or touch a cookie, without a state cookie from this site", async () => {
        for (const query of [`?code=${CODE}`, "", "?code=x"]) {
            const res = await createViewerSocialCallbackRoute(on)(callbackRequest(query, `social_device=${DEVICE}; theme=dark`));
            expect(res.status).toBe(303);
            expect(res.headers.get("location")).toBe("/?signin=social#");
            expect(res.headers.getSetCookie()).toEqual([]);
        }
        expect(real[Symbol.for("next.mutated.cookies")]).toEqual([]);
        expect(sets).toHaveLength(0);
        expect(exchanges()).toHaveLength(0);
    });

    it("does not ask the CMS when the state cookie does not verify", async () => {
        const { state } = await begin("/members");
        const [payload, signature] = state.split(".");
        const other = Buffer.from(JSON.stringify({ n: "x", p: "/elsewhere", t: "t", e: Math.floor(Date.now() / 1000) + 300 })).toString("base64url");
        const forgeries = [
            "",
            "garbage",
            // The first character, since the last one of a 43 character signature carries two unused bits.
            `${payload}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`,
            `${other}.${signature}`,
            sealState("/members", "t", "another-secret-that-is-long-enough-0123456789"),
            sealState("/members", "u", SECRET),
            sealState("/members", "t", SECRET, Date.now() - 11 * 60_000),
            sealState("/members", "t", SECRET, Date.now() + 60 * 60_000),
        ];
        for (const forged of forgeries) {
            sets = [];
            const res = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(forged)));
            screen(res, "/");
        }
        expect(exchanges()).toHaveLength(0);
    });

    it("does not take a state cookie from another tenant's start", async () => {
        const { state } = await begin("/members", "google", other);
        const res = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        screen(res, "/");
        expect(exchanges()).toHaveLength(0);
    });

    it("shows the sign-in screen, sets no cookie and does not retry when the CMS does not answer in time", async () => {
        // This stub never answers an exchange, so only the abort signal can end the call.
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
                const url = new URL(String(input));
                calls.push({ path: url.pathname, search: url.search, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: null, init });
                if (url.pathname === "/api/auth/providers") return Response.json(PROVIDERS);
                return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
            }),
        );
        const { state } = await begin("/members", "google", quick);
        screen(await createViewerSocialCallbackRoute(quick)(callbackRequest(`?code=${CODE}`, cookieHeader(state))));
        expect(exchanges()).toHaveLength(1);
    });

    // The rule every call that carries a viewer's secret already keeps: https, or http on this machine. The compose
    // stack's own name for the API is plain http, so there sign-in is unavailable, for a password and a code alike.
    it.each([["http://api:8080"], ["http://cms.example"], ["http://10.0.0.5:8080"]])(
        "does not send the code to %s, a CMS it cannot reach over a protected channel",
        async (cmsUrl) => {
            const plain = defineConfig({ site, cmsUrl, tenant: "t", viewerSessions: true });
            const { state } = await begin("/members", "google", plain);
            screen(await createViewerSocialCallbackRoute(plain)(callbackRequest(`?code=${CODE}`, cookieHeader(state))));
            expect(exchanges()).toHaveLength(0);
        },
    );

    it.each([["https://api.internal"], ["http://localhost:5005"], ["http://127.0.0.1:5005"]])("sends the code to %s", async (cmsUrl) => {
        const safe = defineConfig({ site, cmsUrl, tenant: "t", viewerSessions: true });
        const { state } = await begin("/members", "google", safe);
        const res = await createViewerSocialCallbackRoute(safe)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        expect(exchanges()).toHaveLength(1);
        expect(res.headers.get("location")).toBe("/members");
    });

    it("sends the code to a plain http host CMS_TRUSTED_HTTP_HOSTS lists, and the sign-in completes", async () => {
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "api");
        const listed = defineConfig({ site, cmsUrl: "http://api:8080", tenant: "t", viewerSessions: true });
        const { state } = await begin("/members", "google", listed);
        const res = await createViewerSocialCallbackRoute(listed)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        expect(exchanges()).toHaveLength(1);
        expect(res.headers.get("location")).toBe("/members");
        expect(sets).toHaveLength(1);
    });

    it.each([["http://cms.example"], ["http://api.example.com:8080"], ["http://myapi:8080"]])(
        "does not send the code to %s when only `api` is listed",
        async (cmsUrl) => {
            vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "api");
            const plain = defineConfig({ site, cmsUrl, tenant: "t", viewerSessions: true });
            const { state } = await begin("/members", "google", plain);
            screen(await createViewerSocialCallbackRoute(plain)(callbackRequest(`?code=${CODE}`, cookieHeader(state))));
            expect(exchanges()).toHaveLength(0);
        },
    );

    it.each([["http://api:8080"], ["http://cms.example"], ["http://localhost:5005"], ["https://api.internal"]])(
        "keeps the same rule for a password sign-in against %s",
        async (cmsUrl) => {
            const config = defineConfig({ site, cmsUrl, tenant: "t", viewerSessions: true });
            const social = await signedIn("/members", config);
            const password = await signIn(config, { username: "ana", password: "pw" });
            const reached = exchanges().length === 1;
            expect(password.ok).toBe(reached);
            expect(calls.some((c) => c.path === "/api/auth/login")).toBe(reached);
            expect(social.status).toBe(303);
        },
    );

    it("shows the sign-in screen, sets no cookie and does not retry on a server error", async () => {
        exchangeAnswer = () => new Response("boom", { status: 500 });
        const { state } = await begin();
        screen(await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state))));
        expect(exchanges()).toHaveLength(1);
    });

    it("shows the sign-in screen when the answer is not usable", async () => {
        const notAnObject = [null, [], "a-string", 7, true].map((value) => () => Response.json(value));
        for (const answer of [() => new Response("not json"), ...notAnObject, () => Response.json({ club: "t" }), () => Response.json({ token: "has a space", club: "t" }), () => Response.json({ token: tokenFor(-60), club: "t" })]) {
            sets = [];
            exchangeAnswer = answer;
            const { state } = await begin();
            screen(await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state))));
        }
    });

    it("leads an account that needs a second step to the code screen, with the challenge held in its own sealed cookie and nowhere else", async () => {
        exchangeAnswer = () => Response.json({ token: null, refreshToken: null, requiresMfa: true, mfaChallengeToken: CHALLENGE, club: "t" });
        const { state } = await begin();
        const res = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        screen(res, "/members", "code");
        // The challenge is in the cookie a later request reads, bound to the return path and this tenant, and not in the clear.
        expect(openChallenge(jar[cookieName(CHALLENGE_COOKIE)], "t", SECRET)).toEqual({ challenge: CHALLENGE, path: "/members" });
        expect(jar[cookieName(CHALLENGE_COOKIE)]).not.toContain(CHALLENGE);
        expect([...res.headers.entries()].join("\n")).not.toContain(CHALLENGE);
        expect(setCookies(res).join("\n")).not.toContain(CHALLENGE);
        expect(await res.text()).not.toContain(CHALLENGE);
        expect(logged()).not.toContain(CHALLENGE);
    });

    it("ends a success with no trailing #, and every other redirect with one", async () => {
        const { state } = await begin("/members");
        const good = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        expect(good.headers.get("location")).toBe("/members");
        expect(jar[VIEWER_COOKIE]).toBeDefined();
        const noCode = await createViewerSocialCallbackRoute(on)(callbackRequest("", cookieHeader(state)));
        expect(noCode.headers.get("location")).toBe("/members?signin=social#");
    });

    it("replaces the fragment when the site lookup fails too, with or without a state cookie", async () => {
        const lookup = defineConfig({ cmsUrl: CMS, sites: {}, viewerSessions: true });
        const base = cms();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
                new URL(String(input)).pathname.startsWith("/api/tenants/by-host/") ? new Response("", { status: 500 }) : base(input, init),
            ),
        );
        for (const query of ["", `?code=${CODE}`]) {
            const bare = await createViewerSocialCallbackRoute(lookup)(callbackRequest(query));
            expect(bare.status).toBe(303);
            expect(bare.headers.get("location")).toBe("/?signin=social#");
            expect(bare.headers.getSetCookie()).toEqual([]);
            const held = await createViewerSocialCallbackRoute(lookup)(callbackRequest(query, cookieHeader(sealState("/members", "t", SECRET))));
            expect(held.headers.get("location")).toBe("/?signin=social#");
        }
        expect(exchanges()).toHaveLength(0);
    });

    it("keeps the visitor's own fragment on every redirect and adds no second delimiter", async () => {
        const { state } = await begin("/members?tab=2#profile");
        const wrongDevice = cookieHeader(state, "some-other-device");
        const cases: [string, string | undefined][] = [
            [`?code=${CODE}`, cookieHeader(state)],
            [`?code=${CODE}`, cookieHeader(state, null)],
            [`?code=${CODE}`, wrongDevice],
            ["", cookieHeader(state)],
        ];
        for (const [query, cookie] of cases) {
            spent.clear();
            const res = await createViewerSocialCallbackRoute(on)(callbackRequest(query, cookie));
            const where = res.headers.get("location") ?? "";
            expect(where.split("#")).toHaveLength(2);
            expect(where.endsWith("#profile")).toBe(true);
        }
        spent.clear();
        const good = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        expect(good.headers.get("location")).toBe("/members?tab=2#profile");
        const bad = await createViewerSocialCallbackRoute(on)(callbackRequest("", cookieHeader(state)));
        expect(bad.headers.get("location")).toBe("/members?tab=2&signin=social#profile");
    });

    it("does not ask the CMS when there is no code, and replaces the fragment the CMS may have left", async () => {
        // ExternalAuth:CodeHandoff off: the tokens are in a fragment no server sees. The empty fragment on the
        // Location keeps a browser from carrying them on to the next page.
        const { state } = await begin();
        for (const query of ["", "?code=", `?code=${"x".repeat(129)}`, "?code=a%20b", "?token=abc"]) {
            sets = [];
            const res = await createViewerSocialCallbackRoute(on)(callbackRequest(query, cookieHeader(state)));
            expect(res.status).toBe(303);
            expect(res.headers.get("location")).toBe("/members?signin=social#");
            expect(sets).toHaveLength(0);
            expect(cookieNamed(res, SOCIAL_COOKIE)).toContain("Max-Age=0");
        }
        expect(exchanges()).toHaveLength(0);
    });

    it("answers 404 and does nothing when viewer sessions are off", async () => {
        const res = await createViewerSocialCallbackRoute(off)(callbackRequest(`?code=${CODE}`, cookieHeader("x")));
        expect(res.status).toBe(404);
        expect(calls).toHaveLength(0);
        expect(sets).toHaveLength(0);
        expect(setCookies(res)).toEqual([]);
    });
});

describe("cookies that someone else wrote for this host", () => {
    const attacker = "atk3r0device0cookie0from0a0sibling0host000000";
    // `path` is where the refusal lands. One valid state cookie among two device cookies still names its return
    // path. Two state cookies, neither trusted, name none, so the visitor lands on `/`.
    const refusedBefore = async (header: string, path = "/members") => {
        const res = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, header));
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe(`${path}?signin=social#`);
        expect(sets).toHaveLength(0);
        expect(jar[VIEWER_COOKIE]).toBeUndefined();
        expectCleared(cookieNamed(res, SOCIAL_COOKIE), SOCIAL_COOKIE);
        expectCleared(cookieNamed(res, "social_device"), "social_device");
        expect(exchanges()).toHaveLength(0);
    };

    it("refuses two device cookies, whichever the browser sent first", async () => {
        const { state } = await begin();
        await refusedBefore(rawCookies(`${SOCIAL_COOKIE}=${state}`, `social_device=${attacker}`, `social_device=${DEVICE}`));
        await refusedBefore(rawCookies(`${SOCIAL_COOKIE}=${state}`, `social_device=${DEVICE}`, `social_device=${attacker}`));
        await refusedBefore(rawCookies(`social_device=${attacker}`, `${SOCIAL_COOKIE}=${state}`, `social_device=${DEVICE}`));
    });

    it("refuses two state cookies, whichever the browser sent first", async () => {
        const { state } = await begin();
        const other = sealState("/elsewhere", "t", SECRET);
        await refusedBefore(rawCookies(`${SOCIAL_COOKIE}=${other}`, `${SOCIAL_COOKIE}=${state}`, `social_device=${DEVICE}`), "/");
        await refusedBefore(rawCookies(`${SOCIAL_COOKIE}=${state}`, `${SOCIAL_COOKIE}=${other}`, `social_device=${DEVICE}`), "/");
    });

    it("forwards the one device cookie it holds, and the CMS decides if it fits the code", async () => {
        const { state } = await begin();
        const res = await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, rawCookies(`${SOCIAL_COOKIE}=${state}`, `social_device=${attacker}`)));
        expect(exchanges()[0].headers.get("cookie")).toBe(`social_device=${attacker}`);
        expect(res.headers.get("location")).toBe("/members?signin=social#");
        expect(sets).toHaveLength(0);
    });
});

describe("the device cookie under its prefixed name", () => {
    const attacker = "atk3r0device0cookie0from0a0sibling0host000000";
    const PREFIXED = "__Host-social_device";
    /** Like a CMS that reads one name: the code works only with exactly this cookie string. */
    const readsOnly = (pair: string) => {
        exchangeAnswer = (code, cookie) => {
            if (code !== CODE || spent.has(code) || cookie !== pair) return Response.json({ statusCode: 400, message: "The sign-in code is not valid. Please sign in again." }, { status: 400 });
            spent.add(code);
            return GOOD();
        };
    };
    /** A fresh run: the cookie jar, Next's own store, the calls made and the spent codes. */
    const fresh = () => {
        jar = {};
        sets = [];
        calls = [];
        spent.clear();
        real = MutableRequestCookiesAdapter.wrap(new RequestCookies(new Headers()));
    };
    const callback = async (...pairs: string[]) => {
        const { state } = await begin();
        return createViewerSocialCallbackRoute(on)(
            callbackRequest(`?code=${CODE}`, rawCookies(`${SOCIAL_COOKIE}=${state}`, ...pairs, `${VIEWER_COOKIE}=old-session`, "theme=dark")),
        );
    };
    const done = (res: Response) => {
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/members");
        expect(sets).toHaveLength(1);
        expect(sets[0].name).toBe(VIEWER_COOKIE);
    };
    const refused = (res: Response) => {
        expect(res.headers.get("location")).toBe("/members?signin=social#");
        expect(sets).toHaveLength(0);
        expect(jar[VIEWER_COOKIE]).toBeUndefined();
        expect(exchanges()).toHaveLength(0);
        expectCleared(cookieNamed(res, SOCIAL_COOKIE), SOCIAL_COOKIE);
        expectCleared(cookieNamed(res, "social_device"), "social_device");
        expectCleared(cookieNamed(res, "__Host-social_device"), "__Host-social_device");
    };

    it("forwards the prefixed cookie under the prefixed name, and the sign-in completes", async () => {
        readsOnly(`__Host-social_device=${DEVICE}`);
        done(await callback(`${PREFIXED}=${DEVICE}`));
        expect(exchanges()).toHaveLength(1);
        expect(exchanges()[0].headers.get("cookie")).toBe(`__Host-social_device=${DEVICE}`);
    });

    it("still forwards the old name under the old name when no prefixed cookie is sent", async () => {
        readsOnly(`social_device=${DEVICE}`);
        done(await callback(`social_device=${DEVICE}`));
        expect(exchanges()).toHaveLength(1);
        expect(exchanges()[0].headers.get("cookie")).toBe(`social_device=${DEVICE}`);
    });

    it("forwards only the prefixed cookie when an old-name cookie with another value comes with it, in either order", async () => {
        for (const pairs of [
            [`${PREFIXED}=${DEVICE}`, `social_device=${attacker}`],
            [`social_device=${attacker}`, `${PREFIXED}=${DEVICE}`],
        ]) {
            fresh();
            readsOnly(`__Host-social_device=${DEVICE}`);
            done(await callback(...pairs));
            expect(exchanges()).toHaveLength(1);
            expect(exchanges()[0].headers.get("cookie")).toBe(`__Host-social_device=${DEVICE}`);
        }
    });

    it("sends nothing but the device cookie to the CMS", async () => {
        readsOnly(`__Host-social_device=${DEVICE}`);
        await callback(`${PREFIXED}=${DEVICE}`, `social_device=${attacker}`);
        const sent = exchanges()[0].headers;
        expect(sent.get("cookie")).toBe(`__Host-social_device=${DEVICE}`);
        expect(sent.get("authorization")).toBeNull();
    });

    it("refuses two prefixed cookies, whichever the browser sent first, with or without an old-name cookie", async () => {
        for (const pairs of [
            [`${PREFIXED}=${attacker}`, `${PREFIXED}=${DEVICE}`],
            [`${PREFIXED}=${DEVICE}`, `${PREFIXED}=${attacker}`],
            [`${PREFIXED}=${DEVICE}`, `social_device=${DEVICE}`, `${PREFIXED}=${attacker}`],
        ]) {
            fresh();
            refused(await callback(...pairs));
        }
    });

    it("does not fall back to the old name when the prefixed cookie is not shaped like the CMS's", async () => {
        refused(await callback(`${PREFIXED}=${"x".repeat(200)}`, `social_device=${DEVICE}`));
    });

    it("matches the cookie name exactly: lookalike names are never forwarded or trusted", async () => {
        readsOnly(`social_device=${DEVICE}`);
        done(await callback("evil__Host-social_device=ATKone", "__Host-social_devices=ATKtwo", "__host-social_device=ATKthree", `social_device=${DEVICE}`));
        expect(exchanges()).toHaveLength(1);
        const sent = exchanges()[0].headers.get("cookie") ?? "";
        expect(sent).toBe(`social_device=${DEVICE}`);
        expect(sent).not.toContain("ATK");
    });

    it("refuses a prefixed cookie with an empty value or one holding =, even beside a valid old-name cookie", async () => {
        for (const bad of [`${PREFIXED}=`, `${PREFIXED}=abc=def`]) {
            fresh();
            refused(await callback(bad, `social_device=${DEVICE}`));
        }
    });

    it("clears both names with Max-Age=0, a past Expires, Secure and Path=/, and no Domain, on a good sign-in", async () => {
        readsOnly(`__Host-social_device=${DEVICE}`);
        const res = await callback(`${PREFIXED}=${DEVICE}`);
        for (const name of ["__Host-social_device", "social_device"]) {
            const line = cookieNamed(res, name);
            expectCleared(line, name);
            expect(line).toMatch(/; Path=\/(;|$)/);
            expect(line).not.toContain("Domain");
        }
    });

    it("clears both names at Path=/ under a base path too, where the CMS cookie is still Path=/", async () => {
        vi.stubEnv("BASE_PATH", "/kape-ana");
        readsOnly(`__Host-social_device=${DEVICE}`);
        const { state } = await begin();
        const res = await createViewerSocialCallbackRoute(on)(
            callbackRequest(`?code=${CODE}`, rawCookies(`__Secure-press-social=${state}`, `${PREFIXED}=${DEVICE}`)),
        );
        expect(res.headers.get("location")).toBe("/kape-ana/members");
        for (const name of ["__Host-social_device", "social_device"]) {
            const line = cookieNamed(res, name);
            expectCleared(line, name);
            expect(line).toMatch(/; Path=\/(;|$)/);
            expect(line).not.toContain("Domain");
        }
    });
});

describe("a token for another tenant", () => {
    const tokenOf = (tenant?: string, club = "t") => ({
        token: tenant === undefined ? jwt({ sub: "u-1", exp: Math.floor(Date.now() / 1000) + 3600 }) : tokenFor(3600, tenant),
        refreshToken: REFRESH,
        requiresMfa: false,
        club,
    });
    const attempt = async (answer: Record<string, unknown>) => {
        spent.clear();
        exchangeAnswer = () => Response.json(answer);
        sets = [];
        return signedIn();
    };

    it("is not made this site's session when the answer names another club", async () => {
        for (const club of ["b", "", "t2"]) {
            const res = await attempt(tokenOf("t", club));
            expect(res.headers.get("location")).toBe("/members?signin=social#");
            expect(sets).toHaveLength(0);
        }
        expect(jar[VIEWER_COOKIE]).toBeUndefined();
    });

    it("is not made this site's session when its own tenant claim differs", async () => {
        const res = await attempt(tokenOf("b", "t"));
        expect(res.headers.get("location")).toBe("/members?signin=social#");
        expect(sets).toHaveLength(0);
        expect(jar[VIEWER_COOKIE]).toBeUndefined();
    });

    it("is the session when the club and the claim agree, whatever the case, and when the token has no claim", async () => {
        for (const answer of [tokenOf("t", "t"), tokenOf("T", "T"), tokenOf(undefined, "t")]) {
            sets = [];
            jar = {};
            const res = await attempt(answer);
            expect(res.headers.get("location")).toBe("/members");
            expect(sets).toHaveLength(1);
        }
    });

    it("needs the club to be empty on a site with no tenant of its own", async () => {
        const none = defineConfig({ site, cmsUrl: CMS, viewerSessions: true });
        exchangeAnswer = () => Response.json({ ...tokenOf("default", ""), club: "b" });
        const refused = await signedIn("/members", none);
        expect(refused.headers.get("location")).toBe("/members?signin=social#");
        spent.clear();
        exchangeAnswer = () => Response.json({ ...tokenOf("default", ""), club: "" });
        const allowed = await signedIn("/members", none);
        expect(allowed.headers.get("location")).toBe("/members");
    });
});

describe("who is asking", () => {
    const RENDERER_KEY = "renderer-key-for-tests-0123456789abcdef"; // allow-secret test fixture
    const behindProxy = defineConfig({ site, cmsUrl: CMS, tenant: "t", viewerSessions: true, sites: { visitorIpHeader: "X-Real-IP" } });
    const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
    const visit = async (headers: Record<string, string>) => {
        calls = [];
        spent.clear();
        const { state } = await begin("/members", "google", behindProxy);
        await createViewerSocialCallbackRoute(behindProxy)(callbackRequest(`?code=${CODE}`, cookieHeader(state), headers));
        return exchanges()[0].headers;
    };

    it("sends the visitor's address, user agent and device id to the CMS when the renderer key is set", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", RENDERER_KEY);
        const sent = await visit({ "x-real-ip": "203.0.113.9", "user-agent": UA, "x-device-id": "device-abc-123" });
        expect(sent.get("x-barako-renderer-key")).toBe(RENDERER_KEY);
        expect(sent.get("x-barako-visitor-ip")).toBe("203.0.113.9");
        expect(sent.get("user-agent")).toBe(UA);
        expect(sent.get("x-device-id")).toBe("device-abc-123");
    });

    it("sends one visitor address to the CMS, as the share redeem does, and nothing that is not one", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", RENDERER_KEY);
        for (const [given, sent] of [["203.0.113.9", "203.0.113.9"], ["2001:db8::1", "2001:db8::1"], ["203.0.113.9, 10.0.0.1", null], ["evil", null], ["", null]] as const) {
            expect((await visit({ "x-real-ip": given })).get("x-barako-visitor-ip")).toBe(sent);
        }
    });

    it("sends no device id the visitor did not send", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", RENDERER_KEY);
        expect((await visit({ "x-real-ip": "203.0.113.9" })).get("x-device-id")).toBeNull();
    });

    it("sends none of the three when the renderer key is not set", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", undefined);
        const sent = await visit({ "x-real-ip": "203.0.113.9", "user-agent": UA, "x-device-id": "device-abc-123" });
        expect(sent.get("x-barako-renderer-key")).toBeNull();
        expect(sent.get("x-barako-visitor-ip")).toBeNull();
        expect(sent.get("user-agent")).toBeNull();
        expect(sent.get("x-device-id")).toBeNull();
    });

    it("logs none of the three, on the path that does log: a CMS that answers 502", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", RENDERER_KEY);
        exchangeAnswer = () => new Response("", { status: 502 });
        await visit({ "x-real-ip": "203.0.113.9", "user-agent": UA, "x-device-id": "device-abc-123" });
        expect(logged()).toContain("the CMS answered the social exchange with 502");
        for (const value of ["203.0.113.9", UA, "device-abc-123"]) expect(logged()).not.toContain(value);
    });
});

describe("the signature on the state cookie", () => {
    it("is one spelling: the encoded text is compared, not what it decodes to", () => {
        const value = sealState("/members", "t", SECRET);
        const [payload, signature] = value.split(".");
        expect(openState(value, "t", SECRET)).toEqual({ path: "/members" });
        // The last character of a 43 character signature holds four bits of it and two spare ones, so four
        // spellings decode to the same bytes.
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const base = alphabet.indexOf(signature[42]) & ~3;
        const spellings = [0, 1, 2, 3].map((k) => alphabet[base + k]).filter((c) => c !== signature[42]);
        expect(spellings).toHaveLength(3);
        for (const c of spellings) {
            const other = `${payload}.${signature.slice(0, 42)}${c}`;
            expect(Buffer.from(other.split(".")[1], "base64url").equals(Buffer.from(signature, "base64url"))).toBe(true);
            expect(openState(other, "t", SECRET)).toBeNull();
        }
    });
});

describe("the provider list across tenants", () => {
    const sites = defineConfig({ cmsUrl: CMS, sites: {} });
    const a = { ...sites, tenant: "a" };
    const b = { ...sites, tenant: "b" };

    it("never serves one tenant's list for another: the request, the key and the tag are the tenant's", async () => {
        providersAnswer = () => Response.json({ google: true, github: false, facebook: false });
        expect(await authProviders(a)).toMatchObject({ google: true });
        // The CMS now fails for everyone. A kept answer is served to the tenant that earned it and to nobody else.
        providersAnswer = () => new Response("", { status: 500 });
        expect(await authProviders(a)).toMatchObject({ google: true });
        await expect(authProviders(b)).rejects.toThrow();
        const reads = providerReads().map((c) => `${c.search}|${c.headers.get("x-tenant")}`);
        expect(reads).toContain("?club=a|a");
        expect(reads).toContain("?club=b|b");
        expect(reads.every((r) => r === "?club=a|a" || r === "?club=b|b")).toBe(true);
        const tagsOf = (club: string) => (providerReads().find((c) => c.search === `?club=${club}`)?.init as { next?: { tags?: string[] } }).next?.tags;
        expect(tagsOf("a")).toContain(cacheTagFor(a));
        expect(tagsOf("a")).not.toContain(cacheTagFor(b));
        expect(tagsOf("b")).toContain(cacheTagFor(b));
        expect(cacheTagFor(a)).not.toBe(cacheTagFor(b));
    });
});

describe("what is logged", () => {
    it("never holds the code, the tokens, the device cookie or the state cookie", async () => {
        const good = await signedIn();
        const { state } = await begin();
        exchangeAnswer = () => new Response("boom", { status: 500 });
        await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        exchangeAnswer = () => Response.json({ requiresMfa: true, mfaChallengeToken: CHALLENGE, club: "t" });
        await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        await createViewerSocialCallbackRoute(on)(callbackRequest("", cookieHeader(state)));
        expect(good.status).toBe(303);
        const out = logged();
        for (const secret of [CODE, DEVICE, REFRESH, CHALLENGE, state, jar[VIEWER_COOKIE] ?? "none", "auth/social"]) expect(out).not.toContain(secret);
    });

    it("logs the status of a failed exchange, so an operator can see it, and nothing else about it", async () => {
        exchangeAnswer = () => new Response("boom", { status: 502 });
        const { state } = await begin();
        await createViewerSocialCallbackRoute(on)(callbackRequest(`?code=${CODE}`, cookieHeader(state)));
        expect(logged()).toContain("502");
    });
});

describe("the sign-in block", () => {
    const args = { params: Promise.resolve({ slug: "home" }), searchParams: Promise.resolve({}) };
    const html = async (config = on) =>
        (await new Response((await prerender(await createViewerPage(config, createBlockRegistry(config, []))(args))).prelude).text()).replaceAll("<!-- -->", "");
    const links = (out: string) =>
        [...out.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)</g)].map((m) => [m[1].replaceAll("&amp;", "&"), m[2]]).filter(([href]) => href.includes("/api/viewer/social"));

    it("draws a link for each provider the CMS lists for the tenant, in a fixed order, under the password form", async () => {
        const out = await html();
        expect(links(out)).toEqual([
            ["/api/viewer/social?provider=google&next=%2Fmembers", "Continue with Google"],
            ["/api/viewer/social?provider=github&next=%2Fmembers", "Continue with GitHub"],
        ]);
        expect(out.indexOf('data-press="viewer-sign-in"')).toBeLessThan(out.indexOf('data-press="viewer-social"'));
        expect(out).toContain("Could not sign in with that account. Try again.");
    });

    it("reads the provider list for this tenant, tagged for a purge, with a timeout and no redirect followed", async () => {
        await html(on);
        await html(other);
        expect([...new Set(providerReads().map((c) => `${c.search} ${c.headers.get("x-tenant")}`))]).toEqual(["?club=t t", "?club=u u"]);
        const init = providerReads()[0].init as RequestInit & { next?: { tags?: string[] } };
        expect(init.next?.tags).toContain(cacheTagFor(on));
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect(init.redirect).toBe("error");
    });

    it("draws the form and no links when the provider list fails, and the page still renders", async () => {
        const notAnObject = [null, [], "google", 7, true].map((value) => () => Response.json(value));
        for (const answer of [() => new Response("", { status: 500 }), () => new Response("not json"), () => Promise.reject(new Error("down")), ...notAnObject]) {
            forgetCachedReads();
            providersAnswer = answer;
            const out = await html();
            expect(out).toContain('data-press="viewer-sign-in"');
            expect(out).not.toContain("viewer-social");
            expect(out).not.toContain("Continue with");
        }
    });

    it("draws no links when the CMS lists none of the three", async () => {
        providersAnswer = () => Response.json({ ...PROVIDERS, google: false, github: false });
        expect(await html()).not.toContain("Continue with");
    });

    it("draws no links when there is no secret to sign the state cookie with", async () => {
        vi.stubEnv("PRESS_SECRET", undefined);
        vi.stubEnv("PRESS_PREVIEW_SECRET", undefined);
        const out = await html();
        expect(out).not.toContain("Continue with");
        expect(providerReads()).toHaveLength(0);
    });

    it("draws nothing, and asks the CMS nothing, when viewer sessions are off", async () => {
        const out = await html(off);
        expect(out).not.toContain("viewer-sign-in");
        expect(out).not.toContain("Continue with");
        expect(providerReads()).toHaveLength(0);
    });

    it("draws nothing for a viewer who is already signed in, and asks the CMS nothing", async () => {
        jar[VIEWER_COOKIE] = tokenFor(3600);
        const base = cms();
        vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
            new URL(String(input)).pathname === "/api/me" ? Response.json({ userId: "u-1", username: "ana", tenant: "t", roles: [] }) : base(input, init),
        ));
        const out = await html();
        expect(out).not.toContain("Continue with");
        expect(providerReads()).toHaveLength(0);
    });

    it("keeps the link on this site whatever an editor wrote in next", async () => {
        const base = cms();
        vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
            new URL(String(input)).pathname === "/api/public/page/home"
                ? Response.json({ id: "p1", slug: "home", data: { Title: "Home", Blocks: [{ type: "viewerSignIn", props: { next: "//evil.example" } }] } })
                : base(input, init),
        ));
        const out = await html();
        expect(out).not.toContain("evil.example");
        expect(links(out)[0][0]).toBe("/api/viewer/social?provider=google&next=%2F");
    });

    it("puts the links under the base path", async () => {
        vi.stubEnv("BASE_PATH", "/kape-ana");
        expect(links(await html())[0][0]).toBe("/kape-ana/api/viewer/social?provider=google&next=%2Fmembers");
    });

    it("puts the links under a base path of /api, which the CMS's own routes also start with", async () => {
        vi.stubEnv("BASE_PATH", "/api");
        expect(links(await html())[0][0]).toBe("/api/api/viewer/social?provider=google&next=%2Fmembers");
    });

    // A page at /login binds `error` to {{query.signin}} and `providerError` to {{query.fberror}}, so both parameters
    // reach the one block: ?signin= from this package's routes, ?fberror= from the CMS when a provider is cancelled.
    describe("with both error fields bound", () => {
        const withProps = async (props: Record<string, unknown>) => {
            forgetCachedReads();
            const base = cms();
            vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
                new URL(String(input)).pathname === "/api/public/page/home"
                    ? Response.json({ id: "p1", slug: "home", data: { Title: "Home", Blocks: [{ type: "viewerSignIn", props }] } })
                    : base(input, init),
            ));
            return html();
        };

        it.each([
            [{ error: "invalid" }, "That username or password is not right."],
            [{ error: "mfa" }, "That account asks for a second step"],
            [{ providerError: "access_denied" }, "Could not sign in. Try again."],
            [{ providerError: "social" }, "Could not sign in with that account. Try again."],
            [{ error: "approval", providerError: "access_denied" }, "This device has to be approved"],
            [{ error: "", providerError: "access_denied" }, "Could not sign in. Try again."],
        ])("for %j shows one line", async (props, line) => {
            const out = await withProps(props);
            expect(out).toContain(line);
            expect(out.match(/role="alert"/g)).toHaveLength(1);
        });

        it("shows no line when neither is set", async () => {
            expect(await withProps({ error: "", providerError: "" })).not.toContain('role="alert"');
        });
    });
});
