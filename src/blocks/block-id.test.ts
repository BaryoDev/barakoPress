import { describe, expect, it } from "vitest";
import { MAX_BLOCK_ID, MAX_MARKER_INDENT, isBlockId, loggable, readMarker } from "./block-id.js";

describe("isBlockId", () => {
    it("takes letters, digits, underscore and hyphen, starting with a letter or digit", () => {
        for (const ok of ["a", "A1", "intro-2", "hero_band", "0", "x".repeat(MAX_BLOCK_ID)]) expect(isBlockId(ok)).toBe(true);
    });

    it("refuses anything else", () => {
        const bad = ["", "_x", "-x", "a b", "a.b", "a/b", "a:b", "a}", "\"><script>", "\u00e9", "x".repeat(MAX_BLOCK_ID + 1), "a\n", "__proto__"];
        for (const value of bad) expect(isBlockId(value)).toBe(false);
    });

    it("refuses a value that is not a string", () => {
        for (const value of [7, null, undefined, {}, ["a"], true]) expect(isBlockId(value)).toBe(false);
    });
});

describe("readMarker", () => {
    it("reads a marker line, trimmed, as the id it names", () => {
        expect(readMarker("{{block:intro}}")).toEqual({ id: "intro" });
        expect(readMarker("   {{block:intro}}  \t ")).toEqual({ id: "intro" });
    });

    it("takes up to three spaces before the marker, and not four or a tab, which are indented code", () => {
        expect(readMarker(" ".repeat(MAX_MARKER_INDENT) + "{{block:a}}")).toEqual({ id: "a" });
        expect(readMarker(" ".repeat(MAX_MARKER_INDENT + 1) + "{{block:a}}")).toBeNull();
        expect(readMarker("\t{{block:a}}")).toBeNull();
        expect(readMarker(" \t{{block:a}}")).toBeNull();
        expect(readMarker("  \u00a0{{block:a}}")).toBeNull();
    });

    it("applies the same rule as isBlockId, so what one refuses the other does", () => {
        for (const inner of ["a", "a-b", "_a", "a b", "", "x".repeat(65)]) {
            expect("id" in (readMarker(`{{block:${inner}}}`) ?? {})).toBe(isBlockId(inner));
        }
    });

    it("reads a marker with a bad id as rejected, with text that is safe to log", () => {
        const read = readMarker('{{block:"><script>}}');
        expect(read).toEqual({ rejected: JSON.stringify('"><script>') });
    });

    it("leaves a line with anything else on it", () => {
        for (const line of ["see {{block:a}}", "{{block:a}} then", "{{block:a}} {{block:b}}", "{{block:a}}}}", "{{block:{{a}}}}", "{{ block:a }}", "{{block:a}", "text"]) {
            expect(readMarker(line)).toBeNull();
        }
    });
});

describe("loggable", () => {
    it("quotes the text, cuts it, and replaces control and bidi characters", () => {
        expect(loggable("a\nb")).toBe('"a?b"');
        expect(loggable("x\u202ey")).toBe('"x?y"');
        const long = loggable("z".repeat(5000));
        expect(long.length).toBeLessThan(60);
        expect(long.startsWith('"zzz')).toBe(true);
        expect(long.endsWith('..."')).toBe(true);
    });
});
