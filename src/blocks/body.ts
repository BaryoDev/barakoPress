import { Lexer, type Token } from "marked";
import { loggable, readMarker } from "./block-id.js";

/*
 * A post body with entry blocks between its paragraphs.
 *
 * A line that is exactly `{{block:ID}}` (up to three spaces before it, anything after it trimmed)
 * asks for the entry's block with that id at that point. This splits the body there. It runs on the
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
 * A fenced code block is whatever marked's own fence rule matches, because that is what the prose
 * renderer will turn into code: a line that starts a fence is read with this expression, and the
 * whole fence, closing line or the end of the body, is skipped. The expression is marked's, with
 * only its leading `^` taken off and the sticky flag put on so it is tried at one line start
 * without copying the rest of the body. Tilde and backtick fences, the length rule for the closing
 * fence, the up to three spaces of indent and a fence that never closes all come from it.
 *
 * It is built on the first body that holds a marker and not when this module loads: this file is
 * reached from the package entry, and a dependency that changed the shape of its rule must not be
 * able to stop a route from importing. Then the CommonMark rule below is used, and said once.
 */
const COMMONMARK_FENCE = String.raw` {0,3}(` + "`{3,}" + String.raw`(?=[^` + "`" + String.raw`\n]*(?:\n|$))|~{3,})([^\n]*)(?:\n|$)(?:|([\s\S]*?)(?:\n|$))(?: {0,3}(?:(?=` + "`" + String.raw`)\1` + "`" + String.raw`*|(?=~)\1~*)[ \t]*(?=\n|$)|$)`;

/** Whether an expression reads a closed fence, a tilde fence and one that never closes the way a fence is read. */
function readsFences(rule: RegExp): boolean {
    const at = (text: string) => {
        rule.lastIndex = 0;
        return rule.test(text) ? rule.lastIndex : -1;
    };
    return at("```\na\n```") === 9 && at("~~~\na\n~~~\nb") === 9 && at("```\na\nb") === 7 && at("```a`\nb") === -1;
}

/** The sticky fence expression for a marked rule's source, or the built-in one, said once, when the source is not one this can use. */
export function buildFence(source: unknown): RegExp {
    if (typeof source === "string" && source.startsWith("^")) {
        try {
            const rule = new RegExp(source.slice(1), "y");
            if (readsFences(rule)) return rule;
        } catch {
            // Falls through to the built-in rule.
        }
    }
    console.warn("blocks: the markdown renderer's fence rule is not in a shape this version reads, so a built-in rule finds fenced code in post bodies");
    return new RegExp(COMMONMARK_FENCE, "y");
}

let fence: RegExp | undefined;

function fenceRule(): RegExp {
    if (!fence) {
        let source: unknown;
        try {
            source = Lexer.rules.block.gfm.fences.source;
        } catch {
            source = undefined;
        }
        fence = buildFence(source);
    }
    return fence;
}

/** A cheap test that a line can open a fence, so the expression runs only where it might match. */
function opensFence(text: string, start: number, end: number): boolean {
    let at = start;
    while (at < end && at - start < 4 && text.charCodeAt(at) === 32) at++;
    return at - start <= 3 && (text.startsWith("```", at) || text.startsWith("~~~", at));
}

/*
 * The body's link reference definitions, as written, first one for a name winning, the way marked
 * reads them. A definition in a fenced code block or in the middle of a paragraph is not one, and
 * is not here, because this reads marked's own tokens of the whole body.
 */
function definitionsOf(text: string): { lines: string[]; dropped: number } {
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
    walk(Lexer.lex(text));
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
}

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
 * Marker lines past MAX_BODY_BLOCKS, and every line in a fenced code block, stay prose. When a
 * marker was taken, each prose piece also starts with the body's link reference definitions, so a
 * link in one piece can be defined in another.
 */
export function splitBody(body: string, known: ReadonlySet<string>, options: SplitOptions = {}): BodySplit {
    // The prose renderer reads line breaks this way, so a CRLF body splits where an LF body does.
    const text = body.replace(/\r\n?/g, "\n");
    const used = new Set<string>();
    if (!text.includes("{{block:")) return { pieces: text.trim() === "" ? [] : [{ prose: text }], used, changed: false };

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

    let at = 0;
    while (at <= text.length) {
        const newline = text.indexOf("\n", at);
        const end = newline === -1 ? text.length : newline;

        if (opensFence(text, at, end)) {
            const rule = fenceRule();
            rule.lastIndex = at;
            if (rule.test(text)) {
                at = rule.lastIndex;
                continue;
            }
        }

        const marker = readMarker(text.slice(at, end));
        if (marker) {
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
        at = end + 1;
    }

    if (from <= text.length) kept.push(text.slice(from));
    flush();

    let dropped = 0;
    if (changed) {
        const defined = definitionsOf(text);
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
