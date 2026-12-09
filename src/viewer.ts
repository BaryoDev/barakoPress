import { cookies } from "next/headers";
import { cookieName, cookiePath } from "./base-path.js";
import { cache } from "react";
import { cmsUrlFor, pinnedTenant, type PressConfig } from "./config.js";
import {
    carriesSecretsSafely,
    deliveryHeaders,
    listAsViewer,
    readEntryAsViewer,
    transitionAsViewer,
    type TransitionResult,
    type ViewerEntryReader,
    type ViewerReader,
} from "./delivery.js";
import { readEnv } from "./env.js";
import { clearChallengeIfHeld, holdChallenge } from "./viewer-challenge.js";
import type { VisitorHeaders } from "./viewer-visitor.js";

/*
 * Viewer sessions (barakoPress #7).
 *
 * A viewer signs in with a barakoCMS account and the CMS token is kept in an http-only cookie, read
 * on the server only. It is never in a rendered page, a prop or a response body, so page script
 * cannot reach it. `getViewer` asks the CMS who the token belongs to and hands back that and
 * nothing else.
 *
 * Off unless the config sets `viewerSessions`. Off, nothing here reads a cookie or calls the CMS.
 */

/** Host-only by its prefix: a browser refuses it with a Domain, without Secure, or off Path=/. */
export const VIEWER_COOKIE = "__Host-press-viewer";

const LONGEST_SESSION_SECONDS = 24 * 60 * 60;
const DEFAULT_SESSION_SECONDS = 60 * 60;
const LONGEST_TOKEN = 8192;

export interface ViewerCredentials {
    username: string;
    password: string;
}

/**
 * `"code"` is a correct password for an account that needs a second step: the challenge is held in
 * its cookie and the visitor is asked for a code. `"mfa"` is the same account on a site with no secret
 * to seal the challenge with, so the visitor is told to sign in another way.
 */
export type SignInResult =
    | { ok: true }
    | { ok: false; reason: "off" | "invalid" | "approval" | "unavailable" | "code" | "mfa" };

export interface Viewer {
    id: string;
    username: string;
    tenant: string;
    /** Role names, sorted. */
    roles: string[];
    capabilities: string[];
}

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function sessionSeconds(expiry: unknown): number {
    const at = typeof expiry === "string" ? Date.parse(expiry) : NaN;
    if (Number.isNaN(at)) return DEFAULT_SESSION_SECONDS;
    return Math.min(LONGEST_SESSION_SECONDS, Math.floor((at - Date.now()) / 1000));
}

/**
 * `returnTo` is the page the visitor goes back to once a second step finishes the sign-in. It is
 * sealed into the challenge cookie, since the code arrives on a later request. `visitor` is who is
 * signing in, from `visitorHeaders`, so the CMS counts and trusts the visitor's own device.
 */
export async function signIn(
    config: PressConfig,
    credentials: ViewerCredentials,
    returnTo = "/",
    visitor: VisitorHeaders = {},
): Promise<SignInResult> {
    if (config.viewerSessions !== true) return { ok: false, reason: "off" };
    // A password does not travel over plain http to a CMS that is not on this machine.
    if (!carriesSecretsSafely(cmsUrlFor(config))) return { ok: false, reason: "unavailable" };
    let res: Response;
    try {
        res = await fetch(`${cmsUrlFor(config)}/api/auth/login`, {
            method: "POST",
            headers: { ...(deliveryHeaders(config) as Record<string, string>), ...visitor, "content-type": "application/json" },
            body: JSON.stringify({ username: credentials.username, password: credentials.password }),
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
    } catch {
        return { ok: false, reason: "unavailable" };
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) return { ok: false, reason: "invalid" };
    if (!res.ok) return { ok: false, reason: "unavailable" };

    let body: { token?: unknown; expiry?: unknown; requiresDeviceApproval?: unknown; requiresMfa?: unknown; mfaChallengeToken?: unknown };
    try {
        body = await res.json();
    } catch {
        return { ok: false, reason: "unavailable" };
    }
    // The password was right and the account has a second step: the CMS issued a challenge and no token.
    if (body.requiresMfa === true) {
        const held = await holdChallenge(config, body.mfaChallengeToken, returnTo);
        return { ok: false, reason: held === "held" ? "code" : held === "off" ? "mfa" : "unavailable" };
    }
    // The password was right but the device is not approved: the CMS issued no token.
    if (body.requiresDeviceApproval === true) return { ok: false, reason: "approval" };
    return (await openSession(body.token, body.expiry)) ? { ok: true } : { ok: false, reason: "unavailable" };
}

/**
 * The one writer of the viewer cookie. Password sign-in, social sign-in and sign-out all come
 * through here, so the attributes cannot drift apart: a different one on any path would be a
 * session cookie that is weaker, or that a browser refuses, on that path only.
 */
async function setViewerCookie(token: string, maxAge: number): Promise<void> {
    (await cookies()).set(cookieName(VIEWER_COOKIE), token, {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: cookiePath(),
        maxAge,
    });
}

/**
 * Starts a session from a token the CMS issued: checks it can live in a cookie, works out how long
 * it lasts from `expiry` (an ISO time, else an hour), and writes the cookie. False writes nothing.
 */
export async function openSession(token: unknown, expiry: unknown): Promise<boolean> {
    if (typeof token !== "string" || token === "" || token.length > LONGEST_TOKEN || /[\s;,"\\]/.test(token)) return false;
    const maxAge = sessionSeconds(expiry);
    if (maxAge <= 0) return false;
    await setViewerCookie(token, maxAge);
    await clearChallengeIfHeld();
    return true;
}

export async function signOut(): Promise<void> {
    await setViewerCookie("", 0);
}

/**
 * Who is signed in, or null: sessions off, no cookie, a token the CMS no longer accepts, or a CMS
 * that could not be reached. A failed read signs nobody in, it never throws.
 */
export async function getViewer(config: PressConfig): Promise<Viewer | null> {
    if (config.viewerSessions !== true) return null;
    const token = (await cookies()).get(cookieName(VIEWER_COOKIE))?.value;
    if (!token) return null;
    return viewerOf(config, token);
}

// One request with one cookie asks the CMS who it is once, however many blocks want to know.
// `cache` is scoped to the request on the server, so a token never carries over to another one.
const viewerOf = cache(async (config: PressConfig, token: string): Promise<Viewer | null> => {
    if (!carriesSecretsSafely(cmsUrlFor(config))) return null;
    try {
        const res = await fetch(`${cmsUrlFor(config)}/api/me`, {
            headers: { ...(deliveryHeaders(config) as Record<string, string>), authorization: `Bearer ${token}` },
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
        if (!res.ok) return null;
        const me = (await res.json()) as Record<string, unknown>;
        if (typeof me.userId !== "string" || typeof me.username !== "string") return null;
        const roles = Array.isArray(me.roles)
            ? me.roles.flatMap((r) => (r && typeof r === "object" && typeof (r as { name?: unknown }).name === "string" ? [(r as { name: string }).name] : []))
            : [];
        return {
            id: me.userId,
            username: me.username,
            tenant: typeof me.tenant === "string" ? me.tenant : "",
            roles: roles.sort(),
            capabilities: strings(me.capabilities),
        };
    } catch (e) {
        // A framework signal (a dynamic-render bailout) is not ours to swallow.
        if (e && typeof e === "object" && "digest" in e) throw e;
        return null;
    }
});

/**
 * A reader that lists content as the signed-in viewer, or null: no session, sessions off, or a
 * viewer from another tenant than the one this request is pinned to. The token stays inside the
 * returned function, which runs on the server. Nothing that draws a page is handed the token.
 */
export async function viewerReader(config: PressConfig): Promise<ViewerReader | null> {
    const viewer = await getViewer(config);
    if (!viewer || gateOutcome(viewer, {}, pinnedTenant(config)) !== "allow") return null;
    const token = (await cookies()).get(cookieName(VIEWER_COOKIE))?.value;
    if (!token) return null;
    return (type, opts) => listAsViewer(config, type, token, opts);
}

/**
 * A reader of one entry as the signed-in viewer, or null: the same conditions as `viewerReader`.
 * The token stays inside the returned function.
 */
export async function viewerEntryReader(config: PressConfig): Promise<ViewerEntryReader | null> {
    const viewer = await getViewer(config);
    if (!viewer || gateOutcome(viewer, {}, pinnedTenant(config)) !== "allow") return null;
    const token = (await cookies()).get(cookieName(VIEWER_COOKIE))?.value;
    if (!token) return null;
    return (id) => readEntryAsViewer(config, id, token);
}

/**
 * Makes a workflow transition as the signed-in viewer. `"forbidden"` when there is no viewer, or
 * one of another tenant, so a request that has no right to ask is answered the same as a refusal.
 */
export async function transitionAsSignedInViewer(
    config: PressConfig,
    id: string,
    transition: string,
    data?: Record<string, unknown>,
): Promise<TransitionResult> {
    const viewer = await getViewer(config);
    if (!viewer || gateOutcome(viewer, {}, pinnedTenant(config)) !== "allow") return "forbidden";
    const token = (await cookies()).get(cookieName(VIEWER_COOKIE))?.value;
    if (!token) return "forbidden";
    return transitionAsViewer(config, id, transition, data, token);
}

/** The `viewer` binding scope: only what a page may show, never the token. */
export function viewerScope(viewer: Viewer | null): Record<string, unknown> {
    if (!viewer) return {};
    return { Id: viewer.id, Username: viewer.username, Tenant: viewer.tenant, Roles: viewer.roles, Capabilities: viewer.capabilities };
}

/**
 * A rule for who may see a route. `roles` lists role names, any one of which lets a viewer in; an
 * empty list admits any signed-in viewer. `signIn` is where a signed-out visitor is sent, and
 * without it they get the not-found page, the same as a viewer who is signed in but lacks the role.
 */
export interface ViewerGate {
    roles?: readonly string[];
    signIn?: string;
}

export type GateOutcome = "allow" | "sign-in" | "deny";

/**
 * Whether `viewer` passes the gate. Role names are compared as written, case included.
 *
 * `tenant` is the tenant resolved for this request. `/api/me` answers for the tenant a token was
 * issued in, whatever tenant the request names, so a token pasted into the cookie of another
 * tenant's host would pass on a role name alone. A viewer from any other tenant, or one with no
 * tenant, is refused when the site has one.
 */
export function gateOutcome(viewer: Viewer | null, gate: ViewerGate, tenant?: string): GateOutcome {
    if (!viewer) return "sign-in";
    if (tenant && viewer.tenant.toLowerCase() !== tenant.toLowerCase()) return "deny";
    const wanted = gate.roles ?? [];
    return wanted.length === 0 || wanted.some((r) => viewer.roles.includes(r)) ? "allow" : "deny";
}

/*
 * A viewer token for delivery reads (barakoPress #7).
 *
 * `POST /api/viewer-tokens` needs a credential holding `manage_public_delivery`. That credential is
 * `CMS_VIEWER_MINT_TOKEN`, read on the server per call. The minted token is held in this process
 * only and goes to the CMS and nowhere else: not a cookie, a prop, a header or a body this package
 * sends to a browser. Unset, or on any failure, there is no token and delivery reads stay anonymous.
 */
const MINT_MINUTES = 15;
const REFRESH_BEFORE_MS = 60_000;
const LONGEST_CACHE = 500;
const minted = new Map<string, { token: string; until: number }>();

/** The tenant a viewer token is bound to, read off its payload. The CMS signed it; this only compares. */
function tokenTenant(token: string): string | null {
    const payload = token.split(".")[1];
    if (!payload) return null;
    try {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { vtenant?: unknown };
        return typeof claims.vtenant === "string" ? claims.vtenant : null;
    } catch {
        return null;
    }
}

export async function mintViewerToken(config: PressConfig, viewer: Viewer): Promise<string | null> {
    const credential = readEnv().viewerMintToken?.trim();
    if (!credential || config.viewerSessions !== true) return null;
    if (!carriesSecretsSafely(cmsUrlFor(config))) return null;
    // The same tenant the gate compares against. A token for any other is not used.
    const tenant = (pinnedTenant(config) ?? viewer.tenant).toLowerCase();
    if (tenant === "" || viewer.tenant.toLowerCase() !== tenant) return null;

    const key = `${cmsUrlFor(config)}|${tenant}|${viewer.id}`;
    const held = minted.get(key);
    if (held && held.until - REFRESH_BEFORE_MS > Date.now()) return held.token;

    try {
        const res = await fetch(`${cmsUrlFor(config)}/api/viewer-tokens`, {
            method: "POST",
            headers: {
                ...(deliveryHeaders(config) as Record<string, string>),
                authorization: `Bearer ${credential}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ subject: viewer.id, lifetimeMinutes: MINT_MINUTES }),
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { token?: unknown; expiresAt?: unknown };
        const token = body.token;
        if (typeof token !== "string" || token === "" || token.length > LONGEST_TOKEN) return null;
        if (tokenTenant(token)?.toLowerCase() !== tenant) return null;
        const until = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : NaN;
        if (Number.isNaN(until)) return token;
        if (minted.size >= LONGEST_CACHE) minted.clear();
        minted.set(key, { token, until });
        return token;
    } catch (e) {
        if (e && typeof e === "object" && "digest" in e) throw e;
        return null;
    }
}

/** Forgets minted tokens. For tests. */
export function forgetMintedTokens() {
    minted.clear();
}
