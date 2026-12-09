import { cmsUrlFor, type PressConfig } from "./config.js";
import { cmsCarriesSecrets, deliveryHeaders } from "./delivery.js";
import { challengeTenant } from "./viewer-challenge.js";
import { tenantClaim } from "./viewer-social.js";
import { openSession } from "./viewer.js";
import type { VisitorHeaders } from "./viewer-visitor.js";

/*
 * The second sign-in step for viewers: the call that finishes it.
 *
 * `POST /api/auth/mfa/verify` takes the challenge and the code and answers with the same token a
 * password sign-in does. Press decides nothing about the code. It forwards the code, and the CMS
 * counts wrong ones and locks the account, so there is no second counter here.
 */

/** `"invalid"` is a refusal and `"unavailable"` is anything else that kept the CMS from answering. Neither carries the CMS's words. */
export type VerifyResult = { ok: true } | { ok: false; reason: "invalid" | "unavailable" };

/**
 * Sends the challenge and the code to the CMS and, on a good answer, starts the viewer session the
 * same way the password path does. Sends the tenant like every other call and no cookie of the
 * visitor's. The token is only used when it belongs to this site's tenant: the challenge names a
 * person and not a tenant, and the CMS answers for the tenant of the request, so Press checks the
 * token's own `tenant` claim and does not rely on that. `visitor` is who is signing in, from
 * `visitorHeaders`, so the CMS counts the attempt against the visitor and not this server.
 */
export async function verifySecondStep(
    config: PressConfig,
    challenge: string,
    code: string,
    visitor: VisitorHeaders = {},
): Promise<VerifyResult> {
    // The challenge and the token do not travel over plain http to a CMS that is not on this machine or a host the operator listed.
    if (!cmsCarriesSecrets(config)) return { ok: false, reason: "unavailable" };
    let res: Response;
    try {
        res = await fetch(`${cmsUrlFor(config)}/api/auth/mfa/verify`, {
            method: "POST",
            headers: { ...visitor, ...(deliveryHeaders(config) as Record<string, string>), "content-type": "application/json" },
            body: JSON.stringify({ challengeToken: challenge, code }),
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
    } catch {
        return { ok: false, reason: "unavailable" };
    }
    // The CMS answers a wrong code, an expired or replayed challenge and a locked account with a 400.
    if (res.status === 400 || res.status === 401 || res.status === 403) return { ok: false, reason: "invalid" };
    if (!res.ok) {
        // A 404 is a CMS with no second step, a 429 is its sign-in limit. The status is all that is logged.
        console.warn(`viewer sign-in: the CMS answered the second step with ${res.status}`);
        return { ok: false, reason: "unavailable" };
    }
    let parsed: unknown;
    try {
        parsed = await res.json();
    } catch {
        return { ok: false, reason: "unavailable" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "unavailable" };
    const body = parsed as { token?: unknown; expiry?: unknown };
    const wanted = challengeTenant(config);
    // Stricter than the social exchange, which also has the CMS's `club` to compare: here the claim is the only
    // evidence of the tenant, and the CMS puts it in every token, so a token with none is not used.
    const claimed = typeof body.token === "string" ? tenantClaim(body.token) : null;
    if (wanted !== "" && claimed !== wanted) return { ok: false, reason: "invalid" };
    return (await openSession(body.token, body.expiry)) ? { ok: true } : { ok: false, reason: "unavailable" };
}
