import { cookieName, withBase } from "../base-path.js";
import { pinnedTenant, type PressConfig } from "../config.js";
import { returnPath } from "../site-path.js";
import { resolveSite } from "../site.js";
import {
    DEVICE_COOKIE,
    SOCIAL_COOKIE,
    SOCIAL_COOKIE_SECONDS,
    SOCIAL_PROVIDERS,
    cookieValue,
    deviceCookie,
    exchangeCode,
    isCode,
    openState,
    sealState,
    socialProviders,
    socialSecret,
    startPath,
    stateTenant,
} from "../viewer-social.js";
import { cookieHeader, sameOrigin } from "./share.js";
import { withReason } from "./viewer-login.js";

/*
 * Social sign-in for viewers: two routes. Both answer 404 unless the config sets `viewerSessions`.
 *
 * START, `GET /api/viewer/social?provider=google&next=/where/to/go`. Checks the provider is one the
 * CMS lists for this tenant, sets the state cookie and redirects to the CMS start route on this
 * site's own host. The visitor reaches it from a link on the sign-in block, so a request that a page
 * on another site started is refused. It is a link and not a form because the site's
 * `form-action 'self'` policy would stop a browser at the redirect to the provider after a post.
 *
 * CALLBACK, `GET /auth/social?code=...`, where the CMS sends the browser once the provider has
 * vouched for the visitor. The code is in the URL by the CMS's design, so this route never logs the
 * URL or the code, sends `Referrer-Policy: no-referrer`, and answers every case with a redirect, so
 * the code does not stay in the address bar or in history. It does not check where the request came
 * from: it always comes from another site, through the provider.
 */

const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" } as const;

const notFound = () => new Response("Not found", { status: 404, headers: NO_STORE });

const forbidden = () =>
    new Response(JSON.stringify({ error: "cross-site" }), { status: 403, headers: { ...NO_STORE, "content-type": "application/json" } });

/** A 303 to `location`, exactly as written, with its cookies. */
const see = (location: string, cookies: string[] = []): Response => {
    const headers = new Headers({ ...NO_STORE, location });
    for (const c of cookies) headers.append("set-cookie", c);
    return new Response(null, { status: 303, headers });
};

/** Back to a page of this site. `fragment` is appended as written: the callback uses an empty one to replace the CMS's. */
const back = (path: string, cookies: string[] = [], fragment = ""): Response => see(`${withBase(path)}${fragment}`, cookies);

let saidNoSecret = false;
let saidNoCode = false;

export function createViewerSocialStartRoute(base: PressConfig) {
    return async function GET(request: Request): Promise<Response> {
        if (base.viewerSessions !== true) return notFound();
        let config: PressConfig | null;
        try {
            config = await resolveSite(base, request.headers);
        } catch {
            return back(withReason("/", "social"));
        }
        if (!config) return notFound();
        if (!sameOrigin(request, config.sites?.hostHeader ?? "host")) return forbidden();

        const query = new URL(request.url).searchParams;
        const next = returnPath(query.get("next"));

        const secret = socialSecret();
        if (!secret) {
            if (!saidNoSecret) {
                saidNoSecret = true;
                console.warn("viewer sign-in: PRESS_SECRET (else PRESS_PREVIEW_SECRET) is unset or shorter than 32 characters, so social sign-in is off");
            }
            return back(withReason(next, "social"));
        }
        // The name goes into the redirect only as one of the fixed keys, and only when the CMS lists it.
        const provider = SOCIAL_PROVIDERS.find((p) => p.key === query.get("provider"))?.key;
        if (!provider || !(await socialProviders(config)).includes(provider)) return back(withReason(next, "social"));

        // The CMS start route is on this host (see `startPath`), so the location is not given the base path.
        return see(startPath(provider, pinnedTenant(config)), [
            cookieHeader(SOCIAL_COOKIE, sealState(next, stateTenant(config), secret), SOCIAL_COOKIE_SECONDS),
        ]);
    };
}

/** Clears both cookies the sign-in used, whatever came of it. The CMS's own removal is Path=/, HttpOnly, Secure. */
const spent = () => [cookieHeader(SOCIAL_COOKIE, "", 0), `${DEVICE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure`];

export function createViewerSocialCallbackRoute(base: PressConfig) {
    return async function GET(request: Request): Promise<Response> {
        if (base.viewerSessions !== true) return notFound();
        let config: PressConfig | null;
        try {
            config = await resolveSite(base, request.headers);
        } catch {
            return back(withReason("/", "social"), spent());
        }
        if (!config) return notFound();

        const header = request.headers.get("cookie");
        const state = openState(cookieValue(header, cookieName(SOCIAL_COOKIE)), stateTenant(config), socialSecret());
        const code = new URL(request.url).searchParams.get("code");
        if (!isCode(code)) {
            // With the CMS's `ExternalAuth:CodeHandoff` off, a finished sign-in lands here with its tokens in
            // the fragment, which no server sees. The empty fragment on this Location replaces it, so the
            // redirect does not carry the tokens on to the next page and into its history.
            if (!saidNoCode) {
                saidNoCode = true;
                console.warn("viewer sign-in: a social sign-in came back with no code. Is ExternalAuth:CodeHandoff on in the CMS?");
            }
            return back(withReason(state?.path ?? "/", "social"), spent(), "#");
        }

        const device = deviceCookie(header);
        // Without a state cookie this site did not start the sign-in, and with no device cookie the CMS
        // would refuse the code anyway. Neither asks the CMS.
        if (!state || !device) return back(withReason(state?.path ?? "/", "social"), spent());

        const result = await exchangeCode(config, code, device);
        if (!result.ok) return back(withReason(state.path, result.reason === "mfa" ? "mfa" : "social"), spent());
        return back(state.path, spent());
    };
}
