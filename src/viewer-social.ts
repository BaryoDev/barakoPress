import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { cookieName, cookiePath, underBase } from "./base-path.js";
import { cmsUrlFor, pinnedTenant, type PressConfig } from "./config.js";
import { authProviders, cmsCarriesSecrets, deliveryHeaders } from "./delivery.js";
import { shareSecret } from "./site.js";
import { openSession } from "./viewer.js";
import { holdChallenge } from "./viewer-challenge.js";
import type { VisitorHeaders } from "./viewer-visitor.js";
import { returnPath } from "./site-path.js";

/*
 * Social sign-in for viewers: Google, GitHub and Facebook through barakoCMS.
 *
 * The CMS does the provider's side. A visitor is sent to its start route, comes back to the site's
 * callback with a one-time code in the query, and the server swaps the code for the CMS token with
 * `POST /api/auth/social/exchange`. The token goes into the viewer cookie and nowhere else. This
 * file holds the parts that are not a route: which providers to offer, the short lived cookie that
 * ties a callback to a sign-in this site started, and the exchange call.
 *
 * Off unless the config sets `viewerSessions`, the CMS lists the provider for this tenant, and
 * `PRESS_SECRET` can sign the state cookie.
 */

/** The providers offered, in the order the buttons are drawn, with the key the CMS lists them under. */
export const SOCIAL_PROVIDERS = [
    { key: "google", label: "Google" },
    { key: "github", label: "GitHub" },
    { key: "facebook", label: "Facebook" },
] as const;

export type SocialProvider = (typeof SOCIAL_PROVIDERS)[number]["key"];

/** The browser cookie the CMS start route sets and its exchange route needs. Fixed by the CMS. */
export const HOST_DEVICE_COOKIE = "__Host-social_device";

/** The name an older CMS sets the same cookie under, before it took the `__Host-` prefix. */
export const DEVICE_COOKIE = "social_device";

/** The device cookie as the browser holds it: which of the two names, and its value. */
export type DeviceCookie = { name: typeof HOST_DEVICE_COOKIE | typeof DEVICE_COOKIE; value: string };

/** Host-only by its prefix. Under a base path it becomes `__Secure-` with the prefix as its path. */
export const SOCIAL_COOKIE = "__Host-press-social";

/** As long as the CMS keeps the device cookie, so neither outlives the other. */
export const SOCIAL_COOKIE_SECONDS = 10 * 60;

const CODE = /^[A-Za-z0-9_-]{1,128}$/;
const STATE = /^([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/;

/** The secret that signs the state cookie, or null: social sign-in cannot start without one. */
export function socialSecret(): string | null {
    return shareSecret();
}

/** Whether a string from a query is a code the CMS could have issued. A longer one is refused unread. */
export const isCode = (value: unknown): value is string => typeof value === "string" && CODE.test(value);

/**
 * Every value a `Cookie` header holds for `name`, in the order sent, not decoded. A name can appear
 * twice when a script on a sibling host sets one with a `Domain`, and the browser sends both. The
 * callback uses the cookie only when there is exactly one, so which of two comes first never decides.
 */
export function cookieValues(header: string | null, name: string): string[] {
    if (!header) return [];
    const found: string[] = [];
    for (const part of header.split(";")) {
        const at = part.indexOf("=");
        if (at > 0 && part.slice(0, at).trim() === name) found.push(part.slice(at + 1).trim());
    }
    return found;
}

/**
 * The device cookie to forward: exactly one cookie of the prefixed name when the request carries that name
 * at all, else exactly one of the old name, each shaped like the one the CMS sets. Else null. A request
 * that carries the prefixed name never falls back: an old-name cookie beside it cannot have come from this
 * CMS, which sets one of the two, so it is ignored.
 *
 * The old name is kept for a CMS that has not taken the prefix yet. It is safe here because a CMS that reads
 * only the prefixed name ignores a forwarded old name, and one that still reads the old name is no worse off.
 */
export function deviceCookie(header: string | null): DeviceCookie | null {
    const prefixed = cookieValues(header, HOST_DEVICE_COOKIE);
    const name = prefixed.length > 0 ? HOST_DEVICE_COOKIE : DEVICE_COOKIE;
    const held = prefixed.length > 0 ? prefixed : cookieValues(header, DEVICE_COOKIE);
    return held.length === 1 && CODE.test(held[0]) ? { name, value: held[0] } : null;
}

/**
 * Clears the state cookie and both device cookie names in the browser. They go through `cookies().set`, like
 * the viewer cookie, because Next re-reads a Set-Cookie header written by hand when it merges the two,
 * and its reader drops a `Max-Age=0`. The past `expires` is what a browser needs either way. The
 * CMS's own removal is Path=/, HttpOnly, Secure. Its cookie is Path=/ whatever base path the site is
 * served under, so both names clear at `/`, and the `__Host-` one needs Secure, Path=/ and no Domain
 * or the browser ignores the clear.
 */
export async function clearSocialCookies(): Promise<void> {
    const jar = await cookies();
    const gone = { httpOnly: true, secure: true, maxAge: 0, expires: new Date(0) } as const;
    jar.set(cookieName(SOCIAL_COOKIE), "", { ...gone, sameSite: "lax", path: cookiePath() });
    for (const name of [HOST_DEVICE_COOKIE, DEVICE_COOKIE]) jar.set(name, "", { ...gone, path: "/" });
}

/** Providers the tenant offers: listed by the CMS, and one this site knows. Empty when anything is off or fails. */
export async function socialProviders(config: PressConfig): Promise<SocialProvider[]> {
    if (config.viewerSessions !== true || !socialSecret()) return [];
    try {
        const listed = await authProviders(config);
        if (!listed) return [];
        return SOCIAL_PROVIDERS.filter((p) => listed[p.key] === true).map((p) => p.key);
    } catch (e) {
        // A framework signal (a dynamic-render bailout) is not ours to swallow.
        if (e && typeof e === "object" && "digest" in e) throw e;
        return [];
    }
}

/**
 * The browser address of the CMS start route, on this site's own host. It is a path, not a URL built
 * from the request: the CMS has to share the host for its device cookie to reach the exchange, so the
 * proxy that serves the site also serves the CMS's `/api/auth/` under the same path the site has. At
 * the root of a host that is `/api/auth/`; under `BASE_PATH=/kape-ana` it is `/kape-ana/api/auth/`,
 * which is also where `App:BaseUrl` (with the prefix) makes the CMS send the provider's callback and the
 * return to `/kape-ana/auth/social`. `provider` is one of the fixed keys. The prefix is added whether or not
 * the path already begins with it: under `BASE_PATH=/api` the start link is `/api/api/auth/...`.
 */
export function startPath(provider: SocialProvider, tenant: string | undefined): string {
    return underBase(`/api/auth/${provider}/start${tenant ? `?${new URLSearchParams({ club: tenant })}` : ""}`);
}

/*
 * The state cookie.
 *
 * The CMS binds a code to the browser that started the sign-in through its own cookie and takes no
 * `state` from here, so the callback cannot ask the provider to hand a value back. What it can ask
 * is whether this browser started a sign-in on this site a few minutes ago. The start route sets
 * `{ nonce, return path, tenant, expiry }` signed with a key derived from PRESS_SECRET for this one
 * purpose, and the callback refuses to exchange without a cookie that verifies for its tenant.
 */

const stateKey = (secret: string) => createHmac("sha256", secret).update("press-social.").digest();

function sign(payload: string, secret: string): string {
    return createHmac("sha256", stateKey(secret)).update(payload).digest("base64url");
}

/** The cookie value for a sign-in started now. */
export function sealState(path: string, tenant: string, secret: string, now: number = Date.now()): string {
    const payload = Buffer.from(
        JSON.stringify({ n: randomBytes(16).toString("base64url"), p: path, t: tenant, e: Math.floor(now / 1000) + SOCIAL_COOKIE_SECONDS }),
    ).toString("base64url");
    return `${payload}.${sign(payload, secret)}`;
}

/** The return path a cookie holds, when it was signed with this secret for this tenant and has not expired. */
export function openState(
    value: string | null,
    tenant: string,
    secret: string | null,
    now: number = Date.now(),
): { path: string } | null {
    if (!value || !secret) return null;
    const m = STATE.exec(value);
    if (!m) return null;
    // The encoded strings are compared, not the bytes they decode to: base64url has spellings of one
    // signature, and only the one `sign` writes is a cookie this server made.
    const actual = Buffer.from(m[2]);
    const expected = Buffer.from(sign(m[1], secret));
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    let parsed: { n?: unknown; p?: unknown; t?: unknown; e?: unknown };
    try {
        parsed = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")) as typeof parsed;
    } catch {
        return null;
    }
    if (typeof parsed.n !== "string" || parsed.n === "" || parsed.t !== tenant) return null;
    if (typeof parsed.e !== "number" || parsed.e * 1000 <= now || parsed.e * 1000 > now + (SOCIAL_COOKIE_SECONDS + 60) * 1000) return null;
    // Checked again on the way out: the signature says this server wrote it, not that the path is still safe to follow.
    const path = returnPath(parsed.p);
    return typeof parsed.p === "string" && path === parsed.p ? { path } : null;
}

/** The tenant a state cookie is bound to. A site with none is bound to the empty string. */
export const stateTenant = (config: PressConfig): string => (pinnedTenant(config) ?? "").toLowerCase();

/** `"code"`: the account needs a second step and the challenge is held. `"mfa"`: it does, and this site has no secret to hold it with. */
export type ExchangeResult = { ok: true } | { ok: false; reason: "invalid" | "mfa" | "code" | "unavailable" };

/** The `tenant` claim the CMS puts in a token, lower case, or null when there is none to read. */
export function tenantClaim(token: string): string | null {
    try {
        const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { tenant?: unknown };
        return typeof claims.tenant === "string" ? claims.tenant.trim().toLowerCase() : null;
    } catch {
        return null;
    }
}

/** The `exp` claim of a JWT as an ISO time, for how long the cookie lives. The CMS signed it and checks it on every use. */
function expiryOf(token: string): string | undefined {
    try {
        const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
        return typeof claims.exp === "number" && Number.isFinite(claims.exp) ? new Date(claims.exp * 1000).toISOString() : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Swaps the one-time code for a session. Sends the code and the device cookie, under the name it
 * arrived with, which is the only browser cookie that goes, and the tenant like every other CMS call. A refused code, a timeout and
 * a server error each end here with no viewer cookie written, and nothing is asked twice: the code is
 * single use. Nothing in the answer is logged. An account that needs a second step gets its challenge
 * held in the challenge cookie, bound to `returnTo`, which is where the second step sends the visitor.
 */
export async function exchangeCode(
    config: PressConfig,
    code: string,
    device: DeviceCookie,
    visitor: VisitorHeaders = {},
    returnTo = "/",
): Promise<ExchangeResult> {
    // The code and the token do not travel over plain http to a CMS that is not on this machine or a host the operator listed.
    if (!cmsCarriesSecrets(config)) return { ok: false, reason: "unavailable" };
    let res: Response;
    try {
        res = await fetch(`${cmsUrlFor(config)}/api/auth/social/exchange`, {
            method: "POST",
            headers: {
                // Who is asking, so the CMS can limit by visitor and judge the visitor's own device.
                // First, so nothing in it can replace the renderer key or the tenant.
                ...visitor,
                ...(deliveryHeaders(config) as Record<string, string>),
                "content-type": "application/json",
                cookie: `${device.name}=${device.value}`,
            },
            body: JSON.stringify({ code }),
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
    } catch {
        return { ok: false, reason: "unavailable" };
    }
    if (res.status === 400) return { ok: false, reason: "invalid" };
    if (!res.ok) {
        console.warn(`viewer sign-in: the CMS answered the social exchange with ${res.status}`);
        return { ok: false, reason: "unavailable" };
    }
    let parsed: unknown;
    try {
        parsed = await res.json();
    } catch {
        return { ok: false, reason: "unavailable" };
    }
    // A 200 can carry `null`, a number, a string or a list, and none of those has a field to read.
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "unavailable" };
    const body = parsed as { token?: unknown; requiresMfa?: unknown; mfaChallengeToken?: unknown; club?: unknown };
    const token = body.token;
    // A CMS may answer for the club the sign-in was started with and ignore the tenant header, and a visitor
    // can start a sign-in for another tenant at the CMS directly. So the club is checked here, not left to the
    // CMS: only a token for this site's tenant becomes this site's session. Kept to this path: the password path asks the CMS for this tenant itself.
    const wanted = stateTenant(config);
    const club = typeof body.club === "string" ? body.club.trim().toLowerCase() : "";
    if (club !== wanted) return { ok: false, reason: "invalid" };
    // The club is checked before the challenge is kept, so a challenge for another tenant is never held.
    if (body.requiresMfa === true) {
        const held = await holdChallenge(config, body.mfaChallengeToken, returnTo);
        return { ok: false, reason: held === "held" ? "code" : held === "off" ? "mfa" : "unavailable" };
    }
    const claimed = typeof token === "string" ? tenantClaim(token) : null;
    if (wanted !== "" && claimed !== null && claimed !== wanted) return { ok: false, reason: "invalid" };
    return (await openSession(token, typeof token === "string" ? expiryOf(token) : undefined))
        ? { ok: true }
        : { ok: false, reason: "unavailable" };
}
