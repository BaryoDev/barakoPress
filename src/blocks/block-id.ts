/*
 * The name an entry's block can be given, so a post body can place it.
 *
 * One rule, here, for both ends: `resolveBlocks` keeps an `id` on a block only when it passes
 * `isBlockId`, and a body marker names a block only when its text passes the same check. A marker
 * line whose text fails it is not a block's name, and says nothing about one.
 *
 * The id is author text on both sides. It is compared to other ids and nothing else: it is never
 * written into markup, a class, an attribute or a cache key, which is why the charset is as small
 * as it is.
 */

/** Longest id, in characters. */
export const MAX_BLOCK_ID = 64;

const BLOCK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** A letter or digit first, then letters, digits, `_` and `-`, at most MAX_BLOCK_ID long. Anything not a string fails. */
export function isBlockId(value: unknown): value is string {
    return typeof value === "string" && value.length <= MAX_BLOCK_ID && BLOCK_ID.test(value);
}

const OPEN = "{{block:";
const CLOSE = "}}";

export type Marker = { id: string } | { rejected: string };

/** The most spaces a marker line may start with. Four, or a tab, is indented code to the prose renderer. */
export const MAX_MARKER_INDENT = 3;

/**
 * What one line says. Up to three spaces, then `{{block:` and `}}` around text with no brace in it,
 * then any trailing whitespace, is a marker: a valid id names a block, anything else is `rejected`,
 * carrying the text for the log (see `loggable`). Four spaces or more, or a tab, before it makes
 * the line indented code to the prose renderer, so it is `null` and stays prose, and so is any
 * other line, including one with a second marker or more text on it.
 */
export function readMarker(line: string): Marker | null {
    let at = 0;
    while (at <= MAX_MARKER_INDENT && line.charCodeAt(at) === 32) at++;
    if (at > MAX_MARKER_INDENT) return null;
    const text = line.slice(at).trimEnd();
    if (text.length < OPEN.length + CLOSE.length || !text.startsWith(OPEN) || !text.endsWith(CLOSE)) return null;
    const inner = text.slice(OPEN.length, text.length - CLOSE.length);
    if (inner.includes("{") || inner.includes("}")) return null;
    return isBlockId(inner) ? { id: inner } : { rejected: loggable(inner) };
}

const LOGGED = 40;
// Written as a string so no line separator sits in the source as itself.
const UNSAFE_IN_LOG = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]", "g");

/**
 * Author text for the server log: control characters, line separators and bidi overrides replaced,
 * cut to a bounded length, and JSON-quoted so it cannot pass for part of the message.
 */
export function loggable(text: string): string {
    const clean = text.slice(0, LOGGED).replace(UNSAFE_IN_LOG, "?");
    return JSON.stringify(text.length > LOGGED ? `${clean}...` : clean);
}
