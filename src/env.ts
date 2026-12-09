/*
 * The one place this package reads the environment (barakoPress #51).
 *
 * Nothing else in `src/` names `process.env`, and `src/env.test.ts` fails if something starts to.
 * Before this, a value's read time depended on which value it was: `CMS_URL` and `CMS_TENANT` were
 * read inside `defineConfig`, which runs at module scope in a consumer's `press.config.ts`, while
 * the secrets, the default tenant, the renderer key and the console origins were read per request
 * in whichever file happened to want them. Nobody could say when a given variable was read without
 * going to look.
 *
 * So the rule is one rule: `readEnv` reads every value, and it is called where the value is used,
 * never at module scope. A value read at module scope is baked into whatever is prerendered at
 * build time, and one image here serves many tenants and many deployments.
 *
 * Values come back exactly as the environment has them. Trimming, splitting and length rules belong
 * to whoever uses the value: a secret with a trailing space is a different HMAC key, and trimming it
 * here would silently stop every webhook that verifies today.
 *
 * This file imports nothing, because `barakopress revalidate-key` runs under plain Node, which
 * cannot resolve `next/headers` from `site.ts`.
 */

export type Env = Record<string, string | undefined>;

/** Every environment value barakoPress reads, under the name the code uses for it. */
export interface PressEnv {
    /** `CMS_URL`. Where the delivery API is, from this server. */
    cmsUrl?: string;
    /** `CMS_TENANT`. Pins this process to one tenant, whatever host a request came to. */
    tenant?: string;
    /** `CMS_DEFAULT_TENANT`. The tenant for a host the CMS does not know. */
    defaultTenant?: string;
    /**
     * `CMS_TRUSTED_HTTP_HOSTS`. Host names, separated by commas or spaces, whose plain http `CMS_URL` may carry the
     * renderer key, a viewer's password and a viewer's token. Unset or empty, none, so only https and loopback do.
     */
    trustedHttpHosts?: string;
    /** `CMS_RENDERER_KEY`. Sent on every delivery read and on share link redemption, so the CMS rate limits by renderer rather than by every visitor sharing this container's one IP. */
    rendererKey?: string;
    /**
     * `CMS_VIEWER_MINT_TOKEN`. A CMS bearer token whose account holds `manage_public_delivery`, used on the
     * server only to mint a viewer token for the signed-in viewer. Never sent to a browser.
     */
    viewerMintToken?: string;
    /** `PRESS_CONSOLE_ORIGINS`. Comma separated browser origins allowed to read the block schema. */
    consoleOrigins?: string;
    /** `PRESS_SECRET`. The HMAC key for everything this renderer signs. */
    secret?: string;
    /** `REVALIDATE_SECRET`. The webhook key before `PRESS_SECRET`, read only while that is unset. */
    revalidateSecret?: string;
    /** `PRESS_PREVIEW_SECRET`. The share key before `PRESS_SECRET`, read only while that is unset. */
    previewSecret?: string;
    /** `PRESS_FONT_ORIGINS`. The origins a font stylesheet may be loaded from. */
    fontOrigins?: string;
    /** `PRESS_SCRIPT_ORIGINS`. The origins a site's analytics script may be loaded from. */
    scriptOrigins?: string;
    /** `PRESS_MEDIA_ORIGINS`. The browser-facing http origins on loopback that images and media may load from. */
    mediaOrigins?: string;
    /** `PRESS_CSP`. `off` stops a page sending its own Content-Security-Policy meta tag. Anything else leaves it on. */
    csp?: string;
    /** `NODE_ENV`. The page policy is sent only when this is `production`. */
    nodeEnv?: string;
    /** `PRESS_SHARE_IMAGE_FONT`. Path to a font file (ttf, otf or woff) the generated share image draws with. Unset, no image is generated. */
    shareImageFont?: string;
    /** `PRESS_TRAILING_SLASH`. `true` when the build serves every path with a trailing slash. */
    trailingSlash?: string;
    /** `BASE_PATH`. The path prefix this site is served under, such as `/kape-ana`. Unset, the site is at the root. */
    basePath?: string;
}

/** The variable each value comes from. A log line names this, never the value. */
export const ENV_NAMES = {
    cmsUrl: "CMS_URL",
    tenant: "CMS_TENANT",
    defaultTenant: "CMS_DEFAULT_TENANT",
    trustedHttpHosts: "CMS_TRUSTED_HTTP_HOSTS",
    rendererKey: "CMS_RENDERER_KEY",
    viewerMintToken: "CMS_VIEWER_MINT_TOKEN",
    consoleOrigins: "PRESS_CONSOLE_ORIGINS",
    secret: "PRESS_SECRET",
    revalidateSecret: "REVALIDATE_SECRET",
    previewSecret: "PRESS_PREVIEW_SECRET",
    fontOrigins: "PRESS_FONT_ORIGINS",
    scriptOrigins: "PRESS_SCRIPT_ORIGINS",
    mediaOrigins: "PRESS_MEDIA_ORIGINS",
    csp: "PRESS_CSP",
    nodeEnv: "NODE_ENV",
    shareImageFont: "PRESS_SHARE_IMAGE_FONT",
    trailingSlash: "PRESS_TRAILING_SLASH",
    basePath: "BASE_PATH",
} as const satisfies Record<keyof PressEnv, string>;

/** Reads every value, now. Call it where the value is used, never at module scope. */
export function readEnv(env: Env | undefined = process.env): PressEnv {
    const out: PressEnv = {};
    for (const key of Object.keys(ENV_NAMES) as (keyof PressEnv)[]) {
        const value = env[ENV_NAMES[key]];
        if (value !== undefined) out[key] = value;
    }
    return out;
}
