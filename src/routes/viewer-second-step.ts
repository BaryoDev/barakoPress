import type { PressConfig } from "../config.js";
import { cookieName } from "../base-path.js";
import { shareSecret } from "../site.js";
import { returnPath } from "../site-path.js";
import { CHALLENGE_COOKIE, challengeTenant, clearChallenge, openChallenge } from "../viewer-challenge.js";
import { cookieValues } from "../viewer-social.js";
import { verifySecondStep } from "../viewer-verify.js";
import type { VisitorHeaders } from "../viewer-visitor.js";

/*
 * The second sign-in step, taken on the same route as the first: `POST /api/viewer/login` with a
 * `code` field, or a `cancel` field, which is what the `viewerSignIn` block's code form posts. A site
 * that mounted the login route needs nothing else. The challenge is not in the body: it is in the
 * challenge cookie, which only this server can read, and it goes from there to the CMS and nowhere else.
 *
 * What happens to the cookie. A good code and a cancel clear it. A cookie that cannot be opened
 * (expired, sealed for another tenant, two of that name, not a sealed value) is cleared too. Every
 * other failure keeps it, so a mistyped code is one call to the CMS and the form again, and the CMS
 * counts the wrong codes against the account. Starting over from the password would reset that count,
 * and would spend two of the CMS's sign-in attempts for one. It dies by itself after five minutes.
 *
 * This file builds no response. The login route does, so the redirects and the JSON answers of both
 * steps are written in one place.
 */

const LONGEST_CODE = 64;

export type SecondStep = {
    /** `signedIn` and `cancelled` end the step. `refused` is any answer that is not a session. `unavailable` is a CMS that did not answer. */
    outcome: "signedIn" | "cancelled" | "refused" | "unavailable";
    /** Where the visitor goes back to: the path the challenge was held for, else the form's own `next`. */
    path: string;
};

/** Whether a request's body is for the second step: it carries a `code` or a `cancel`. */
export const isSecondStep = (body: Record<string, unknown>): boolean => typeof body.code === "string" || body.cancel === "1" || body.cancel === true;

export async function takeSecondStep(
    config: PressConfig,
    cookieHeader: string | null,
    body: Record<string, unknown>,
    visitor: VisitorHeaders = {},
): Promise<SecondStep> {
    // Exactly one cookie of this name: two mean someone else wrote one for this host, and which one a browser sends first is not ours to trust.
    const held = cookieValues(cookieHeader, cookieName(CHALLENGE_COOKIE));
    const challenge = held.length === 1 ? openChallenge(held[0], challengeTenant(config), shareSecret()) : null;
    const path = challenge?.path ?? returnPath(body.next);

    if (body.cancel === "1" || body.cancel === true) {
        await clearChallenge();
        return { outcome: "cancelled", path };
    }
    if (!challenge) {
        // Something is there and cannot be used, so it goes. With nothing there is nothing to clear.
        if (held.length > 0) await clearChallenge();
        return { outcome: "refused", path };
    }

    // The ends are trimmed and the length is bounded, and nothing more: the CMS decides what a code is.
    const code = typeof body.code === "string" ? body.code.trim() : "";
    if (code === "" || code.length > LONGEST_CODE) return { outcome: "refused", path };

    const result = await verifySecondStep(config, challenge.challenge, code, visitor);
    if (!result.ok) return { outcome: result.reason === "invalid" ? "refused" : "unavailable", path };
    await clearChallenge();
    return { outcome: "signedIn", path };
}
