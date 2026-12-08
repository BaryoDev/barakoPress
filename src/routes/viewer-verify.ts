import type { PressConfig } from "../config.js";
import { cookieName, withBase } from "../base-path.js";
import { resolveSite, shareSecret } from "../site.js";
import { returnPath } from "../site-path.js";
import { CHALLENGE_COOKIE, challengeTenant, clearChallenge, openChallenge } from "../viewer-challenge.js";
import { cookieValues } from "../viewer-social.js";
import { verifySecondStep } from "../viewer-verify.js";
import { sameOrigin } from "./share.js";
import { withReason } from "./viewer-login.js";

/*
 * POST: finish a sign-in that needs a second step. Body is a form (`application/x-www-form-urlencoded`)
 * with `code` and an optional `next`, which is what the `viewerSignIn` block's code form posts, or
 * JSON `{ "code" }`. The challenge is not in the body: it is in the challenge cookie, which only this
 * server can read, and it goes from there to the CMS and nowhere else.
 *
 * The cookie is cleared on every exit that reads it: a good code, a wrong one, an expired challenge,
 * a CMS that did not answer, a cancel. So a challenge is tried once, and a visitor who got the code
 * wrong signs in again from the password. A request refused for coming from another site reads and
 * clears nothing, so a page on another site cannot cancel a sign-in under way.
 *
 * A form is answered with a redirect: to the return path the challenge holds on a good code, and to
 * it with `?signin=verify` on any failure. The one line the block shows for that does not say what was
 * wrong, because a wrong code, an expired challenge, a challenge for another tenant and one used
 * already all end the same way. A form with `cancel` clears the challenge, asks the CMS nothing and
 * goes back with no reason. Answers 404 unless the config sets `viewerSessions`, so a site that does
 * not opt in has no such route.
 */

const MAX_BODY_BYTES = 4096;
const LONGEST_CODE = 64;
const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" } as const;

const reply = (status: number, body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), { status, headers: { ...NO_STORE, "content-type": "application/json" } });

const see = (path: string) => new Response(null, { status: 303, headers: { ...NO_STORE, location: withBase(path) } });

const isForm = (request: Request) => (request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded");

interface Body {
    code: string | null;
    cancel: boolean;
    next: string;
}

/** What the request holds, or null when it is too big or not readable. The code is trimmed at its ends and bounded, nothing more. */
async function readBody(request: Request, form: boolean): Promise<Body | null> {
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return null;
    try {
        const body: { code?: unknown; cancel?: unknown; next?: unknown } = form ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw);
        const code = typeof body?.code === "string" ? body.code.trim() : "";
        return {
            code: code !== "" && code.length <= LONGEST_CODE ? code : null,
            cancel: body?.cancel === "1" || body?.cancel === true,
            next: returnPath(body?.next),
        };
    } catch {
        return null;
    }
}

export function createViewerVerifyRoute(base: PressConfig) {
    return async function POST(request: Request): Promise<Response> {
        if (base.viewerSessions !== true) return new Response("Not found", { status: 404, headers: NO_STORE });
        if (!sameOrigin(request, base.sites?.hostHeader ?? "host")) return reply(403, { error: "cross-site" });
        const form = isForm(request);
        try {
            const config = await resolveSite(base, request.headers);
            if (!config) return new Response("Not found", { status: 404, headers: NO_STORE });
            const body = await readBody(request, form);
            // Exactly one cookie of this name: two mean someone else wrote one for this host, and which one a browser sends first is not ours to trust.
            const held = cookieValues(request.headers.get("cookie"), cookieName(CHALLENGE_COOKIE));
            const challenge = held.length === 1 ? openChallenge(held[0], challengeTenant(config), shareSecret()) : null;
            const path = challenge?.path ?? body?.next ?? "/";

            if (body?.cancel) return form ? see(path) : reply(200, { cancelled: true });

            const result =
                challenge && body?.code
                    ? await verifySecondStep(config, challenge.challenge, body.code)
                    : ({ ok: false, reason: "invalid" } as const);
            if (!form) {
                if (result.ok) return reply(200, { signedIn: true });
                return result.reason === "invalid" ? reply(401, { error: "invalid" }) : reply(502, { error: "unavailable" });
            }
            return see(result.ok ? path : withReason(path, "verify"));
        } finally {
            await clearChallenge();
        }
    };
}
