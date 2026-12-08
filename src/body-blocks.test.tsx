import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { prerender } from "react-dom/static";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

/*
 * A post body placing the entry's blocks between its paragraphs, on a line that is exactly
 * `{{block:ID}}`. Every case renders a whole detail page through the same route factory a site uses.
 */

let requestHeaders: Headers | null = null;
vi.mock("next/headers", () => ({
    headers: async () => {
        if (!requestHeaders) throw new Error("headers() was read");
        return requestHeaders;
    },
    cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/navigation", () => ({
    notFound: () => {
        throw Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    },
    redirect: (to: string) => {
        throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { digest: "NEXT_REDIRECT" });
    },
    permanentRedirect: (to: string) => {
        throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { digest: "NEXT_REDIRECT" });
    },
}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/link", () => ({
    default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));

const { defineConfig } = await import("./config.js");
const { forgetCachedReads } = await import("./delivery.js");
const { createCollectionDetail, ItemView } = await import("./screens/collection.js");
const { createBlogPost, createBlogPostPreview } = await import("./screens/blog-post.js");
const { createBlockRegistry } = await import("./blocks/registry.js");
const { defineBlock } = await import("./blocks/schema.js");

const CMS = "http://cms.test";
const HOST = "piece.example";
const FIELDS = { title: "Headline", slug: "Permalink", body: "Story" };
const ARTICLE = { type: "piece", route: "/pieces", layout: "article", blocksField: "Blocks", fields: FIELDS };

type Collection = Record<string, unknown>;

/** What the stubbed CMS serves: one tenant, one collection under `key`, one entry. */
let served: { key: string; collection: Collection; data: Record<string, unknown> };

function cms() {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const tenant = new Headers(init?.headers).get("x-tenant");
        if (url.pathname === `/api/tenants/by-host/${HOST}`) return Response.json({ handle: "piece" });
        if (tenant !== "piece") return new Response("", { status: 404 });
        const paged = (items: unknown[]) =>
            Response.json({ items, page: 1, pageSize: 20, totalItems: items.length, totalPages: 1, hasNextPage: false });
        if (url.pathname === "/api/public/site") {
            return paged([{ id: "s", data: { Name: "Pieces", Url: `https://${HOST}`, Collections: { [served.key]: served.collection } } }]);
        }
        if (url.pathname === `/api/public/${String(served.collection.type)}/piece`) {
            return Response.json({ id: "p1", slug: "piece", data: served.data });
        }
        return new Response("", { status: 404 });
    });
}

const config = defineConfig({ sites: {}, cmsUrl: CMS, pages: "" });

async function html(node: Promise<ReactNode> | ReactNode): Promise<string> {
    const errors: unknown[] = [];
    const { prelude } = await prerender(await node, { onError: (e) => void errors.push(e) });
    if (errors.length > 0) throw errors[0];
    return new Response(prelude).text();
}

async function page(story: string, blocks: unknown, options: Parameters<typeof createCollectionDetail>[2] = {}, collection: Collection = ARTICLE) {
    served = { key: "pieces", collection, data: { Headline: "A piece", Permalink: "piece", Story: story, Blocks: blocks } };
    forgetCachedReads();
    requestHeaders = new Headers({ host: HOST });
    const Detail = createCollectionDetail(config, "pieces", options);
    return html(Detail({ params: Promise.resolve({ slug: "piece" }) }));
}

const block = (value: string, id?: unknown) => ({ ...(id === undefined ? {} : { id }), type: "text", props: { value } });
const at = (doc: string, needle: string) => {
    const found = doc.indexOf(needle);
    expect(found, `"${needle}" is in the page`).toBeGreaterThanOrEqual(0);
    return found;
};
const count = (doc: string, needle: string) => doc.split(needle).length - 1;
const ascending = (doc: string, ...needles: string[]) => needles.map((n) => at(doc, n)).every((v, i, all) => i === 0 || v > all[i - 1]);

let warn: MockInstance<typeof console.warn>;
const said = (part: string) => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(part));

beforeEach(() => {
    forgetCachedReads();
    requestHeaders = null;
    vi.stubGlobal("fetch", cms());
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const STORY = "Intro paragraph.\n\n{{block:alpha}}\n\nMiddle paragraph.\n\n{{block:beta}}\n\nClosing paragraph.";
const ALPHA_BETA = [block("Alpha block", "alpha"), block("Beta block", "beta")];

describe("a body that places blocks", () => {
    it("draws prose, block, prose, block, prose in that order, each block once", async () => {
        const doc = await page(STORY, ALPHA_BETA);
        expect(ascending(doc, "Intro paragraph.", "Alpha block", "Middle paragraph.", "Beta block", "Closing paragraph.")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(count(doc, "Beta block")).toBe(1);
        expect(doc).not.toContain("{{block");
        expect(count(doc, 'class="bp-prose"')).toBe(3);
        expect(warn).not.toHaveBeenCalled();
    });

    it("writes the block styles once, not once per block", async () => {
        const placed = await page(STORY, ALPHA_BETA);
        const after = await page("Intro paragraph.\n\nClosing paragraph.", ALPHA_BETA);
        expect(count(placed, "<style")).toBe(count(after, "<style"));
    });

    it("draws every block a placed block becomes, once, at its marker", async () => {
        const pair = { id: "pair", type: "showIf", props: { value: "yes", content: [[block("Pair one"), block("Pair two")]] } };
        const doc = await page("Before pair.\n\n{{block:pair}}\n\nAfter pair.", [pair, block("Loose")]);
        expect(ascending(doc, "Before pair.", "Pair one", "Pair two", "After pair.", "Loose")).toBe(true);
        expect(count(doc, "Pair one")).toBe(1);
    });

    it("keeps the prose of each piece: paragraphs and headings", async () => {
        const doc = await page("## First heading\n\nOne **bold** word.\n\n{{block:alpha}}\n\n## Second heading\n\n- item", ALPHA_BETA);
        expect(doc).toContain('<h2 id="first-heading">First heading</h2>');
        expect(doc).toContain("<strong>bold</strong>");
        expect(doc).toContain('<h2 id="second-heading">Second heading</h2>');
        expect(doc).toContain("<li>item</li>");
        expect(ascending(doc, "First heading", "Alpha block", "Second heading")).toBe(true);
    });

    it("still sanitises the prose around a block", async () => {
        const doc = await page("[click](javascript:alert(2))\n\n<script>alert(1)</script>\n\n{{block:alpha}}\n\n<img src=x onerror=alert(3)>", ALPHA_BETA);
        expect(doc).not.toContain("<script>alert");
        expect(doc).not.toContain('href="javascript');
        expect(doc).not.toContain("<img src=x");
        expect(doc).toContain("Alpha block");
    });

    it("draws a block's text as the block does, and never as markdown", async () => {
        const doc = await page("Before.\n\n{{block:alpha}}\n\nAfter.", [block("**not bold** <b>raw</b>", "alpha")]);
        expect(doc).toContain("**not bold**");
        expect(doc).not.toContain("<b>raw</b>");
    });

    it("draws the blocks the body does not place after the view, in their order, and the placed one not again", async () => {
        const blocks = [block("Loose one"), block("Alpha block", "alpha"), block("Beta block", "beta"), block("Unnamed id", "gamma"), block("Loose two")];
        const doc = await page("Intro paragraph.\n\n{{block:beta}}\n\nClosing paragraph.", blocks);
        expect(ascending(doc, "Intro paragraph.", "Beta block", "Closing paragraph.", "Loose one", "Alpha block", "Unnamed id", "Loose two")).toBe(true);
        expect(count(doc, "Beta block")).toBe(1);
        expect(count(doc, "Loose one")).toBe(1);
        expect(count(doc, "Alpha block")).toBe(1);
    });

    it("draws every block after the view when the body places none", async () => {
        const doc = await page("Intro paragraph.\n\nClosing paragraph.", [...ALPHA_BETA, block("Loose")]);
        expect(ascending(doc, "Closing paragraph.", "Alpha block", "Beta block", "Loose")).toBe(true);
    });

    it("draws a marker used twice once, at the first, and says so once", async () => {
        const doc = await page("One.\n\n{{block:alpha}}\n\nTwo.\n\n{{block:alpha}}\n\nThree.\n\n{{block:alpha}}", ALPHA_BETA);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(ascending(doc, "One.", "Alpha block", "Two.", "Three.", "Beta block")).toBe(true);
        expect(doc).not.toContain("{{block");
        expect(said("named a block already placed")).toHaveLength(1);
    });

    it("places the first of two blocks that share an id, and draws the second after the view", async () => {
        const doc = await page("One.\n\n{{block:dup}}\n\nTwo.", [block("First dup", "dup"), block("Second dup", "dup")]);
        expect(ascending(doc, "One.", "First dup", "Two.", "Second dup")).toBe(true);
        expect(count(doc, "First dup")).toBe(1);
        expect(count(doc, "Second dup")).toBe(1);
        expect(said("more than one block")).toHaveLength(1);
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it("says nothing about two blocks that share an id when no marker names it", async () => {
        const doc = await page("One.\n\n{{block:alpha}}\n\nTwo.", [block("First dup", "dup"), block("Second dup", "dup"), block("Alpha block", "alpha")]);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it("draws a block named by an id that is not a string after the view, and a marker cannot name it", async () => {
        const doc = await page("One.\n\n{{block:7}}\n\nTwo.", [block("Numbered", 7), block("Alpha block", "alpha")]);
        expect(ascending(doc, "One.", "Two.", "Numbered", "Alpha block")).toBe(true);
        expect(doc).not.toContain("{{block");
        expect(said("named no block")).toHaveLength(1);
    });

    it("reads a marker with whitespace around it, on CRLF lines, and as the first and last line", async () => {
        const body = "  {{block:alpha}}  \t\r\n\r\nMiddle paragraph.\r\n\r\n   {{block:beta}}";
        const doc = await page(body, ALPHA_BETA);
        expect(ascending(doc, "Alpha block", "Middle paragraph.", "Beta block")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(count(doc, "Beta block")).toBe(1);
    });

    it("spaces a placed block from the paragraph above and below it", async () => {
        const doc = await page(STORY, ALPHA_BETA);
        const gap = config.theme.space.lg;
        expect(count(doc, `<div style="margin:${gap} 0">`)).toBe(2);
    });

    it("pins what a marker does inside a list: it stays text, and the block follows the view", async () => {
        const doc = await page("- one\n- two\n{{block:alpha}}\n- three", ALPHA_BETA);
        expect(count(doc, "<ul>")).toBe(1);
        expect(doc).toContain("{{block:alpha}}");
        expect(ascending(doc, "<li>one</li>", "{{block:alpha}}", "<li>three</li>", "Alpha block")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it.each([
        ["a blockquote", "> quoted\n> {{block:alpha}}\n> more"],
        ["a table", "| a | b |\n|---|---|\n| {{block:alpha}} | 2 |"],
        ["an HTML block", "<div>\n{{block:alpha}}\n</div>"],
    ])("leaves a marker in %s as text, and the block follows the view", async (_name, story) => {
        const doc = await page(`Intro paragraph.\n\n${story}\n\nClosing paragraph.`, ALPHA_BETA);
        expect(doc).toContain("{{block:alpha}}");
        expect(ascending(doc, "Closing paragraph.", "Alpha block")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
    });

    it("places the block after a list item that opens a fence, and keeps the code example", async () => {
        const doc = await page("- ```\n  {{block:alpha}}\n  ```\n\nAfter.\n\n{{block:beta}}", ALPHA_BETA);
        expect(doc).toContain("{{block:alpha}}");
        expect(ascending(doc, "{{block:alpha}}", "After.", "Beta block", "Alpha block")).toBe(true);
        expect(count(doc, "Beta block")).toBe(1);
        expect(count(doc, "Alpha block")).toBe(1);
    });

    it("still splits a paragraph at a marker line inside it", async () => {
        const doc = await page("Before the marker.\n{{block:alpha}}\nAfter the marker.", ALPHA_BETA);
        expect(ascending(doc, "Before the marker.", "Alpha block", "After the marker.")).toBe(true);
        expect(count(doc, 'class="bp-prose"')).toBe(2);
        expect(count(doc, "Alpha block")).toBe(1);
    });

    describe("a link written in another piece", () => {
        const link = '<a href="https://example.com/x"';

        it("links when it is defined below the marker and used above", async () => {
            const doc = await page("See [a] here.\n\n{{block:alpha}}\n\n[a]: https://example.com/x", ALPHA_BETA);
            expect(doc).toContain(link);
            expect(doc).not.toContain("See [a]");
            expect(count(doc, 'class="bp-prose"')).toBe(1);
            expect(ascending(doc, "See", "Alpha block")).toBe(true);
        });

        it("links when it is defined above the marker and used below", async () => {
            const doc = await page("[a]: https://example.com/x\n\nIntro.\n\n{{block:alpha}}\n\nSee [a] again.", ALPHA_BETA);
            expect(doc).toContain(link);
            expect(doc).not.toContain("See [a]");
            expect(doc).not.toContain("[a]:");
        });

        it("does not take a definition written inside a fenced code block", async () => {
            const doc = await page("```\n[a]: https://fenced.example/x\n```\n\n{{block:alpha}}\n\nSee [a].", ALPHA_BETA);
            expect(doc).not.toContain('href="https://fenced.example');
            expect(doc).toContain("See [a].");
        });

        it("keeps a definition's destination to the same rule as any link", async () => {
            const doc = await page("See [a].\n\n{{block:alpha}}\n\n[a]: javascript:alert(1)", ALPHA_BETA);
            expect(doc).not.toContain('href="javascript');
        });

        it("draws a body with definitions and no marker as it did", async () => {
            const body = "See [a] here.\n\n[a]: https://example.com/x";
            const withField = await page(body, undefined);
            const without = await page(body, undefined, {}, { ...ARTICLE, blocksField: undefined });
            expect(withField).toBe(without);
            expect(withField).toContain(link);
        });
    });

    it("hands the pieces to the blog post page, which draws its body through the same view", async () => {
        const post = { ...ARTICLE, type: "post" };
        served = { key: "post", collection: post, data: { Headline: "A piece", Permalink: "piece", Story: STORY, Blocks: ALPHA_BETA } };
        forgetCachedReads();
        requestHeaders = new Headers({ host: HOST });
        const doc = await html(createBlogPost(config)({ params: Promise.resolve({ slug: "piece" }) }));
        expect(ascending(doc, "Intro paragraph.", "Alpha block", "Middle paragraph.", "Beta block", "Closing paragraph.")).toBe(true);
        expect(count(doc, "Beta block")).toBe(1);
    });
});

describe("the blog post preview", () => {
    it("places blocks as the post page does", async () => {
        served = { key: "post", collection: { ...ARTICLE, type: "post" }, data: { Headline: "A piece", Permalink: "piece", Story: STORY, Blocks: ALPHA_BETA } };
        forgetCachedReads();
        requestHeaders = new Headers({ host: HOST });
        const doc = await html(
            createBlogPostPreview(config)({ params: Promise.resolve({ slug: "piece" }), searchParams: Promise.resolve({ preview: "tok" }) }),
        );
        expect(ascending(doc, "Intro paragraph.", "Alpha block", "Middle paragraph.", "Beta block", "Closing paragraph.")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
    });
});

describe("a marker that does not place a block", () => {
    it("draws nothing for an id no block has, logs it once, and leaves the rest of the page", async () => {
        const doc = await page("Intro paragraph.\n\n{{block:nope}}\n\nClosing paragraph.\n\n{{block:nope}}", ALPHA_BETA);
        expect(doc).toContain("Intro paragraph.");
        expect(doc).toContain("Closing paragraph.");
        expect(doc).not.toContain("{{block");
        expect(doc).not.toContain("nope");
        expect(said('"nope"')).toHaveLength(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(ascending(doc, "Closing paragraph.", "Alpha block", "Beta block")).toBe(true);
    });

    it("draws nothing when the entry holds no blocks at all", async () => {
        const doc = await page("One.\n\n{{block:alpha}}\n\nTwo.", undefined);
        expect(doc).toContain("One.");
        expect(doc).not.toContain("{{block");
        expect(said('"alpha"')).toHaveLength(1);
    });

    it.each([
        ["text before it", "Look: {{block:alpha}}"],
        ["text after it", "{{block:alpha}} then more"],
        ["two markers on a line", "{{block:alpha}} {{block:beta}}"],
        ["a quote mark before it", "> {{block:alpha}}"],
    ])("leaves a line with %s as prose, and the blocks after the view", async (_name, line) => {
        const doc = await page(`Intro paragraph.\n\n${line}\n\nClosing paragraph.`, ALPHA_BETA);
        expect(doc).toContain("{{block:");
        expect(ascending(doc, "Closing paragraph.", "Alpha block", "Beta block")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it.each([
        ["a backtick fence", "```\n{{block:alpha}}\n```\n\nAfter the fence."],
        ["a tilde fence", "~~~\n{{block:alpha}}\n~~~\n\nAfter the fence."],
        ["a fence that never closes", "After the fence.\n\n```\n{{block:alpha}}\n\nmore code"],
    ])("leaves a marker in %s as code", async (_name, story) => {
        const doc = await page(story, ALPHA_BETA);
        expect(doc).toContain("<pre><code");
        expect(doc).toContain("{{block:alpha}}");
        expect(ascending(doc, "After the fence.", "Alpha block")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it.each([
        ['an id that closes the tag', '"><script>alert(1)</script>'],
        ["an id of 5,000 characters", "a".repeat(5000)],
        ["__proto__", "__proto__"],
        ["constructor", "constructor"],
        ["toString", "toString"],
    ])("draws nothing for %s and shows it nowhere", async (_name, id) => {
        const doc = await page(`Intro paragraph.\n\n{{block:${id}}}\n\nClosing paragraph.`, ALPHA_BETA);
        const escaped = id.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
        expect(doc).not.toContain(id.slice(0, 50));
        expect(doc).not.toContain(escaped.slice(0, 50));
        expect(doc).not.toContain("{{block");
        expect(doc).toContain("Intro paragraph.");
        expect(doc).toContain("Closing paragraph.");
        expect(ascending(doc, "Closing paragraph.", "Alpha block", "Beta block")).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0]).length).toBeLessThan(250);
    });

    it.each([
        ["four spaces", "para.\n\n    {{block:alpha}}\n\nafter."],
        ["a tab", "para.\n\n\t{{block:alpha}}\n\nafter."],
        ["a fence in a list item", "- item\n\n    ```\n    {{block:alpha}}\n    ```"],
    ])("leaves a marker indented by %s as code", async (_name, story) => {
        const doc = await page(story, ALPHA_BETA);
        expect(doc).toContain("{{block:alpha}}");
        expect(doc).toContain("<pre><code");
        expect(count(doc, "Alpha block")).toBe(1);
        expect(doc.indexOf("Alpha block")).toBeGreaterThan(doc.indexOf("{{block:alpha}}"));
        expect(warn).not.toHaveBeenCalled();
    });

    it("takes a marker indented by three spaces", async () => {
        const doc = await page("para.\n\n   {{block:alpha}}\n\nafter.", ALPHA_BETA);
        expect(doc).not.toContain("{{block");
        expect(ascending(doc, "para.", "Alpha block", "after.")).toBe(true);
    });

    it("says what went wrong in a body in one line, however many markers", async () => {
        const story = Array.from({ length: 120 }, (_, i) => `{{block:nope${i}}}`).join("\n\n");
        await page(`Intro.\n\n${story}`, ALPHA_BETA);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain("100 markers named no block");
    });

    it("does not let an entry's block named like an object property be found by a body marker it did not name", async () => {
        const doc = await page("One.\n\n{{block:constructor}}\n\nTwo.", [block("Alpha block", "alpha")]);
        expect(doc).not.toContain("{{block");
        expect(ascending(doc, "Two.", "Alpha block")).toBe(true);
    });
});

describe("a block the viewer may not see", () => {
    const mine = defineBlock({ type: "mine", label: "Mine", perViewer: true, fields: [], component: () => <p>Viewer only block</p> });
    const registry = createBlockRegistry(config, [mine]);
    const withMine = [{ id: "mine", type: "mine", props: {} }, block("Alpha block", "alpha")];
    const story = "Intro paragraph.\n\n{{block:mine}}\n\nMiddle paragraph.\n\n{{block:alpha}}\n\nClosing paragraph.";

    it("draws nothing at its marker and not after the view, and the page is the page of an entry that never had it", async () => {
        const doc = await page(story, withMine, { blocks: registry });
        expect(doc).not.toContain("Viewer only block");
        expect(doc).not.toContain("{{block");
        expect(ascending(doc, "Intro paragraph.", "Middle paragraph.", "Alpha block", "Closing paragraph.")).toBe(true);
        const without = await page(story, [block("Alpha block", "alpha")], { blocks: registry });
        expect(doc).toBe(without);
    });

    it("draws it at its marker, once, where the output is per viewer", async () => {
        const doc = await page(story, withMine, { blocks: registry, perViewer: true });
        expect(ascending(doc, "Intro paragraph.", "Viewer only block", "Middle paragraph.", "Alpha block", "Closing paragraph.")).toBe(true);
        expect(count(doc, "Viewer only block")).toBe(1);
    });
});

describe("a gated block on a page drawn per viewer", () => {
    const vip = defineBlock({
        type: "vip",
        label: "Vip",
        gate: { roles: ["editor"], fallback: <em>Members only</em> },
        fields: [],
        component: () => <p>Secret content</p>,
    });
    const vault = defineBlock({
        type: "vault",
        label: "Vault",
        gate: { roles: ["editor"] },
        fields: [],
        component: () => <p>Secret content</p>,
    });
    const registry = createBlockRegistry(config, [vip, vault]);
    const viewer = { blocks: registry, perViewer: true };
    const alpha = block("Alpha block", "alpha");
    const BARE = "Intro paragraph.\n\nClosing paragraph.";
    const PLACED = "Intro paragraph.\n\n{{block:vault}}\n\nClosing paragraph.";

    it("leaves no wrapper at the top level, and the page is the page of an entry that never had it", async () => {
        const doc = await page(BARE, [{ type: "vault", props: {} }, alpha], viewer);
        expect(doc).not.toContain('data-block="vault"');
        expect(doc).not.toContain("Secret content");
        expect(doc).toContain('data-block="text"');
        expect(doc).toBe(await page(BARE, [alpha], viewer));
    });

    it("leaves no wrapper in a slot of a container", async () => {
        const columns = (...list: unknown[]) => [{ type: "columns", props: { columns: [list] } }];
        const doc = await page(BARE, columns({ type: "vault", props: {} }, alpha), viewer);
        expect(doc).not.toContain('data-block="vault"');
        expect(doc).toContain('data-block="columns"');
        expect(doc).toBe(await page(BARE, columns(alpha), viewer));
    });

    it("draws nothing at its marker, the same as a marker that names no block", async () => {
        const doc = await page(PLACED, [{ id: "vault", type: "vault", props: {} }, alpha], viewer);
        expect(doc).not.toContain('data-block="vault"');
        expect(doc).not.toContain("{{block");
        expect(ascending(doc, "Intro paragraph.", "Closing paragraph.", "Alpha block")).toBe(true);
        expect(said('1 marker named no block (first: "vault")')).toHaveLength(1);
        expect(doc).toBe(await page(PLACED, [alpha], viewer));
        expect(said('1 marker named no block (first: "vault")')).toHaveLength(2);
    });

    it("draws its fallback after the view under a fixed type, with no id, and not at its marker", async () => {
        const placed = await page("Intro paragraph.\n\n{{block:vip}}\n\nClosing paragraph.", [{ id: "vip", type: "vip", props: {} }, alpha], viewer);
        expect(placed).not.toContain('data-block="vip"');
        expect(placed).not.toContain("Secret content");
        expect(count(placed, 'data-block="gateFallback"')).toBe(1);
        expect(count(placed, "Members only")).toBe(1);
        expect(ascending(placed, "Intro paragraph.", "Closing paragraph.", "Members only", "Alpha block")).toBe(true);
        expect(said('1 marker named no block (first: "vip")')).toHaveLength(1);
    });

    it("is left out of a shared page, at its marker too", async () => {
        const placed = await page("Intro paragraph.\n\n{{block:vip}}\n\nClosing paragraph.", [{ id: "vip", type: "vip", props: {} }, alpha], { blocks: registry });
        expect(placed).not.toContain('data-block="vip"');
        expect(placed).not.toContain("Members only");
        expect(said('"vip"')).toHaveLength(1);
    });
});

describe("where a body cannot place blocks", () => {
    it("ignores bodyBlocks on the built-in view of a list layout, so no block is lost", async () => {
        const doc = await page(STORY, ALPHA_BETA, { bodyBlocks: true }, { ...ARTICLE, layout: "list" });
        expect(doc).toContain("{{block:alpha}}");
        expect(count(doc, "Alpha block")).toBe(1);
        expect(count(doc, "Beta block")).toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it("ignores bodyBlocks on a collection with no layout set", async () => {
        const { layout: _layout, ...bare } = ARTICLE;
        const doc = await page(STORY, ALPHA_BETA, { bodyBlocks: true }, bare);
        expect(count(doc, "Alpha block")).toBe(1);
    });

    it("lets the built-in view of an article layout opt out", async () => {
        const doc = await page(STORY, ALPHA_BETA, { bodyBlocks: false });
        expect(doc).toContain("{{block:alpha}}");
        expect(ascending(doc, "Closing paragraph.", "Alpha block", "Beta block")).toBe(true);
    });

    it("ignores bodyBlocks on ItemView passed as the view, on a list layout", async () => {
        const doc = await page(STORY, ALPHA_BETA, { bodyBlocks: true, view: ItemView }, { ...ARTICLE, layout: "list" });
        expect(doc).toContain("{{block:alpha}}");
        expect(count(doc, "Alpha block")).toBe(1);
        expect(count(doc, "Beta block")).toBe(1);
    });
});

describe("a body that is left alone", () => {
    it("keeps a custom view's body and draws every block after it", async () => {
        const view = ({ item }: { item: { body: string } }) => <p data-body="">{item.body}</p>;
        const doc = await page(STORY, ALPHA_BETA, { view });
        expect(doc).toContain("{{block:alpha}}");
        expect(ascending(doc, "Closing paragraph.", "Alpha block", "Beta block")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it("places blocks in a custom view that asks for it and hands the pieces on", async () => {
        const doc = await page(STORY, ALPHA_BETA, { bodyBlocks: true, view: ({ bodyPieces }) => <div data-pieces={bodyPieces?.length ?? 0} /> });
        expect(doc).toContain('data-pieces="5"');
        expect(doc).not.toContain("Alpha block");
    });

    it("hands no pieces on when no marker line was taken out", async () => {
        const view = ({ bodyPieces }: { bodyPieces?: unknown[] }) => <div data-pieces={bodyPieces?.length ?? "none"} />;
        const doc = await page("Text.\n\n```\n{{block:alpha}}\n```\n\nMore {{block:alpha}} text.", ALPHA_BETA, { bodyBlocks: true, view });
        expect(doc).toContain('data-pieces="none"');
    });

    it("leaves a body alone where a layout of blocks drew instead of the view", async () => {
        const layout = { ...ARTICLE, detailBlocks: [{ type: "richText", props: { markdown: "Layout drawn" } }] };
        const doc = await page(STORY, ALPHA_BETA, {}, layout);
        expect(doc).toContain("Layout drawn");
        expect(ascending(doc, "Layout drawn", "Alpha block", "Beta block")).toBe(true);
        expect(count(doc, "Alpha block")).toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it("keeps the list layout's body, with its blocks after it", async () => {
        const doc = await page(STORY, ALPHA_BETA, {}, { ...ARTICLE, layout: "list" });
        expect(doc).toContain("{{block:alpha}}");
        expect(count(doc, "Alpha block")).toBe(1);
    });
});

/*
 * What this code wrote for these entries before a body could place a block: a body with no marker,
 * a collection with no blocksField, blocks with ids nothing names, and a layout that does not place
 * one. Each must still come out byte for byte.
 */
describe("a page that places nothing", () => {
    const golden = JSON.parse(readFileSync(new URL("../test/body-blocks.golden.json", import.meta.url), "utf8")) as {
        cases: Record<string, { collection: Collection; data: Record<string, unknown>; html: string }>;
    };

    it.each(Object.keys(golden.cases))("renders %s as it did", async (name) => {
        const entry = golden.cases[name];
        served = { key: "pieces", collection: entry.collection, data: entry.data };
        forgetCachedReads();
        requestHeaders = new Headers({ host: HOST });
        const Detail = createCollectionDetail(config, "pieces", {});
        const doc = await html(Detail({ params: Promise.resolve({ slug: "piece" }) }));
        expect(doc).toBe(entry.html);
        expect(warn).not.toHaveBeenCalled();
    });
});
