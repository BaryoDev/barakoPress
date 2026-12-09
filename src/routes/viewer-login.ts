import type { PressConfig } from "../config.js";
import { withBase } from "../base-path.js";
import { resolveSite } from "../site.js";
import { signIn } from "../viewer.js";
import { visitorHeaders } from "../viewer-visitor.js";
import { sitePath } from "../site-path.js";
import { sameOrigin } from "./share.js";
import { isSecondStep, takeSecondStep } from "./viewer-second-step.js";

/*
 * POST: sign a viewer in (barakoPress #7). Body is JSON `{ "username", "password" }`, or a form
 * (`application/x-www-form-urlencoded`) with `username`, `password` and an optional `next`, which
 * is what the `viewerSignIn` block posts. The token goes into an http-only cookie and is not in the
 * response. A form is answered with a redirect to `next` (a path on this site, `/` otherwise), with
 * `?signin=<reason>` added when it failed. Answers 404 unless the config sets `viewerSessions`, so a
 * site that does not opt in has no such route.
 *
 * An account that needs a second step gets `?signin=code` and a challenge cookie, and the block draws
 * the code form. A JSON caller gets 202 `{ "signedIn": false, "step": "code" }` and the same cookie.
 * The code is posted to this same route, as `code` (or `cancel`), and `routes/viewer-second-step.ts`
 * takes it from there: a good code lands on the return path with a session, and any failure comes back
 * with `?signin=verify` and the code form again, since the challenge is kept for five minutes. A JSON
 * caller gets 200, 401 or 502.
 */

const MAX_BODY_BYTES = 4096;
const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" } as const;

const reply = (status: number, body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), { status, headers: { ...NO_STORE, "content-type": "application/json" } });

const isForm = (request: Request) => (request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded");

/** `path` with `?signin=<reason>` added, which the sign-in block shows as a plain line. */
export function withReason(path: string, reason: string): string {
    const url = new URL(sitePath(path), "http://site.invalid");
    url.searchParams.set("signin", reason);
    return `${url.pathname}${url.search}${url.hash}`;
}

/** The body as a record, a form or JSON, or null when it is too big or not readable. */
async function readBody(request: Request): Promise<Record<string, unknown> | null> {
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return null;
    try {
        const body: unknown = isForm(request) ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw);
        return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

function credentialsOf(body: Record<string, unknown> | null): { username: string; password: string; next: string } | null {
    if (typeof body?.username !== "string" || typeof body.password !== "string") return null;
    if (body.username === "" || body.password === "") return null;
    return { username: body.username, password: body.password, next: sitePath(body.next) };
}

const see = (path: string) => new Response(null, { status: 303, headers: { ...NO_STORE, location: withBase(path) } });

export function createViewerLoginRoute(base: PressConfig) {
    return async function POST(request: Request): Promise<Response> {
        if (base.viewerSessions !== true) return new Response("Not found", { status: 404, headers: NO_STORE });
        const config = await resolveSite(base, request.headers);
        if (!config) return new Response("Not found", { status: 404, headers: NO_STORE });
        const hostHeader = config.sites?.hostHeader ?? "host";
        if (!sameOrigin(request, hostHeader)) return reply(403, { error: "cross-site" });
        const form = isForm(request);
        const body = await readBody(request);
        if (body && isSecondStep(body)) {
            const step = await takeSecondStep(config, request.headers.get("cookie"), body, visitorHeaders(config, request));
            if (form) return see(step.outcome === "signedIn" || step.outcome === "cancelled" ? step.path : withReason(step.path, "verify"));
            if (step.outcome === "signedIn") return reply(200, { signedIn: true });
            if (step.outcome === "cancelled") return reply(200, { cancelled: true });
            return step.outcome === "refused" ? reply(401, { error: "invalid" }) : reply(502, { error: "unavailable" });
        }
        const credentials = credentialsOf(body);
        if (!credentials) return form ? see(withReason("/", "invalid")) : reply(400, { error: "bad request" });
        const result = await signIn(config, { username: credentials.username, password: credentials.password }, credentials.next, visitorHeaders(config, request));
        if (form) return see(result.ok ? credentials.next : withReason(credentials.next, result.reason));
        if (result.ok) return reply(200, { signedIn: true });
        if (result.reason === "code") return reply(202, { signedIn: false, step: "code" });
        if (result.reason === "invalid") return reply(401, { error: "invalid" });
        if (result.reason === "approval") return reply(403, { error: "approval" });
        return reply(502, { error: "unavailable" });
    };
}
