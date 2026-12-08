import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { defineConfig } from "../config.js";
import { toPage } from "../cms.js";
import { bindBlocks } from "./bind.js";
import { BlockList } from "./render.js";
import { compilePreset } from "./presets.js";
import { createBlockRegistry } from "./registry.js";
import {
    MAX_BLOCKS,
    MAX_DEPTH,
    blockSchema,
    defineBlock,
    resolveBlocks,
    type BlockRegistry,
} from "./schema.js";

const config = defineConfig({ site: { name: "Test", url: "https://test.example" } });
const registry = createBlockRegistry(config);

function render(raw: unknown, reg: BlockRegistry = registry, perViewer = false): string {
    const blocks = resolveBlocks(raw, reg, { perViewer });
    return renderToStaticMarkup(<BlockList blocks={blocks} theme={config.theme} />);
}

function types(raw: unknown, reg: BlockRegistry = registry, perViewer = false): string[] {
    return resolveBlocks(raw, reg, { perViewer }).map((b) => b.definition.type);
}

const text = (markdown: string) => ({ type: "richText", props: { markdown } });

describe("resolveBlocks", () => {
    it("keeps the stored order", () => {
        expect(
            types([
                text("one"),
                { type: "callToAction", props: { heading: "h", label: "l", href: "/x" } },
                text("two"),
            ]),
        ).toEqual(["richText", "callToAction", "richText"]);
    });

    it("renders nothing for a value that is not a list", () => {
        expect(types({ type: "richText", props: { markdown: "x" } })).toEqual([]);
        expect(types("[]")).toEqual([]);
    });

    it("drops a block whose type this site does not register, and keeps the rest", () => {
        expect(types([{ type: "carousel", props: {} }, text("kept")])).toEqual(["richText"]);
    });

    it("drops a block missing a required prop", () => {
        expect(
            types([
                { type: "callToAction", props: { heading: "h", label: "l" } },
                { type: "callToAction", props: { heading: "h", label: "l", href: "/ok" } },
            ]),
        ).toEqual(["callToAction"]);
    });

    it("drops a block whose link would execute, rather than rendering it without the link", () => {
        const html = render([
            { type: "callToAction", props: { heading: "Bad", label: "l", href: "javascript:alert(1)" } },
            { type: "callToAction", props: { heading: "Good", label: "l", href: "https://ok.example" } },
        ]);

        expect(html).toContain("Good");
        expect(html).not.toContain("Bad");
        expect(html).not.toContain("javascript:");
    });

    it("fails a block on a wrong value in an optional field", () => {
        expect(
            types([
                { type: "collection", props: { collection: "post", limit: 500 } },
                { type: "collection", props: { collection: "post", limit: 3 } },
                { type: "collection", props: { collection: "nope" } },
            ]),
        ).toEqual(["collection"]);
    });

    it("hands a component only the props its fields declare", () => {
        const [block] = resolveBlocks(
            [{ type: "image", props: { src: "https://img.example/a.png", alt: "a", onload: "x()" } }],
            registry,
            { perViewer: false },
        );

        expect(block.props).toEqual({ src: "https://img.example/a.png", alt: "a" });
    });

    it("leaves a per-viewer block out unless the caller renders per viewer", () => {
        const reg = createBlockRegistry(config, [
            defineBlock({ type: "mine", label: "Mine", fields: [], perViewer: true, component: () => "private" }),
        ]);
        const raw = [text("shared"), { type: "mine", props: {} }];

        expect(types(raw, reg, false)).toEqual(["richText"]);
        expect(types(raw, reg, true)).toEqual(["richText", "mine"]);
    });

    it("stops nesting at the depth limit", () => {
        let raw: unknown = [text("deepest")];
        for (let i = 0; i < MAX_DEPTH + 2; i++) raw = [{ type: "columns", props: { columns: [raw] } }];

        let depth = 0;
        let level = resolveBlocks(raw, registry, { perViewer: false });
        while (level.length > 0) {
            expect(level[0].definition.type).toBe("columns");
            depth++;
            level = level[0].slots.columns[0];
        }
        expect(depth).toBe(MAX_DEPTH);
    });

    it("says so once per page when blocks sit past the depth limit (#210)", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        let raw: unknown = [text("deepest"), text("also deepest")];
        for (let i = 0; i < MAX_DEPTH; i++) raw = [{ type: "columns", props: { columns: [raw] } }];

        resolveBlocks(raw, registry, { perViewer: false });

        const said = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(String(MAX_DEPTH)));
        warn.mockRestore();
        expect(said).toHaveLength(1);
        expect(said[0]).toContain("2 blocks");
    });

    it("says so again for a second page that drops the same depth (#210)", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        let raw: unknown = [text("deepest"), text("also deepest")];
        for (let i = 0; i < MAX_DEPTH; i++) raw = [{ type: "columns", props: { columns: [raw] } }];

        resolveBlocks(raw, registry, { perViewer: false });
        resolveBlocks(raw, registry, { perViewer: false });

        const said = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(String(MAX_DEPTH)));
        warn.mockRestore();
        expect(said).toHaveLength(2);
    });

    it("does not warn about depth when the deepest list is empty (#210)", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        let raw: unknown = [];
        for (let i = 0; i < MAX_DEPTH; i++) raw = [{ type: "columns", props: { columns: [raw] } }];

        resolveBlocks(raw, registry, { perViewer: false });

        const said = warn.mock.calls.length;
        warn.mockRestore();
        expect(said).toBe(0);
    });

    it("reads at most MAX_BLOCKS from one list", () => {
        const raw = Array.from({ length: MAX_BLOCKS + 5 }, (_, i) => text(`b${i}`));
        expect(types(raw)).toHaveLength(MAX_BLOCKS);
    });

    /*
     * #90: a page over its budget used to render as though it ended there, with nothing anywhere
     * saying so, which is how baryo.dev's eighth band went missing with a 200 and no error. The
     * fix is the sitemap's and the font allow list's own shape, a warning said once rather than a
     * partial marker threaded through every caller, so this asserts on the warning rather than on
     * some new field every reader of `resolveBlocks` would otherwise have to know to check.
     */
    describe("a page over the block budget", () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        it("still renders every block that fits, rather than refusing the page", () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const raw = Array.from({ length: MAX_BLOCKS + 5 }, (_, i) => text(`b${i}`));

            expect(types(raw)).toHaveLength(MAX_BLOCKS);
            expect(warn).toHaveBeenCalled();
        });

        it("says so once, rather than leaving the page looking like it simply ended", () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const raw = Array.from({ length: MAX_BLOCKS + 5 }, (_, i) => text(`b${i}`));

            resolveBlocks(raw, registry, { perViewer: false });

            const messages = warn.mock.calls.map((call) => String(call[0]));
            expect(messages).toHaveLength(1);
            expect(messages[0]).toContain(`${MAX_BLOCKS}`);
        });

        it("says nothing when a page is at or under the budget", () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const raw = Array.from({ length: MAX_BLOCKS }, (_, i) => text(`b${i}`));

            expect(types(raw)).toHaveLength(MAX_BLOCKS);
            expect(warn).not.toHaveBeenCalled();
        });

        /*
         * A `columns` block spends the budget down to exactly zero filling its first column, then
         * asks for a second list that holds nothing. Resolving an empty list reads nothing and costs
         * nothing, so it was never truncated, whatever the budget happened to be when it was asked
         * for: warning about it would tell a page author a block was cut that never held one.
         */
        it("says nothing when what runs out of budget next was already empty", () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const firstColumn = Array.from({ length: MAX_BLOCKS - 1 }, (_, i) => text(`c${i}`));
            const raw = [{ type: "columns", props: { columns: [firstColumn, []] } }];

            const resolved = resolveBlocks(raw, registry, { perViewer: false });

            expect(resolved).toHaveLength(1);
            expect(resolved[0].slots.columns[0]).toHaveLength(MAX_BLOCKS - 1);
            expect(resolved[0].slots.columns[1]).toEqual([]);
            expect(warn).not.toHaveBeenCalled();
        });

        /*
         * A warning is kept per page resolution, so a second page over budget is told about whatever
         * its stored count: the silence #90 is about must not move to the second offending page.
         */
        it("still warns about a second, differently sized page over budget in the same process", () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const first = Array.from({ length: MAX_BLOCKS + 5 }, (_, i) => text(`a${i}`));
            const second = Array.from({ length: MAX_BLOCKS + 12 }, (_, i) => text(`b${i}`));

            resolveBlocks(first, registry, { perViewer: false });
            resolveBlocks(second, registry, { perViewer: false });

            expect(warn).toHaveBeenCalledTimes(2);
        });
    });

    it("spends one budget across nested lists, not one per list", () => {
        // Two levels of four full columns. Per list this was 100 * 4 * 100 blocks.
        const leaf = Array.from({ length: MAX_BLOCKS }, (_, i) => text(`leaf${i}`));
        const inner = { type: "columns", props: { columns: [leaf, leaf, leaf, leaf] } };
        const raw = Array.from({ length: MAX_BLOCKS }, () => ({
            type: "columns",
            props: { columns: [[inner], [inner], [inner], [inner]] },
        }));

        const count = (blocks: ReturnType<typeof resolveBlocks>): number =>
            blocks.reduce(
                (n, b) => n + 1 + Object.values(b.slots).flat().reduce((m, list) => m + count(list), 0),
                0,
            );
        const resolved = resolveBlocks(raw, registry, { perViewer: false });

        expect(resolved.length).toBeGreaterThan(0);
        expect(count(resolved)).toBeLessThanOrEqual(MAX_BLOCKS);
    });
});

describe("BlockList", () => {
    it("escapes raw HTML in rich text", () => {
        const html = render([text("hi <script>alert(1)</script>")]);

        expect(html).toContain("hi");
        expect(html).not.toContain("<script>");
    });

    it("renders nested blocks inside their column, in order", () => {
        const html = render([
            {
                type: "columns",
                props: { columns: [[text("left one"), text("left two")], [text("right")]] },
            },
        ]);

        expect(html).toContain('data-block="columns"');
        const left1 = html.indexOf("left one");
        const left2 = html.indexOf("left two");
        const right = html.indexOf("right");
        expect(left1).toBeGreaterThan(-1);
        expect(left1).toBeLessThan(left2);
        expect(left2).toBeLessThan(right);
    });

    it("renders a consumer block that replaces a built-in", () => {
        const reg = createBlockRegistry(config, [
            defineBlock<{ markdown: string }>({
                type: "richText",
                label: "Plain",
                fields: [{ name: "markdown", kind: "markdown", required: true }],
                component: ({ props }) => <p className="plain">{props.markdown}</p>,
            }),
        ]);

        expect(render([text("swapped")], reg)).toContain('<p class="plain">swapped</p>');
    });
});

describe("createBlockRegistry", () => {
    it("ships the primitives, the data blocks and the named blocks stored pages already use", () => {
        const layers: Record<string, string[]> = {};
        for (const block of registry.values()) (layers[block.layer ?? "block"] ??= []).push(block.type);

        expect(layers.primitive).toEqual([
            "section",
            "stack",
            "row",
            "grid",
            "flow",
            "panel",
            "stickyBar",
            "spacer",
            "divider",
            "text",
            "richText",
            "image",
            "video",
            "embed",
            "icon",
            "button",
            "link",
            "list",
            "disclosure",
            "tabGroup",
            "tabPanel",
            "comparisonTable",
            "progressBar",
            "reveal",
            "rotatingText",
            "typingTerminal",
            "codeSample",
            "dialog",
        ]);
        expect(layers.data).toEqual(["source", "repeat", "showIf", "slot", "pager", "filterBar", "filterInput", "dataTable"]);
        expect(layers.block).toEqual([
            "columns",
            "callToAction",
            "collection",
            "docsSidebar",
            "docsSwitcher",
            "search",
            "siteNavigation",
            "siteLogo",
            "viewerSignIn",
            "recordPanel",
            "transitionButton",
            "howBuilt",
            "versionBadge",
            "milestones",
            "issueList",
        ]);
    });

    it("refuses one type registered twice by the site", () => {
        const block = defineBlock({ type: "x", label: "X", fields: [], component: () => null });
        expect(() => createBlockRegistry(config, [block, block])).toThrow(/registered twice/);
    });

    it("refuses a select with no options", () => {
        const block = defineBlock({
            type: "x",
            label: "X",
            fields: [{ name: "pick", kind: "select" }],
            component: () => null,
        });
        expect(() => createBlockRegistry(config, [block])).toThrow(/no options/);
    });
});

describe("blockSchema", () => {
    it("is plain data an editor can fetch", () => {
        const schema = blockSchema(registry);

        expect(schema.blocks).toHaveLength(registry.size);
        expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
        const cta = schema.blocks.find((b) => b.type === "callToAction");
        expect(cta?.fields.map((f) => f.name)).toEqual(["heading", "text", "label", "href"]);
    });

    it("hands out copies, so changing the result cannot change what the registry accepts", () => {
        const schema = blockSchema(registry);
        const options = schema.blocks
            .find((b) => b.type === "collection")
            ?.fields.find((f) => f.name === "collection")?.options;

        expect(options).toContain("post");
        options?.splice(0, options.length, "hijacked");

        expect(types([{ type: "collection", props: { collection: "post" } }])).toEqual(["collection"]);
        expect(types([{ type: "collection", props: { collection: "hijacked" } }])).toEqual([]);
    });

    it("offers only the collections this site can link to", () => {
        const noTaxonomy = defineConfig({
            site: { name: "T", url: "https://t.example" },
            types: { post: "article", author: undefined, category: undefined },
        });
        const field = blockSchema(createBlockRegistry(noTaxonomy))
            .blocks.find((b) => b.type === "collection")
            ?.fields.find((f) => f.name === "collection");

        expect(field?.options).toEqual(["post"]);
        expect(
            blockSchema(registry)
                .blocks.find((b) => b.type === "collection")
                ?.fields.find((f) => f.name === "collection")?.options,
        ).toEqual(["post", "author", "category"]);
    });
});

describe("toPage", () => {
    it("reads the site's own field names, not the blueprint's", () => {
        const landing = defineConfig({
            site: { name: "T", url: "https://t.example" },
            types: { page: "landing" },
            pageFields: { title: "Heading", slug: "Path", blocks: "Sections", body: undefined },
        });
        const page = toPage(landing, {
            id: "1",
            data: { Heading: "Hello", Path: "hello", Sections: [text("x")], Title: "wrong", Blocks: [] },
        });

        expect(page.title).toBe("Hello");
        expect(page.slug).toBe("hello");
        expect(page.blocks).toEqual([text("x")]);
        expect(page.body).toBe("");
    });

    /*
     * barakoPress #102: a stored page with no HideTitle field at all, not merely one saved false,
     * has to keep drawing its title exactly as it did before the field existed.
     */
    it("draws the title when a page's data has no HideTitle field at all", () => {
        const config = defineConfig({ site: { name: "T", url: "https://t.example" } });
        const page = toPage(config, { id: "1", data: { Title: "About", Slug: "about" } });

        expect(page.hideTitle).toBe(false);
    });

    it("hides the title only when HideTitle is saved true", () => {
        const config = defineConfig({ site: { name: "T", url: "https://t.example" } });
        const shown = toPage(config, { id: "1", data: { Title: "About", Slug: "about", HideTitle: false } });
        const hidden = toPage(config, { id: "1", data: { Title: "About", Slug: "about", HideTitle: true } });

        expect(shown.hideTitle).toBe(false);
        expect(hidden.hideTitle).toBe(true);
    });
});

/*
 * Compile-time checks. `npx tsc --noEmit` reads this file, so an expect-error that stops being an
 * error fails the typecheck. None of these run.
 */
export const typeChecks = [
    defineBlock<{ title: string }>({
        type: "t",
        label: "T",
        // @ts-expect-error a field name the props do not have
        fields: [{ name: "heading", kind: "text", required: true }],
        component: ({ props }) => props.title,
    }),
    defineBlock<{ count: number }>({
        type: "t",
        label: "T",
        // @ts-expect-error a text kind on a number prop
        fields: [{ name: "count", kind: "text", required: true }],
        component: ({ props }) => props.count,
    }),
    defineBlock<{ title: string }>({
        type: "t",
        label: "T",
        // @ts-expect-error a prop the component treats as present, on a field that may be absent
        fields: [{ name: "title", kind: "text" }],
        component: ({ props }) => props.title,
    }),
    defineBlock<{ title?: string }, "body">({
        type: "t",
        label: "T",
        fields: [
            { name: "title", kind: "text" },
            { name: "body", kind: "slots" },
        ],
        component: ({ props, slots }) => [props.title, slots.body],
    }),
];

describe("a block's id", () => {
    const named = (id: unknown, markdown = "x") => ({ id, ...text(markdown) });
    const ids = (raw: unknown) => resolveBlocks(raw, registry, { perViewer: false }).map((b) => b.id);

    it("is kept on a block of the list when it is a valid block id", () => {
        expect(ids([named("intro"), text("none"), named("end-2")])).toEqual(["intro", undefined, "end-2"]);
    });

    it("is dropped, and the block still drawn, when it is not a string or not a valid id", () => {
        const raw = [named(7), named(null), named({}), named(["a"]), named(""), named("two words"), named("__proto__"), named("a".repeat(65)), named("\"><script>")];
        const resolved = resolveBlocks(raw, registry, { perViewer: false });
        expect(resolved).toHaveLength(raw.length);
        for (const block of resolved) expect(Object.hasOwn(block, "id")).toBe(false);
    });

    it("is left off a block with none, so a block without an id resolves as it did", () => {
        const [block] = resolveBlocks([text("x")], registry, { perViewer: false });
        expect(Object.hasOwn(block, "id")).toBe(false);
    });

    it("goes to the first block that has it and the others are drawn unnamed, with nothing logged", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const resolved = resolveBlocks([named("a", "one"), named("a", "two"), named("a", "three")], registry, { perViewer: false });
            expect(resolved.map((b) => b.id)).toEqual(["a", undefined, undefined]);
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it("hands back the ids a list repeats, when asked", () => {
        const sharedIds = new Set<string>();
        resolveBlocks([named("a"), named("b"), named("a"), named("c")], registry, { perViewer: false, sharedIds });
        expect([...sharedIds]).toEqual(["a"]);
    });

    it("is not taken by a block that does not resolve, so a later one can have it", () => {
        const raw = [{ id: "a", type: "carousel", props: {} }, named("a", "kept")];
        expect(ids(raw)).toEqual(["a"]);
    });

    it("is read on the list's own blocks only, not on one inside a slot", () => {
        const raw = [{ type: "stack", props: { content: [[named("inner")]] } }];
        const [stack] = resolveBlocks(raw, registry, { perViewer: false });
        const inner = Object.values(stack.slots).flat(2);
        expect(inner.length).toBeGreaterThan(0);
        for (const block of inner) expect(Object.hasOwn(block, "id")).toBe(false);
    });

    it("stays on every block a bound block becomes, and does not change what is drawn", async () => {
        const raw = [
            { id: "pair", type: "showIf", props: { value: "yes", content: [[text("one"), text("two")]] } },
            { id: "gone", type: "showIf", props: { value: "no", equals: "yes", content: [[text("never")]] } },
            text("loose"),
        ];
        const bound = await bindBlocks(resolveBlocks(raw, registry, { perViewer: false }), { config, registry, scopes: {} });
        expect(bound.map((b) => b.id)).toEqual(["pair", "pair", undefined]);
        const plain = await bindBlocks(
            resolveBlocks(raw.map((block) => Object.fromEntries(Object.entries(block).filter(([key]) => key !== "id"))), registry, { perViewer: false }),
            { config, registry, scopes: {} },
        );
        const draw = (blocks: typeof bound) => renderToStaticMarkup(<BlockList blocks={blocks} theme={config.theme} />);
        expect(draw(bound)).toBe(draw(plain));
    });
});

describe("a block's id through a preset", () => {
    const config2 = defineConfig({ site: { name: "Test", url: "https://test.example" } });
    const base = createBlockRegistry(config2);
    const preset = compilePreset(
        { type: "pair", label: "Pair", fields: [], blocks: [{ id: "x", type: "richText", props: { markdown: "Inside the preset" } }, { type: "richText", props: { markdown: "Second inside" } }] },
        base,
    );
    const withPreset = createBlockRegistry(config2, [preset]);
    const ids = async (raw: unknown) =>
        (await bindBlocks(resolveBlocks(raw, withPreset, { perViewer: false }), { config: config2, registry: withPreset, scopes: {} })).map((b) => b.id);

    it("is not handed to a use of the preset the author left unnamed", async () => {
        const raw = [{ type: "pair", props: {} }, { id: "x", ...text("Entry block") }];
        expect(await ids(raw)).toEqual([undefined, undefined, "x"]);
    });

    it("gives every block a named use expands to the author's id, and not the inner one", async () => {
        expect(await ids([{ id: "outer", type: "pair", props: {} }])).toEqual(["outer", "outer"]);
    });

    it("leaves an unnamed use of a preset with no ids as it was", async () => {
        const plain = createBlockRegistry(config2, [compilePreset({ type: "plain", label: "Plain", fields: [], blocks: [text("One"), text("Two")] }, base)]);
        const bound = await bindBlocks(resolveBlocks([{ type: "plain", props: {} }], plain, { perViewer: false }), { config: config2, registry: plain, scopes: {} });
        expect(bound.map((b) => Object.hasOwn(b, "id"))).toEqual([false, false]);
    });
});
