import { Lexer, type Token } from "marked";
import { loggable, readMarker, type Marker } from "./block-id.js";

/*
 * A post body with entry blocks between its paragraphs.
 *
 * A paragraph line that is exactly `{{block:ID}}` (trimmed) asks for the entry's block with that id at that point. This splits the body there. It runs on the
 * markdown source, before `renderProse`, and hands back text and ids only: the prose pieces still go
 * through the sanitiser one by one, and the blocks are drawn by the caller as React nodes, so no
 * block markup is ever in a string that is rendered as markdown, and no prose reaches the page
 * without it.
 */

/*
 * How many marker lines one body may carry before the rest stay prose. An entry's list holds up to
 * MAX_LIST_ITEMS before a list field stops, and the whole tree is bounded by MAX_BLOCKS; a body
 * names blocks of its entry's list, so the list's own width is the useful bound. Counted per marker
 * line read, valid or not, so a body of a million markers costs a hundred and says so once.
 */
export const MAX_BODY_BLOCKS = 100;

/*
 * Link reference definitions are carried to every piece, so a link written above a marker and
 * defined below it still links. Each piece is rendered with them in front, so a body that defines
 * thousands would multiply: only this many, and this much text, are carried.
 */
export const MAX_CARRIED_DEFINITIONS = 200;
const MAX_CARRIED_CHARACTERS = 32_768;

/*
 * Where a marker counts is decided by the markdown renderer's own reading of the body, not by this
 * file scanning lines. The body is lexed once with marked's lexer, the same options `renderProse`
 * uses, and a marker line is read only inside a top-level paragraph. Every other top-level token
 * (code, list, quote, table, html, heading, rule, definition) is prose as a whole, so a marker in a
 * fence, in indented code, in a list item, in a quote, in a table or in an HTML block stays text,
 * because that is where the renderer puts it. A marker line inside a longer paragraph still splits
 * it in two.
 *
 * The tokens' `raw` strings, in order, are the source. That is checked as the offsets are walked:
 * a token that is not where the walk expects it, or a walk that stops short of the end of the body,
 * means this version of the lexer reads the source differently from what this relies on, and no
 * marker is read in that body. The one difference seen in marked 18 is a final list whose raw has
 * its trailing whitespace changed, which is allowed on the last token only.
 */
export interface MarkerLine {
    /** Where the line starts and ends in the body, the end before its line break. */
    at: number;
    end: number;
    marker: Marker;
}

export function markerLines(text: string, tokens: readonly Pick<Token, "type" | "raw">[], limit = MAX_BODY_BLOCKS + 1): MarkerLine[] | null {
    const found: MarkerLine[] = [];
    let offset = 0;
    for (let i = 0; i < tokens.length; i++) {
        const { type, raw } = tokens[i];
        let stop = offset + raw.length;
        if (!text.startsWith(raw, offset)) {
            const tail = text.slice(offset);
            if (i !== tokens.length - 1 || tail.trimEnd() !== raw.trimEnd()) return null;
            stop = text.length;
        }
        if (type === "paragraph" && found.length < limit) {
            let at = offset;
            while (at < stop && found.length < limit) {
                const newline = text.indexOf("\n", at);
                const end = newline === -1 || newline >= stop ? stop : newline;
                const marker = readMarker(text.slice(at, end));
                if (marker) found.push({ at, end, marker });
                at = end + 1;
            }
        }
        offset = stop;
    }
    return offset === text.length ? found : null;
}

/*
 * The body's link reference definitions, as written, first one for a name winning, the way marked
 * reads them. A definition in a fenced code block or in the middle of a paragraph is not one, and
 * is not here, because this reads marked's own tokens of the whole body.
 */
function definitionsOf(tokens: readonly Token[]): { lines: string[]; dropped: number } {
    const lines: string[] = [];
    const seen = new Set<string>();
    let dropped = 0;
    let size = 0;
    const walk = (tokens: Token[]) => {
        for (const token of tokens) {
            if (token.type === "def") {
                const { tag, raw } = token as unknown as { tag: string; raw: string };
                if (seen.has(tag)) continue;
                seen.add(tag);
                const line = raw.trimEnd();
                if (lines.length >= MAX_CARRIED_DEFINITIONS || size + line.length > MAX_CARRIED_CHARACTERS) dropped++;
                else {
                    lines.push(line);
                    size += line.length;
                }
            } else if (token.type === "blockquote") walk((token as unknown as { tokens: Token[] }).tokens);
            else if (token.type === "list") for (const item of (token as unknown as { items: { tokens: Token[] }[] }).items) walk(item.tokens);
        }
    };
    walk(tokens as Token[]);
    return { lines, dropped };
}

export type BodySplitPiece = { prose: string } | { block: string };

export interface BodySplit {
    /** Prose to render and ids to draw, in body order. Prose that is only whitespace is left out. */
    pieces: BodySplitPiece[];
    /** The ids a `block` piece names. */
    used: ReadonlySet<string>;
    /** Whether any marker line was taken out of the prose. When false, `pieces` is the body as it was. */
    changed: boolean;
}

export interface SplitOptions {
    /** Ids that more than one block of the entry carries. The first block has the id; a marker naming one is said. */
    shared?: ReadonlySet<string>;
    /** Reads the body's top-level tokens. marked's lexer unless a test hands in another. */
    lex?: (text: string) => Token[];
}

// The options `renderProse` parses with, so the body is read the way it will be drawn.
const lexBody = (text: string): Token[] => Lexer.lex(text, { gfm: true, breaks: false });

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * Splits `body` at its marker lines, one pass.
 *
 * A marker whose id is in `known` and not yet used becomes a `block` piece. A marker that names no
 * known block, one whose text is not a valid id, and a second marker for an id already placed are
 * each taken out of the body: a block is drawn once, so a repeat is treated as unknown rather than
 * drawn twice, which would repeat every element id the block draws. Prose either side of a line
 * taken out is joined back as it was. What was wrong in the body is said in one line, once.
 *
 * Marker lines past MAX_BODY_BLOCKS, and every line that is not in a top-level paragraph by
 * marked's reading (see `markerLines`), stay prose. When a marker was taken, each prose piece also
 * starts with the body's link reference definitions, so a link in one piece can be defined in
 * another.
 */
export function splitBody(body: string, known: ReadonlySet<string>, options: SplitOptions = {}): BodySplit {
    // The prose renderer reads line breaks this way, so a CRLF body splits where an LF body does.
    const text = body.replace(/\r\n?/g, "\n");
    const used = new Set<string>();
    if (!text.includes("{{block:")) return { pieces: text.trim() === "" ? [] : [{ prose: text }], used, changed: false };

    const whole = (): BodySplit => ({ pieces: text.trim() === "" ? [] : [{ prose: text }], used, changed: false });
    let tokens: Token[] = [];
    let lines: MarkerLine[] | null = null;
    try {
        tokens = (options.lex ?? lexBody)(text);
        lines = markerLines(text, tokens);
    } catch {
        lines = null;
    }
    if (!lines) {
        console.warn("blocks: the markdown renderer read a post body in a way this version does not follow, so no block markers were read in it");
        return whole();
    }
    if (lines.length === 0) return whole();

    const pieces: BodySplitPiece[] = [];
    let kept: string[] = [];
    let from = 0;
    let markers = 0;
    let changed = false;
    let capped = false;
    const problems = { unknown: 0, repeated: 0, invalid: 0, shared: 0 };
    const first = new Set<string>();
    const note = (name: string) => {
        if (first.size < 3) first.add(name);
    };

    const flush = () => {
        const prose = kept.join("\n");
        kept = [];
        if (prose.trim() !== "") pieces.push({ prose });
    };

    for (const { at, end, marker } of lines) {
        if (markers >= MAX_BODY_BLOCKS) {
            capped = true;
            break;
        }
        markers++;
        changed = true;
        // The line is cut out, with the line break before it, and the prose either side is kept.
        if (at > from) kept.push(text.slice(from, at - 1));
        from = end + 1;

        if ("rejected" in marker) {
            problems.invalid++;
            note(marker.rejected);
        } else if (used.has(marker.id)) {
            problems.repeated++;
            note(loggable(marker.id));
        } else if (!known.has(marker.id)) {
            problems.unknown++;
            note(loggable(marker.id));
        } else {
            used.add(marker.id);
            if (options.shared?.has(marker.id)) {
                problems.shared++;
                note(loggable(marker.id));
            }
            flush();
            pieces.push({ block: marker.id });
        }
    }

    if (from <= text.length) kept.push(text.slice(from));
    flush();

    let dropped = 0;
    if (changed) {
        const defined = definitionsOf(tokens);
        dropped = defined.dropped;
        if (defined.lines.length > 0) {
            const front = `${defined.lines.join("\n")}\n\n`;
            for (let i = 0; i < pieces.length; i++) {
                const piece = pieces[i];
                if ("prose" in piece) pieces[i] = { prose: front + piece.prose };
            }
        }
    }

    const parts: string[] = [];
    if (problems.unknown) parts.push(`${plural(problems.unknown, "marker")} named no block`);
    if (problems.repeated) parts.push(`${plural(problems.repeated, "marker")} named a block already placed`);
    if (problems.invalid) parts.push(`${plural(problems.invalid, "marker")} had no valid id`);
    if (problems.shared) parts.push(`${plural(problems.shared, "marker")} named an id that more than one block has, so the first block was placed`);
    if (capped) parts.push(`the markers after the ${MAX_BODY_BLOCKS}th stayed text`);
    if (dropped) parts.push(`${plural(dropped, "link definition")} past the limit were not carried to every piece`);
    if (parts.length > 0) {
        const ids = first.size > 0 ? ` (first: ${[...first].join(", ")})` : "";
        console.warn(`blocks: in a post body, ${parts.join("; ")}${ids}`);
    }

    return { pieces, used, changed };
}
