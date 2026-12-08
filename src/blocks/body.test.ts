import { Lexer, type Token } from "marked";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { MAX_BODY_BLOCKS, MAX_CARRIED_DEFINITIONS, markerLines, splitBody } from "./body.js";

/*
 * Splitting a post body at its `{{block:ID}}` lines. The text this returns is what `renderProse`
 * gets, so what matters here is which lines are taken out and which stay.
 */

const known = (...ids: string[]) => new Set(ids);

/** marked's tree for a body, the way `renderProse` reads it. */
const tree = (body: string): Token[] => Lexer.lex(body.replace(/\r\n?/g, "\n"), { gfm: true, breaks: false });

type Node = { type: string; text?: string; raw: string; tokens?: Token[]; items?: { tokens: Token[] }[] };

/** Whether any code token, at any depth, holds the text. */
function inCode(tokens: Token[], needle: string): boolean {
    return tokens.some((t) => {
        const node = t as unknown as Node;
        if (t.type === "code") return (node.text ?? "").includes(needle);
        return inCode(node.tokens ?? [], needle) || (node.items ?? []).some((item) => inCode(item.tokens, needle));
    });
}

/** The lines, trimmed, of the top-level paragraphs. */
function paragraphLines(tokens: Token[]): string[] {
    return tokens.filter((t) => t.type === "paragraph").flatMap((t) => (t as unknown as Node).raw.split("\n").map((l) => l.trim()));
}
let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
    warn.mockRestore();
});

describe("splitBody", () => {
    it("gives prose, block, prose, block, prose for a body with two markers", () => {
        const { pieces, used } = splitBody("One.\n\n{{block:a}}\n\nTwo.\n\n{{block:b}}\n\nThree.", known("a", "b"));
        expect(pieces).toEqual([{ prose: "One.\n" }, { block: "a" }, { prose: "\nTwo.\n" }, { block: "b" }, { prose: "\nThree." }]);
        expect([...used]).toEqual(["a", "b"]);
    });

    it("takes a marker on the first line and on the last line", () => {
        expect(splitBody("{{block:a}}\n\nText.", known("a")).pieces).toEqual([{ block: "a" }, { prose: "\nText." }]);
        expect(splitBody("Text.\n\n{{block:a}}", known("a")).pieces).toEqual([{ prose: "Text.\n" }, { block: "a" }]);
        expect(splitBody("{{block:a}}", known("a")).pieces).toEqual([{ block: "a" }]);
        expect(splitBody("Text.\n\n{{block:a}}\n", known("a")).pieces).toEqual([{ prose: "Text.\n" }, { block: "a" }]);
    });

    it("takes a marker with whitespace around it", () => {
        expect(splitBody("A.\n\n   {{block:a}}  \t\n\nB.", known("a")).pieces.map((p) => ("block" in p ? p.block : "prose"))).toEqual(["prose", "a", "prose"]);
    });

    it("splits a CRLF body where an LF body splits", () => {
        const lf = splitBody("A.\n\n{{block:a}}\n\nB.", known("a"));
        const crlf = splitBody("A.\r\n\r\n{{block:a}}\r\n\r\nB.", known("a"));
        expect(crlf).toEqual(lf);
        expect(splitBody("A.\r\r{{block:a}}\r\rB.", known("a"))).toEqual(lf);
    });

    it("leaves a line with text before or after the marker as prose", () => {
        for (const body of ["Look at {{block:a}} here.", "{{block:a}} then more", "{{block:a}} {{block:a}}", "see:\n\n> {{block:a}}\n\n- {{block:a}}"]) {
            const split = splitBody(body, known("a"));
            expect(split).toEqual({ pieces: [{ prose: body }], used: new Set(), changed: false });
        }
        expect(warn).not.toHaveBeenCalled();
    });

    describe("where the renderer puts a marker", () => {
        it("places the block after a list item that opens a fence, and leaves the code example alone", () => {
            const body = "- ```\n  {{block:alpha}}\n  ```\n\nAfter.\n\n{{block:beta}}";
            expect(inCode(tree(body), "{{block:alpha}}")).toBe(true);
            const { pieces, used } = splitBody(body, known("alpha", "beta"));
            expect([...used]).toEqual(["beta"]);
            expect(pieces.at(-1)).toEqual({ block: "beta" });
            expect(JSON.stringify(pieces)).toContain("{{block:alpha}}");
        });

        it.each([
            ["indented four spaces", "para\n\n    {{block:x}}\n\nafter"],
            ["indented by a tab", "para\n\n\t{{block:x}}\n\nafter"],
            ["in a fence in a list item", "- item\n\n    ```\n    {{block:x}}\n    ```"],
            ["in a fence in a numbered item", "1.  item\n\n    ```\n    {{block:x}}\n    ```"],
            ["in a list item", "- one\n- {{block:x}}\n- three"],
            ["on a list line right after an item", "- one\n{{block:x}}\n- three"],
            ["in a blockquote", "> quoted\n> {{block:x}}\n> more"],
            ["after a quote line without a blank line", "> quoted\n{{block:x}}"],
            ["alone in a table cell line", "| a | b |\n|---|---|\n| {{block:x}} | 2 |"],
            ["in an HTML block", "<div>\n{{block:x}}\n</div>\n\nafter"],
            ["in a backtick fence", "```\n{{block:x}}\n```"],
            ["in a tilde fence", "~~~\n{{block:x}}\n~~~"],
            ["in a fence that never closes", "text\n\n```\nsome code\n{{block:x}}"],
            ["in a heading underlined with equals", "{{block:x}}\n==="],
        ])("leaves a marker %s as text", (_name, body) => {
            const split = splitBody(body, known("x"));
            expect(split).toEqual({ pieces: [{ prose: body }], used: new Set(), changed: false });
            expect(warn).not.toHaveBeenCalled();
        });

        it("takes a marker right after a setext underline, where a paragraph starts", () => {
            const { pieces, used } = splitBody("Title\n=====\n{{block:x}}\nmore", known("x"));
            expect([...used]).toEqual(["x"]);
            expect(pieces[0]).toEqual({ prose: "Title\n=====" });
            expect(pieces[1]).toEqual({ block: "x" });
            expect(pieces[2]).toEqual({ prose: "more" });
        });

        it("splits a paragraph in two at a marker line inside it", () => {
            const { pieces } = splitBody("text\n{{block:x}}\nmore", known("x"));
            expect(pieces).toEqual([{ prose: "text" }, { block: "x" }, { prose: "more" }]);
        });

        it("takes a marker with three spaces, four, or a tab before it when it is inside a paragraph", () => {
            const { used } = splitBody("para\n   {{block:a}}\n    {{block:b}}\n\t{{block:c}}\nafter", known("a", "b", "c"));
            expect([...used]).toEqual(["a", "b", "c"]);
        });

        it("reads a CRLF body as an LF body", () => {
            const lf = splitBody("```\n{{block:in}}\n```\n\nA.\n\n{{block:out}}", known("in", "out"));
            const crlf = splitBody("```\r\n{{block:in}}\r\n```\r\n\r\nA.\r\n\r\n{{block:out}}", known("in", "out"));
            expect(crlf).toEqual(lf);
            expect([...lf.used]).toEqual(["out"]);
        });

        it("agrees with marked on generated bodies: what is taken is a paragraph line, never code", () => {
            let seed = 7;
            const next = (n: number) => {
                seed = (seed * 1103515245 + 12345) & 0x7fffffff;
                return seed % n;
            };
            const prefixes = ["", "", "", "  ", "    ", "\t", "- ", "> ", "1. ", "   "];
            const body = (n: number) => (n % 12 === 0 ? "```" : n % 12 === 1 ? "~~~" : n % 12 === 2 ? "Text." : n % 12 === 3 ? "===" : n % 12 === 4 ? "<div>" : n % 12 === 5 ? "| a | b |" : n % 12 === 6 ? "|---|---|" : n % 12 === 7 ? "[a]: http://x" : n % 12 === 8 ? "" : "Words here");
            let taken = 0;
            let notTaken = 0;
            for (let i = 0; i < 80; i++) {
                const ids: string[] = [];
                const lines = Array.from({ length: 3 + next(9) }, () => {
                    if (next(3) === 0) {
                        const id = `m${ids.length}`;
                        ids.push(id);
                        return prefixes[next(prefixes.length)] + `{{block:${id}}}`;
                    }
                    return prefixes[next(prefixes.length)] + body(next(12));
                });
                const text = lines.join(next(2) === 0 ? "\n" : "\n\n");
                const { used } = splitBody(text, new Set(ids));
                const tokens = tree(text);
                const standalone = new Set(paragraphLines(tokens));
                for (const id of ids) {
                    const line = `{{block:${id}}}`;
                    expect(used.has(id), `${id} in ${JSON.stringify(text)}`).toBe(standalone.has(line));
                    if (used.has(id)) {
                        taken++;
                        expect(inCode(tokens, line)).toBe(false);
                    } else notTaken++;
                }
            }
            expect(taken).toBeGreaterThan(20);
            expect(notTaken).toBeGreaterThan(20);
        });
    });

    it("returns a body with no marker as one piece, unchanged", () => {
        const body = "# Title\n\nText with `{{block:a}}` inline.\n";
        expect(splitBody(body, known("a"))).toEqual({ pieces: [{ prose: body }], used: new Set(), changed: false });
    });

    it("leaves out prose that is only whitespace", () => {
        expect(splitBody("{{block:a}}\n\n\n{{block:b}}", known("a", "b")).pieces).toEqual([{ block: "a" }, { block: "b" }]);
    });

    describe("an id the entry has no block for", () => {
        it("draws nothing, joins the prose either side, and says so once", () => {
            const { pieces, used, changed } = splitBody("A.\n{{block:nope}}\nB.", known("a"));
            expect(pieces).toEqual([{ prose: "A.\nB." }]);
            expect(used.size).toBe(0);
            expect(changed).toBe(true);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain('"nope"');
        });

        it("says so once for an id used in two places", () => {
            splitBody("A.\n\n{{block:nope}}\n\nB.\n\n{{block:nope}}\n\nC.", known());
            expect(warn).toHaveBeenCalledTimes(1);
        });

        it("says so in one line for a body, with the first ids", () => {
            splitBody("{{block:one}}\n\n{{block:two}}\n\n{{block:one}}", known());
            expect(warn).toHaveBeenCalledTimes(1);
            const line = String(warn.mock.calls[0][0]);
            expect(line).toBe('blocks: in a post body, 3 markers named no block (first: "one", "two")');
        });

        it("says so once for 120 different ids, naming three, and counts the first hundred", () => {
            splitBody(Array.from({ length: 120 }, (_, i) => `{{block:u${i}}}`).join("\n\n"), known());
            expect(warn).toHaveBeenCalledTimes(1);
            const line = String(warn.mock.calls[0][0]);
            expect(line).toContain(`${MAX_BODY_BLOCKS} markers named no block`);
            expect(line).toContain('"u0", "u1", "u2")');
            expect(line).not.toContain("u3");
        });

        it("says nothing for a body whose markers all place a block", () => {
            splitBody("{{block:a}}\n\n{{block:b}}", known("a", "b"));
            expect(warn).not.toHaveBeenCalled();
        });
    });

    describe("an id used twice", () => {
        it("draws the block at the first marker, takes the second out, and says so once", () => {
            const { pieces } = splitBody("A.\n\n{{block:a}}\n\nB.\n\n{{block:a}}\n\n{{block:a}}\n\nC.", known("a"));
            expect(pieces.filter((p) => "block" in p)).toHaveLength(1);
            expect(pieces[1]).toEqual({ block: "a" });
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain("2 markers named a block already placed");
        });
    });

    describe("an id that is not an id", () => {
        const hostile = ['"><script>alert(1)</script>', "a".repeat(5000), "__proto__", "has space", "", "x".repeat(65)];

        it.each(hostile)("takes %j out, draws nothing, and logs it quoted and cut", (id) => {
            const { pieces, used } = splitBody(`Before.\n\n{{block:${id}}}\n\nAfter.`, known("a", "constructor"));
            expect(used.size).toBe(0);
            expect(JSON.stringify(pieces)).not.toContain("block:");
            expect(JSON.stringify(pieces)).not.toContain(id === "" ? "{{block" : id.slice(0, 20));
            expect(warn).toHaveBeenCalledTimes(1);
            const said = String(warn.mock.calls[0][0]);
            expect(said.length).toBeLessThan(250);
            expect(said).toContain(JSON.stringify(id.slice(0, 40)).slice(0, 12));
        });

        it("does not find a name the object prototype has", () => {
            const { pieces, used } = splitBody("{{block:constructor}}\n\n{{block:toString}}\n\n{{block:hasOwnProperty}}", known("a"));
            expect(pieces).toEqual([]);
            expect(used.size).toBe(0);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain("3 markers named no block");
        });
    });

    describe("a fenced code block", () => {
        /*
         * The prose renderer decides what is code, so each body is checked against marked itself: the
         * marker named `in` has to sit in a code token there, and stay text here.
         */
        const bodies: Record<string, string> = {
            "backtick fence": "```\n{{block:in}}\n```\n\n{{block:out}}",
            "tilde fence": "~~~\n{{block:in}}\n~~~\n\n{{block:out}}",
            "fence with an info string": "```js\nlet a;\n{{block:in}}\n```\n\n{{block:out}}",
            "fence indented three spaces": "   ```\n{{block:in}}\n   ```\n\n{{block:out}}",
            "fence that never closes": "Text.\n\n```\n{{block:in}}\n\nmore",
            "longer fence, with a shorter one inside": "````\n```\n{{block:in}}\n```\n````\n\n{{block:out}}",
            "backtick fence a tilde line does not close": "```\n~~~\n{{block:in}}\n~~~\n```\n\n{{block:out}}",
            "fence closed by a longer fence": "```\n{{block:in}}\n`````\n\n{{block:out}}",
            "two fences": "```\n{{block:in}}\n```\n\ntext\n\n~~~\n{{block:in}}\n~~~\n\n{{block:out}}",
        };

        it.each(Object.entries(bodies))("keeps a marker in a %s as text", (_name, body) => {
            expect(inCode(tree(body), "{{block:in}}")).toBe(true);
            const { pieces, used } = splitBody(body, known("in", "out"));
            expect(used.has("in")).toBe(false);
            expect(pieces.some((p) => "block" in p && p.block === "in")).toBe(false);
            expect(pieces.filter((p) => "prose" in p).map((p) => (p as { prose: string }).prose).join("\n")).toContain("{{block:in}}");
        });

        it.each(Object.entries(bodies))("takes the marker after a %s", (_name, body) => {
            const { used } = splitBody(body, known("in", "out"));
            expect(used.has("out")).toBe(body.includes("{{block:out}}"));
        });
    });

    describe("the cap", () => {
        it("takes the first MAX_BODY_BLOCKS markers, leaves the rest as text, and says so once", () => {
            const ids = Array.from({ length: MAX_BODY_BLOCKS + 50 }, (_, i) => `b${i}`);
            const body = ids.map((id) => `{{block:${id}}}`).join("\n\n");
            const { pieces, used } = splitBody(body, new Set(ids));
            expect(used.size).toBe(MAX_BODY_BLOCKS);
            expect(pieces.filter((p) => "block" in p)).toHaveLength(MAX_BODY_BLOCKS);
            const rest = pieces.filter((p) => "prose" in p).map((p) => (p as { prose: string }).prose).join("");
            expect(rest).toContain(`{{block:b${MAX_BODY_BLOCKS}}}`);
            expect(rest).toContain(`{{block:b${MAX_BODY_BLOCKS + 49}}}`);
            expect(rest).not.toContain("{{block:b0}}");
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toBe(`blocks: in a post body, the markers after the ${MAX_BODY_BLOCKS}th stayed text`);
        });

        it("counts markers that name no block, so a body of them costs as much as a hundred, in one line", () => {
            const body = Array.from({ length: 1000 }, (_, i) => `{{block:u${i}}}`).join("\n");
            splitBody(body, known());
            expect(warn).toHaveBeenCalledTimes(1);
            const line = String(warn.mock.calls[0][0]);
            expect(line).toContain(`${MAX_BODY_BLOCKS} markers named no block`);
            expect(line).toContain(`the markers after the ${MAX_BODY_BLOCKS}th stayed text`);
        });
    });

    describe("link reference definitions", () => {
        it("go in front of every piece when a marker was taken, wherever they are written", () => {
            const { pieces } = splitBody('See [a] here.\n\n{{block:x}}\n\n[a]: https://example.com/x "T"\n\nAnd [a].', known("x"));
            const prose = pieces.filter((p) => "prose" in p).map((p) => (p as { prose: string }).prose);
            expect(prose).toHaveLength(2);
            for (const text of prose) expect(text.startsWith('[a]: https://example.com/x "T"\n\n')).toBe(true);
            expect(prose[0]).toContain("See [a] here.");
        });

        it("leave a piece that already holds one with its own, since the first definition of a name wins", () => {
            const { pieces } = splitBody("[a]: http://one\n\n{{block:x}}\n\n[a]: http://two\n\nText [a].", known("x"));
            const last = pieces[pieces.length - 1] as { prose: string };
            expect(last.prose.startsWith("[a]: http://one\n\n")).toBe(true);
        });

        it("are read from nested structure too", () => {
            const { pieces } = splitBody("> [q]: http://q\n\ntext [q]\n\n{{block:x}}\n\n- [l]: http://l", known("x"));
            const first = pieces[0] as { prose: string };
            expect(first.prose.startsWith("[q]: http://q\n[l]: http://l\n\n")).toBe(true);
        });

        it("are not read from a fenced code block or the middle of a paragraph", () => {
            const body = "```\n[a]: http://fenced\n```\n\ntext\n[b]: http://inside\n\n{{block:x}}\n\nSee [a] and [b].";
            const last = splitBody(body, known("x")).pieces.at(-1) as { prose: string };
            expect(last.prose).toBe("\nSee [a] and [b].");
        });

        it("are left alone in a body with no marker, or none taken", () => {
            const body = "See [a].\n\n[a]: http://x";
            expect(splitBody(body, known("x"))).toEqual({ pieces: [{ prose: body }], used: new Set(), changed: false });
            const fenced = "```\n{{block:x}}\n```\n\n[a]: http://x";
            expect(splitBody(fenced, known("x")).pieces).toEqual([{ prose: fenced }]);
        });

        it("are carried up to a limit, and the line says how many were not", () => {
            const defs = Array.from({ length: MAX_CARRIED_DEFINITIONS + 5 }, (_, i) => `[d${i}]: http://x/${i}`).join("\n\n");
            const { pieces } = splitBody(`{{block:x}}\n\ntext\n\n${defs}`, known("x"));
            const text = (pieces.at(-1) as { prose: string }).prose;
            expect(text.split("\n\n")[0].split("\n")).toHaveLength(MAX_CARRIED_DEFINITIONS);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain("5 link definitions past the limit");
        });
    });

    describe("an id that more than one block has", () => {
        it("is said in the one line when a marker names it, and not otherwise", () => {
            splitBody("{{block:a}}\n\n{{block:b}}", known("a", "b"), { shared: new Set(["a"]) });
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toBe('blocks: in a post body, 1 marker named an id that more than one block has, so the first block was placed (first: "a")');
            warn.mockClear();
            splitBody("{{block:b}}", known("a", "b"), { shared: new Set(["a"]) });
            expect(warn).not.toHaveBeenCalled();
        });
    });

    describe("when the lexer's tokens do not add up to the body", () => {
        const text = "One.\n\n{{block:a}}\n\nTwo.\n";

        it("reads marker lines of paragraphs, with where they are", () => {
            const lines = markerLines(text, tree(text));
            expect(lines).toEqual([{ at: 6, end: 17, marker: { id: "a" } }]);
        });

        it("gives up on tokens that stop short of the end", () => {
            expect(markerLines(text, [{ type: "paragraph", raw: "One." }])).toBeNull();
        });

        it("gives up on a token that is not where the walk is", () => {
            expect(markerLines(text, [{ type: "paragraph", raw: "One." }, { type: "paragraph", raw: "{{block:a}}" }, { type: "space", raw: "\n\nTwo.\n" }])).toBeNull();
        });

        it("gives up on tokens that run past the end", () => {
            expect(markerLines("One.", [{ type: "paragraph", raw: "One.\n\nTwo." }])).toBeNull();
        });

        it("allows the last token to differ from the body by trailing whitespace only", () => {
            expect(markerLines("{{block:a}}\n\n- x  ", [{ type: "paragraph", raw: "{{block:a}}" }, { type: "space", raw: "\n\n" }, { type: "list", raw: "- x\n" }])).toEqual([
                { at: 0, end: 11, marker: { id: "a" } },
            ]);
            expect(markerLines("{{block:a}}\n\n- x  ", [{ type: "paragraph", raw: "{{block:a}}" }, { type: "space", raw: "\n\n" }, { type: "list", raw: "- y" }])).toBeNull();
        });

        it("takes no marker in that body and says so once", () => {
            const split = splitBody(text, known("a"), { lex: () => [{ type: "paragraph", raw: "One." } as Token] });
            expect(split).toEqual({ pieces: [{ prose: text }], used: new Set(), changed: false });
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0][0])).toContain("no block markers were read");
        });

        it("does the same when the lexer throws", () => {
            const split = splitBody(text, known("a"), {
                lex: () => {
                    throw new Error("boom");
                },
            });
            expect(split.changed).toBe(false);
            expect(warn).toHaveBeenCalledTimes(1);
        });

        it("does not lex a body with no marker", () => {
            const lex = vi.fn(() => []);
            splitBody("No marker here.\n\n```\ncode\n```", known(), { lex });
            expect(lex).not.toHaveBeenCalled();
        });

        it("reads a final list whose raw lost its trailing whitespace, in marked itself", () => {
            const body = "{{block:a}}\n\n* ";
            expect([...splitBody(body, known("a")).used]).toEqual(["a"]);
            expect(warn).not.toHaveBeenCalled();
        });
    });

    describe("a large body", () => {
        it("is lexed once and walked once, with fence-like lines and a long paragraph in it", () => {
            const lines = Array.from({ length: 50_000 }, (_, i) => (i % 3 === 0 ? "```x`" : i % 3 === 1 ? "~~~" : "text")).join("\n");
            const lex = vi.fn((text: string) => Lexer.lex(text, { gfm: true, breaks: false }));
            splitBody(`${lines}\n\n{{block:a}}`, known("a"), { lex });
            expect(lex).toHaveBeenCalledTimes(1);
            const start = Date.now();
            splitBody(`${"Some words in a paragraph.\n\n".repeat(20_000)}{{block:a}}\n\n${"More words.\n\n".repeat(20_000)}`, known("a"));
            expect(Date.now() - start).toBeLessThan(3000);
        });
    });
});
