const PLACEHOLDER = "http://site.invalid";

/** The longest path kept, as written and again as stored. */
const MAX_PATH = 512;

/**
 * A path on this site, normalised, or `fallback`. Used wherever an editor or a form field names
 * where to send a visitor. The value is parsed the way a browser would parse it and checked
 * afterwards: the origin must be unchanged and the path must not begin with `//`, which a browser
 * reads as another host. Backslashes and control characters are refused before parsing, since a
 * browser drops or rewrites them.
 */
export function sitePath(value: unknown, fallback = "/"): string {
    if (typeof value !== "string" || value.length > MAX_PATH || !value.startsWith("/")) return fallback;
    if (/[\u0000-\u001f\u007f\\]/.test(value)) return fallback;
    let url: URL;
    try {
        url = new URL(value, PLACEHOLDER);
    } catch {
        return fallback;
    }
    if (url.origin !== PLACEHOLDER || url.pathname.startsWith("//")) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Where to send a visitor after a sign-in: `sitePath`, and then the same check on the path as the
 * browser will finally read it. `sitePath` looks at the text as written, so `/%2f%2fhost` passes it.
 * That one is harmless in a `Location` header today, but a proxy or a client that decodes once would
 * read `//host`. The path is decoded once here, and one that does not decode, or decodes to a
 * protocol-relative path, a backslash or a control character, falls back.
 */
export function returnPath(value: unknown, fallback = "/"): string {
    const path = sitePath(value, fallback);
    const end = path.search(/[?#]/);
    const pathname = end < 0 ? path : path.slice(0, end);
    let decoded: string;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return fallback;
    }
    if (decoded.startsWith("//") || /[\u0000-\u001f\u007f\\]/.test(decoded)) return fallback;
    // `sitePath` bounds the text as written, and the path it hands back is percent-encoded, so it can be longer:
    // 60 three-byte characters are 540 once written out. The bound applies to what is kept, so a path the start
    // route signs is one this function accepts again at the callback, and the state cookie stays small.
    if (path.length > MAX_PATH) return fallback;
    return path;
}
