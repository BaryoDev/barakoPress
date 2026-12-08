import { Lexer } from "marked";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { MAX_BODY_BLOCKS, splitBody } from "./body.js";

/*
 * Splitting a post body at its `{{block:ID}}` lines. The text this returns is what `renderProse`
 * gets, so what matters here is which lines are taken out and which stay.
 */

const known = (...ids: string[]) => new Set(ids);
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
        expect(splitBody("A.\n\n \t{{block:a}}  \t\n\nB.", known("a")).pieces.map((p) => ("block" in p ? p.block : "prose"))).toEqual(["prose", "a", "prose"]);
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

        it("says so once for each id", () => {
            splitBody("{{block:one}}\n\n{{block:two}}\n\n{{block:one}}", known());
            expect(warn).toHaveBeenCalledTimes(2);
        });
    });

    describe("an id used twice", () => {
        it("draws the block at the first marker, takes the second out, and says so once", () => {
            const { pieces } = splitBody("A.\n\n{{block:a}}\n\nB.\n\n{{block:a}}\n\n{{block:a}}\n\nC.", known("a"));
            expect(pieces.filter((p) => "block" in p)).toHaveLength(1);
            expect(pieces[1]).toEqual({ block: "a" });
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toContain("more than once");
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
            expect(warn).toHaveBeenCalledTimes(3);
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

        const inCode = (body: string) =>
            Lexer.lex(body).some((t) => t.type === "code" && (t as { text: string }).text.includes("{{block:in}}"));

        it.each(Object.entries(bodies))("keeps a marker in a %s as text", (_name, body) => {
            expect(inCode(body)).toBe(true);
            const { pieces, used } = splitBody(body, known("in", "out"));
            expect(used.has("in")).toBe(false);
            expect(pieces.some((p) => "block" in p && p.block === "in")).toBe(false);
            expect(pieces.filter((p) => "prose" in p).map((p) => (p as { prose: string }).prose).join("\n")).toContain("{{block:in}}");
        });

        it.each(Object.entries(bodies))("takes the marker after a %s", (_name, body) => {
            const { used } = splitBody(body, known("in", "out"));
            expect(used.has("out")).toBe(body.includes("{{block:out}}"));
        });

        it("does not read an indented line as the start of a fence", () => {
            const body = "    ```\n{{block:out}}\n";
            expect(Lexer.lex(body).some((t) => t.type === "code" && (t as { text: string }).text.includes("{{block:out}}"))).toBe(false);
            expect(splitBody(body, known("out")).used.has("out")).toBe(true);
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
            expect(warn.mock.calls[0][0]).toContain(String(MAX_BODY_BLOCKS));
        });

        it("counts markers that name no block, so a body of them costs as much as a hundred", () => {
            const body = Array.from({ length: 1000 }, (_, i) => `{{block:u${i}}}`).join("\n");
            splitBody(body, known());
            expect(warn).toHaveBeenCalledTimes(MAX_BODY_BLOCKS + 1);
        });
    });

    describe("a large body", () => {
        it("is read in one pass, fence-like lines and unclosed fences included", () => {
            const lines = Array.from({ length: 100_000 }, (_, i) => (i % 3 === 0 ? "```x`" : i % 3 === 1 ? "~~~" : "text")).join("\n");
            const start = Date.now();
            splitBody(lines, known());
            splitBody(`${"text\n".repeat(200_000)}{{block:a}}`, known("a"));
            splitBody(`{{block:${"a".repeat(1_000_000)}}}`, known());
            expect(Date.now() - start).toBeLessThan(2000);
        });
    });
});
