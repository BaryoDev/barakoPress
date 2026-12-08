import { Lexer } from "marked";
import { loggable, readMarker } from "./block-id.js";

/*
 * A post body with entry blocks between its paragraphs.
 *
 * A line that is exactly `{{block:ID}}` (trimmed) asks for the entry's block with that id at that
 * point. This splits the body there. It runs on the markdown source, before `renderProse`, and
 * hands back text and ids only: the prose pieces still go through the sanitiser one by one, and the
 * blocks are drawn by the caller as React nodes, so no block markup is ever in a string that is
 * rendered as markdown, and no prose reaches the page without it.
 */

/*
 * How many marker lines one body may carry before the rest stay prose. An entry's list holds up to
 * MAX_LIST_ITEMS before a list field stops, and the whole tree is bounded by MAX_BLOCKS; a body
 * names blocks of its entry's list, so the list's own width is the useful bound. Counted per marker
 * line read, valid or not, so a body of a million markers costs a hundred and says so once.
 */
export const MAX_BODY_BLOCKS = 100;

/*
 * A fenced code block is whatever marked's own fence rule matches, because that is what the prose
 * renderer will turn into code: a line that starts a fence is read with this expression, and the
 * whole fence, closing line or the end of the body, is skipped. The expression is marked's, with
 * only its leading `^` taken off and the sticky flag put on so it is tried at one line start
 * without copying the rest of the body. Tilde and backtick fences, the length rule for the closing
 * fence, the up to three spaces of indent and a fence that never closes all come from it.
 */
const FENCE = (() => {
    const { source } = Lexer.rules.block.gfm.fences;
    if (!source.startsWith("^")) throw new Error("marked's fence rule changed shape; src/blocks/body.ts has to follow it");
    return new RegExp(source.slice(1), "y");
})();

/** A cheap test that a line can open a fence, so the expression runs only where it might match. */
function opensFence(text: string, start: number, end: number): boolean {
    let at = start;
    while (at < end && at - start < 4 && text.charCodeAt(at) === 32) at++;
    return at - start <= 3 && (text.startsWith("```", at) || text.startsWith("~~~", at));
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

/**
 * Splits `body` at its marker lines, one pass.
 *
 * A marker whose id is in `known` and not yet used becomes a `block` piece. A marker that names no
 * known block, one whose text is not a valid id, and a second marker for an id already placed are
 * each taken out of the body and said once in the log: a block is drawn once, so a repeat is
 * treated as unknown rather than drawn twice, which would repeat every element id the block draws.
 * Prose either side of a line taken out is joined back as it was.
 *
 * Marker lines past MAX_BODY_BLOCKS, and every line in a fenced code block, stay prose.
 */
export function splitBody(body: string, known: ReadonlySet<string>): BodySplit {
    // The prose renderer reads line breaks this way, so a CRLF body splits where an LF body does.
    const text = body.replace(/\r\n?/g, "\n");
    const pieces: BodySplitPiece[] = [];
    const used = new Set<string>();
    const said = new Set<string>();
    const say = (message: string) => {
        if (said.has(message)) return;
        said.add(message);
        console.warn(message);
    };

    let kept: string[] = [];
    let from = 0;
    let markers = 0;
    let changed = false;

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
            FENCE.lastIndex = at;
            if (FENCE.test(text)) {
                at = FENCE.lastIndex;
                continue;
            }
        }

        const marker = readMarker(text.slice(at, end));
        if (marker) {
            if (markers >= MAX_BODY_BLOCKS) {
                say(`blocks: a post body held more than ${MAX_BODY_BLOCKS} block markers, so the rest were left as text`);
                break;
            }
            markers++;
            changed = true;
            // The line is cut out, with the line break before it, and the prose either side is kept.
            if (at > from) kept.push(text.slice(from, at - 1));
            from = end + 1;

            if ("rejected" in marker) {
                say(`blocks: a post body has a block marker with ${marker.rejected}, which is not a block id, so it draws nothing`);
            } else if (used.has(marker.id)) {
                say(`blocks: a post body names block ${loggable(marker.id)} more than once, so only the first place draws it`);
            } else if (!known.has(marker.id)) {
                say(`blocks: a post body names block ${loggable(marker.id)}, which no block of its entry draws, so it draws nothing`);
            } else {
                used.add(marker.id);
                flush();
                pieces.push({ block: marker.id });
            }
        }
        at = end + 1;
    }

    if (from <= text.length) kept.push(text.slice(from));
    flush();
    return { pieces, used, changed };
}
