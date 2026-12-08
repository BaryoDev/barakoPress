import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cmsUrlFor, pinnedTenant, type PressConfig } from "./config.js";
import { authProviders, carriesSecretsSafely, deliveryHeaders } from "./delivery.js";
import { shareSecret } from "./site.js";
import { openSession } from "./viewer.js";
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
export const DEVICE_COOKIE = "social_device";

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

/** One cookie's value out of a `Cookie` header, or null. The value is not decoded. */
export function cookieValue(header: string | null, name: string): string | null {
    if (!header) return null;
    for (const part of header.split(";")) {
        const at = part.indexOf("=");
        if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
    }
    return null;
}

/** The device cookie's value, if it is shaped like the one the CMS sets. */
export function deviceCookie(header: string | null): string | null {
    const value = cookieValue(header, DEVICE_COOKIE);
    return value !== null && CODE.test(value) ? value : null;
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
 * The browser address of the CMS start route, on this site's own host. It is a path, not a URL
 * built from the request: the CMS has to share the host for its device cookie to reach the exchange,
 * so the proxy that serves the site also serves `/api/auth`. `provider` is one of the fixed keys.
 */
export function startPath(provider: SocialProvider, tenant: string | undefined): string {
    return `/api/auth/${provider}/start${tenant ? `?${new URLSearchParams({ club: tenant })}` : ""}`;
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
    const actual = Buffer.from(m[2], "base64url");
    const expected = Buffer.from(sign(m[1], secret), "base64url");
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

export type ExchangeResult = { ok: true } | { ok: false; reason: "invalid" | "mfa" | "unavailable" };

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
 * Swaps the one-time code for a session. Sends the code and the device cookie, which is the only
 * browser cookie that goes, and the tenant like every other CMS call. A refused code, a timeout and
 * a server error each end here with no cookie written, and nothing is asked twice: the code is
 * single use. Nothing in the answer is logged.
 */
export async function exchangeCode(config: PressConfig, code: string, device: string): Promise<ExchangeResult> {
    // The code and the token do not travel over plain http to a CMS that is not on this machine.
    if (!carriesSecretsSafely(cmsUrlFor(config))) return { ok: false, reason: "unavailable" };
    let res: Response;
    try {
        res = await fetch(`${cmsUrlFor(config)}/api/auth/social/exchange`, {
            method: "POST",
            headers: {
                ...(deliveryHeaders(config) as Record<string, string>),
                "content-type": "application/json",
                cookie: `${DEVICE_COOKIE}=${device}`,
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
    let body: { token?: unknown; requiresMfa?: unknown };
    try {
        body = await res.json();
    } catch {
        return { ok: false, reason: "unavailable" };
    }
    // The challenge token is dropped unread: there is no step here to finish it at.
    if (body.requiresMfa === true) return { ok: false, reason: "mfa" };
    const token = body.token;
    return (await openSession(token, typeof token === "string" ? expiryOf(token) : undefined))
        ? { ok: true }
        : { ok: false, reason: "unavailable" };
}
