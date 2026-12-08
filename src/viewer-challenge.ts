import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { cookieName, cookiePath } from "./base-path.js";
import { pinnedTenant, type PressConfig } from "./config.js";
import { returnPath } from "./site-path.js";
import { shareSecret } from "./site.js";

/*
 * The second sign-in step for viewers: the challenge cookie.
 *
 * When the CMS answers a correct password, or a correct provider sign-in, with "this account needs a
 * code", it hands back a challenge instead of a token. The challenge is a credential for the second
 * step, so it is treated like the viewer cookie: it lives in an HttpOnly, Secure, host scoped cookie
 * and nowhere else. It is not in a page, a prop, a URL, a response body or a log line. Unlike the
 * viewer token it is also encrypted, so a copy of the cookie header from a proxy log holds nothing
 * readable, and it is bound to this site's tenant and to the return path the visitor started from.
 *
 * The cookie is kept while the visitor is still on the second step, so a mistyped code costs one call
 * to the CMS and not a new password sign-in. It is cleared when the step ends (a good code, a cancel) or
 * when it can no longer be opened (expired, another tenant, two of them), and it dies by itself at five
 * minutes. The CMS counts wrong codes against the account, and a password sign-in would reset that count.
 *
 * This file imports no sign-in code, so the password path, the social path and the verify route can
 * all use it without importing each other.
 */

/** Host-only by its prefix. Under a base path it becomes `__Secure-` with the prefix as its path. */
export const CHALLENGE_COOKIE = "__Host-press-mfa";

/** As long as the CMS keeps a challenge, so the cookie never outlives what it holds. */
export const CHALLENGE_SECONDS = 5 * 60;

/** A JWT's alphabet. How much of it a cookie can hold is checked when the cookie is made, against the real size. */
const CHALLENGE = /^[A-Za-z0-9._-]{1,4096}$/;
const SEALED = /^([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{1,6144})\.([A-Za-z0-9_-]{22})$/;

/** What a browser keeps of one Set-Cookie: the name, the value and the attributes together. */
const COOKIE_LIMIT = 4096;
/** The attributes this cookie carries besides its path, with room for an Expires. */
const COOKIE_ATTRIBUTES = 96;
const ADDITIONAL_DATA = Buffer.from("press-mfa");

// A key made for this one purpose, so the state cookie's key and the share cookie's never open this.
const challengeKey = (secret: string) => createHmac("sha256", secret).update("press-mfa.").digest();

/** The tenant a challenge is bound to. A site with none is bound to the empty string. */
export const challengeTenant = (config: PressConfig): string => (pinnedTenant(config) ?? "").toLowerCase();

/** The cookie value for a challenge held now. The caller has checked `challenge` and `path`. */
export function sealChallenge(challenge: string, path: string, tenant: string, secret: string, now: number = Date.now()): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", challengeKey(secret), iv);
    cipher.setAAD(ADDITIONAL_DATA);
    const payload = JSON.stringify({ c: challenge, p: path, t: tenant, e: Math.floor(now / 1000) + CHALLENGE_SECONDS });
    const sealed = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
    return `${iv.toString("base64url")}.${sealed.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}

/**
 * The challenge and the return path a cookie holds, when this server sealed it with this secret for
 * this tenant and it has not expired. Any other value, whatever is wrong with it, is null.
 */
export function openChallenge(
    value: string | null | undefined,
    tenant: string,
    secret: string | null,
    now: number = Date.now(),
): { challenge: string; path: string } | null {
    if (!value || !secret) return null;
    const m = SEALED.exec(value);
    if (!m) return null;
    let parsed: { c?: unknown; p?: unknown; t?: unknown; e?: unknown };
    try {
        const decipher = createDecipheriv("aes-256-gcm", challengeKey(secret), Buffer.from(m[1], "base64url"));
        decipher.setAAD(ADDITIONAL_DATA);
        decipher.setAuthTag(Buffer.from(m[3], "base64url"));
        parsed = JSON.parse(Buffer.concat([decipher.update(Buffer.from(m[2], "base64url")), decipher.final()]).toString("utf8")) as typeof parsed;
    } catch {
        return null;
    }
    if (typeof parsed.c !== "string" || !CHALLENGE.test(parsed.c) || parsed.t !== tenant) return null;
    if (typeof parsed.e !== "number" || parsed.e * 1000 <= now || parsed.e * 1000 > now + (CHALLENGE_SECONDS + 60) * 1000) return null;
    // Checked again on the way out: the seal says this server wrote it, not that the path is still safe to follow.
    const path = returnPath(parsed.p);
    return typeof parsed.p === "string" && path === parsed.p ? { challenge: parsed.c, path } : null;
}

let saidNoSecret = false;
let saidTooLarge = false;

/**
 * Keeps the challenge the CMS issued in the challenge cookie, bound to this site's tenant and to the
 * page the visitor started from. Anything but `"held"` writes nothing. `"off"` is a site with no secret to
 * seal with, and the visitor is told to sign in another way. `"unavailable"` is a value that is not a
 * challenge a cookie can hold, or one too large for a cookie (an account with many external role grants
 * gets a long one), and the visitor gets the plain line. Neither logs the challenge.
 */
export async function holdChallenge(config: PressConfig, challenge: unknown, path: string): Promise<"held" | "off" | "unavailable"> {
    const secret = shareSecret();
    if (!secret) {
        if (!saidNoSecret) {
            saidNoSecret = true;
            console.warn("viewer sign-in: PRESS_SECRET (else PRESS_PREVIEW_SECRET) is unset or shorter than 32 characters, so the second sign-in step is off");
        }
        return "off";
    }
    if (typeof challenge !== "string" || !CHALLENGE.test(challenge)) return "unavailable";
    const name = cookieName(CHALLENGE_COOKIE);
    const where = cookiePath();
    const value = sealChallenge(challenge, returnPath(path), challengeTenant(config), secret);
    if (name.length + 1 + value.length + where.length + COOKIE_ATTRIBUTES > COOKIE_LIMIT) {
        if (!saidTooLarge) {
            saidTooLarge = true;
            console.warn("viewer sign-in: the CMS issued a second step challenge too large for a cookie, so that sign-in is refused");
        }
        return "unavailable";
    }
    (await cookies()).set(name, value, { httpOnly: true, secure: true, sameSite: "lax", path: where, maxAge: CHALLENGE_SECONDS });
    return "held";
}

/** Whether this browser holds a challenge for this site, for the sign-in block to draw the code form. Nothing of it is returned. */
export async function pendingSecondStep(config: PressConfig): Promise<boolean> {
    const secret = shareSecret();
    if (!secret) return false;
    const held = (await cookies()).get(cookieName(CHALLENGE_COOKIE))?.value;
    return openChallenge(held, challengeTenant(config), secret) !== null;
}

/**
 * Clears the challenge cookie when this browser holds one, and writes nothing when it does not. A session
 * that starts by any path calls this, so a challenge left from an earlier attempt does not outlive the
 * sign-in that made it moot, and bring the code form back after the visitor signs out.
 */
export async function clearChallengeIfHeld(): Promise<void> {
    if ((await cookies()).get(cookieName(CHALLENGE_COOKIE))) await clearChallenge();
}

/**
 * Clears the challenge cookie in the browser. It goes through `cookies().set`, like the viewer cookie,
 * because Next re-reads a Set-Cookie header written by hand when it merges the two, and its reader
 * drops a `Max-Age=0`. The past `expires` is what a browser needs either way.
 */
export async function clearChallenge(): Promise<void> {
    (await cookies()).set(cookieName(CHALLENGE_COOKIE), "", {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: cookiePath(),
        maxAge: 0,
        expires: new Date(0),
    });
}
