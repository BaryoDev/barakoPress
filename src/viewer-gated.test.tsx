import type { ReactNode } from "react";
import { prerender } from "react-dom/static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Viewer sessions (#7): a gated block's server calls carry a viewer token, the Pages module path
 * carries it too, and the sign-in block puts no token anywhere a browser can read it.
 */

const SESSION = "eyJhbGciOiJIUzI1NiJ9.sessiontoken.signaturepart";
const MINT_CREDENTIAL = "service-credential-manage-public-delivery";
const jwt = (claims: Record<string, unknown>) =>
    `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const minted = () => jwt({ purpose: "viewer", vtenant: "t", vsub: "u-1" });

type Set = { name: string; value: string; options: Record<string, unknown> };
let jar: Record<string, string> = {};
let sets: Set[] = [];
vi.mock("next/headers", () => ({
    headers: async () => new Headers({ host: "viewer.example" }),
    cookies: async () => ({
        get: (name: string) => (name in jar ? { name, value: jar[name] } : undefined),
        set: (name: string, value: string, options: Record<string, unknown>) => {
            sets.push({ name, value, options });
            if (options.maxAge === 0) delete jar[name];
            else jar[name] = value;
        },
    }),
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
const { forgetCachedReads, list, pageAtPath, withViewerToken } = await import("./delivery.js");
const { VIEWER_COOKIE, forgetMintedTokens, signOut } = await import("./viewer.js");
const { createViewerLoginRoute } = await import("./routes/viewer-login.js");
const { createPage, createViewerPage } = await import("./screens/page.js");
const { createCollectionDetail } = await import("./screens/collection.js");
const { createBlockRegistry } = await import("./blocks/registry.js");
const { defineBlock } = await import("./blocks/schema.js");

const CMS = "https://cms.test";
const on = defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl: CMS, tenant: "t", viewerSessions: true });
const off = defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl: CMS, tenant: "t" });
const ME = { userId: "u-1", username: "ana", tenant: "t", roles: [{ id: "r", name: "Member" }], capabilities: [] };

interface Call {
    path: string;
    headers: Headers;
    viewerToken: string | null;
    cache: string | undefined;
}
let calls: Call[] = [];
let me: Record<string, unknown> = ME;

function cms() {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        calls.push({ path: url.pathname, headers, viewerToken: headers.get("x-viewer-token"), cache: init?.cache });
        if (url.pathname === "/api/me") {
            return headers.get("authorization") === `Bearer ${SESSION}` ? Response.json(me) : new Response("", { status: 401 });
        }
        if (url.pathname === "/api/viewer-tokens") {
            return Response.json({ token: minted(), expiresAt: new Date(Date.now() + 900_000).toISOString() });
        }
        if (url.pathname === "/api/auth/login") {
            return Response.json({ token: SESSION, expiry: new Date(Date.now() + 3_600_000).toISOString() });
        }
        if (url.pathname === "/api/public/page/home") {
            return Response.json({
                id: "p1",
                slug: "home",
                data: {
                    Title: "Home",
                    Blocks: [
                        { type: "text", props: { value: "Public text" } },
                        { type: "report", props: {} },
                        { type: "openReport", props: {} },
                        { type: "viewerSignIn", props: { title: "Members", error: "invalid" } },
                    ],
                },
            });
        }
        return new Response("", { status: 404 });
    });
}

const widget = (type: string, gate?: { roles?: string[]; fallback?: ReactNode }) =>
    defineBlock({
        type,
        label: type,
        fields: [],
        ...(gate ? { gate } : {}),
        component: async () => {
            await list(on, type).catch(() => {});
            return <p>{type} drawn</p>;
        },
    });
const guarded = {
    type: "guardedBand",
    label: "Guarded band",
    fields: [],
    blocks: [
        { type: "report", props: {} },
        { type: "columns", props: { columns: [[{ type: "report", props: {} }]] } },
    ],
};
const report = widget("report", { roles: ["Member"], fallback: <p>Members only</p> });
const open = widget("openReport");

beforeEach(() => {
    forgetCachedReads();
    forgetMintedTokens();
    jar = {};
    sets = [];
    calls = [];
    me = ME;
    vi.stubEnv("CMS_VIEWER_MINT_TOKEN", MINT_CREDENTIAL);
    vi.stubGlobal("fetch", cms());
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

const args = { params: Promise.resolve({ slug: "home" }), searchParams: Promise.resolve({}) };
const html = async (page: Promise<ReactNode> | ReactNode) => (await new Response((await prerender(await page)).prelude).text()).replaceAll("<!-- -->", "");
const viewerPage = () => createViewerPage(on, createBlockRegistry(on, [report, open]));
const read = (type: string) => calls.filter((c) => c.path === `/api/public/${type}`);

describe("a gated block's server calls", () => {
    it("carry the viewer token when a member is signed in", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const out = await html(viewerPage()(args));
        expect(out).toContain("report drawn");
        expect(read("report")).toHaveLength(1);
        expect(read("report")[0].viewerToken).toBe(minted());
        expect(read("report")[0].cache).toBe("no-store");
    });

    it("do not carry it when the cookie belongs to another tenant", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        me = { ...ME, tenant: "other" };
        const out = await html(viewerPage()(args));
        expect(out).toContain("Members only");
        expect(out).not.toContain("report drawn");
        expect(out).not.toContain('data-block="report"');
        expect(read("report")).toHaveLength(0);
        expect(calls.some((c) => c.path === "/api/viewer-tokens")).toBe(false);
        expect(calls.every((c) => c.viewerToken === null)).toBe(true);
    });

    it("are not made for a block with no gate, on a page a member is viewing", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const out = await html(viewerPage()(args));
        expect(out).toContain("openReport drawn");
        expect(read("openReport")).toHaveLength(1);
        expect(read("openReport")[0].viewerToken).toBeNull();
    });

    it("are not made at all without a viewer, and the page shows the fallback and no error", async () => {
        const out = await html(viewerPage()(args));
        expect(out).toContain("Public text");
        expect(out).toContain("Members only");
        expect(read("report")).toHaveLength(0);
        expect(calls.some((c) => c.path === "/api/viewer-tokens")).toBe(false);
    });

    it("draw nothing, not an error, for a viewer without the role and no fallback", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        me = { ...ME, roles: [{ id: "r2", name: "Guest" }] };
        const quiet = widget("report", { roles: ["Member"] });
        const out = await html(createViewerPage(on, createBlockRegistry(on, [quiet]))(args));
        expect(out).toContain("Public text");
        expect(out).not.toContain("report drawn");
        expect(out).not.toContain('data-block="report"');
        expect(read("report")).toHaveLength(0);
    });

    it("never put the session or the minted token in the page", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const out = await html(viewerPage()(args));
        for (const secret of [SESSION, MINT_CREDENTIAL, minted(), "vtenant"]) expect(out).not.toContain(secret);
        expect(sets).toHaveLength(0);
    });

    it("are left out of a shared page, which has no viewer", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const out = await html(createPage(on, createBlockRegistry(on, [report, open]))(args));
        expect(out).not.toContain("report drawn");
        expect(out).not.toContain("Members only");
        expect(read("report")).toHaveLength(0);
    });
});

describe("a gated block inside a preset", () => {
    const withPreset = (config: typeof on) => createBlockRegistry(config, [report], { presets: [guarded] });
    const sharedArgs = { params: Promise.resolve({ slug: "band" }), searchParams: Promise.resolve({}) };

    beforeEach(() => {
        const base = cms();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
                if (new URL(String(input)).pathname === "/api/public/page/band") {
                    calls.push({ path: "/api/public/page/band", headers: new Headers(init?.headers), viewerToken: null, cache: init?.cache });
                    return Response.json({ id: "p2", slug: "band", data: { Title: "Band", Blocks: [{ type: "guardedBand", props: {} }] } });
                }
                return base(input, init);
            }),
        );
    });

    it("renders no gated content on a shared page and makes no token call", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const out = await html(createPage(on, withPreset(on))(sharedArgs));
        expect(out).toContain("Band");
        expect(out).not.toContain("report drawn");
        expect(read("report")).toHaveLength(0);
        expect(calls.some((c) => c.path === "/api/viewer-tokens" || c.path === "/api/me")).toBe(false);
        expect(calls.every((c) => c.viewerToken === null)).toBe(true);
    });

    it("still draws, with the token, on a viewer page for a member", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const out = await html(createViewerPage(on, withPreset(on))(sharedArgs));
        expect(out).toContain("report drawn");
        expect(read("report").length).toBeGreaterThan(0);
        expect(read("report").every((c) => c.viewerToken === minted())).toBe(true);
    });
});

describe("a gated block the viewer may not see", () => {
    const quiet = widget("quiet", { roles: ["Member"] });
    const quietBox = defineBlock<{}, "content">({
        type: "quietBox",
        label: "Quiet box",
        gate: { roles: ["Member"] },
        fields: [{ name: "content", kind: "slots", label: "Content" }],
        component: ({ slots }) => <section>{slots.content}</section>,
    });
    const plainBand = {
        type: "plainBand",
        label: "Plain band",
        fields: [],
        blocks: [{ type: "text", props: { value: "Band text" } }],
    };
    const shelf = {
        type: "shelf",
        label: "Shelf",
        fields: [{ name: "content", kind: "slots" as const, label: "Content" }],
        blocks: [{ type: "section", props: { content: [[{ type: "slot", props: { name: "content" } }]] } }],
    };
    const quietBand = {
        type: "quietBand",
        label: "Quiet band",
        fields: [],
        blocks: [
            { type: "quiet", props: {} },
            { type: "text", props: { value: "Band text" } },
        ],
    };
    const blank = widget("blank", { roles: ["Member"], fallback: false });
    const registry = createBlockRegistry(on, [quiet, quietBox, report, blank], { presets: [plainBand, quietBand, shelf] });
    const text = (value: string) => ({ type: "text", props: { value } });
    const gatedQuiet = { type: "quiet", props: {} };

    function serve(blocks: unknown[]) {
        const base = cms();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
                new URL(String(input)).pathname === "/api/public/page/home"
                    ? Response.json({ id: "p1", slug: "home", data: { Title: "Home", Blocks: blocks } })
                    : base(input, init),
            ),
        );
    }
    type Create = (config: typeof on, blocks: typeof registry) => (given: typeof args) => Promise<ReactNode>;
    const drawn = async (blocks: unknown[], using = registry, create: Create = createViewerPage) => {
        serve(blocks);
        return html(create(on, using)(args));
    };

    it("leaves no wrapper at the top level, and the page is the page without the block", async () => {
        const without = await drawn([text("One"), text("Two")]);
        const out = await drawn([text("One"), gatedQuiet, text("Two")]);
        expect(out).not.toContain('data-block="quiet"');
        expect(out).toContain('<div data-block="text" style="--bp-list:flex">');
        expect(out).toBe(without);
    });

    it("leaves nothing for a signed-in viewer who lacks the role either", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        me = { ...ME, roles: [{ id: "r2", name: "Guest" }] };
        const without = await drawn([text("One"), text("Two")]);
        const out = await drawn([text("One"), gatedQuiet, text("Two")]);
        expect(out).not.toContain('data-block="quiet"');
        expect(out).toBe(without);
    });

    it("leaves nothing in a slot of a container, and a gated container takes its content with it", async () => {
        const columns = (...list: unknown[]) => ({ type: "columns", props: { columns: [list] } });
        const without = await drawn([columns(text("One"), text("Two"))]);
        const inSlot = await drawn([columns(text("One"), gatedQuiet, text("Two"))]);
        expect(inSlot).not.toContain('data-block="quiet"');
        expect(inSlot).toBe(without);

        const boxed = await drawn([columns(text("One"), { type: "quietBox", props: { content: [[text("Hidden inside")]] } }, text("Two"))]);
        expect(boxed).not.toContain('data-block="quietBox"');
        expect(boxed).not.toContain("Hidden inside");
        expect(boxed).toBe(without);
    });

    it("leaves nothing for a gated block inside a preset", async () => {
        const without = await drawn([{ type: "plainBand", props: {} }]);
        const out = await drawn([{ type: "quietBand", props: {} }]);
        expect(out).not.toContain('data-block="quiet"');
        expect(out).toContain("Band text");
        expect(out).toBe(without);
    });

    it("leaves nothing for a gated block holding bound text", async () => {
        const without = await drawn([text("One")]);
        const out = await drawn([{ type: "quietBox", props: { content: [[text("{{page.title}}")]] } }, text("One")]);
        expect(out).not.toContain('data-block="quietBox"');
        expect(out).toBe(without);
    });

    it("leaves nothing when sessions are off, where no viewer can pass", async () => {
        serve([text("One"), gatedQuiet, text("Two")]);
        const out = await html(createViewerPage(off, createBlockRegistry(off, [quiet]))(args));
        expect(out).not.toContain('data-block="quiet"');
        serve([text("One"), text("Two")]);
        expect(out).toBe(await html(createViewerPage(off, createBlockRegistry(off, [quiet]))(args)));
    });

    it("leaves nothing for a gated block in the content a preset use hands to its slot", async () => {
        const used = (...list: unknown[]) => [{ type: "shelf", props: { content: [list] } }];
        const without = await drawn(used(text("One"), text("Two")));
        const out = await drawn(used(text("One"), gatedQuiet, text("Two")));
        expect(out).not.toContain('data-block="quiet"');
        expect(out).toBe(without);
    });

    it("draws a fallback inside a slot in the block's place, under the fixed type", async () => {
        const out = await drawn([{ type: "columns", props: { columns: [[text("One"), { type: "report", props: {} }, text("Two")]] } }]);
        expect(out).not.toContain('data-block="report"');
        expect(out.split('<div data-block="gateFallback" style="--bp-list:flex"><p>Members only</p></div>').length - 1).toBe(1);
        expect(out.indexOf("One")).toBeLessThan(out.indexOf("Members only"));
        expect(out.indexOf("Members only")).toBeLessThan(out.indexOf("Two"));
    });

    it("draws no list at all for a page whose only blocks are refused, and no body either", async () => {
        const without = await drawn([]);
        const out = await drawn([gatedQuiet, { type: "quietBox", props: { content: [[text("Hidden inside")]] } }]);
        expect(out).toBe(without);
    });

    it("draws a visible container as it draws an empty one when every child is refused", async () => {
        const columns = (...list: unknown[]) => [{ type: "columns", props: { columns: [list] } }];
        const out = await drawn(columns(gatedQuiet));
        expect(out).toContain('data-block="columns"');
        expect(out).toBe(await drawn(columns()));
    });

    it("leaves nothing for a fallback that draws nothing", async () => {
        const without = await drawn([text("One")]);
        const out = await drawn([text("One"), { type: "blank", props: {} }]);
        expect(out).not.toContain("gateFallback");
        expect(out).toBe(without);
    });

    it("draws the fallback under a fixed type and not the block's own", async () => {
        const out = await drawn([text("One"), { type: "report", props: {} }]);
        expect(out).not.toContain('data-block="report"');
        expect(out).toContain('<div data-block="gateFallback" style="--bp-list:flex"><p>Members only</p></div>');
        expect(out.split("Members only").length - 1).toBe(1);
    });

    it("still draws the block and its wrapper for a member who passes the gate", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const out = await drawn([text("One"), gatedQuiet]);
        expect(out).toContain('<div data-block="quiet" style="--bp-list:flex"><p>quiet drawn</p></div>');
        expect(out).not.toContain("gateFallback");
    });

    it("is unchanged on a shared page, which never drew a gated block", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const without = await drawn([text("One"), text("Two")], registry, createPage);
        const out = await drawn([text("One"), gatedQuiet, { type: "quietBand", props: {} }, text("Two")], registry, createPage);
        expect(out).not.toContain("quiet drawn");
        expect(out).not.toContain("gateFallback");
        expect(out).not.toContain("Band text");
        expect(out).toBe(without);
    });
});

describe("a gated block on an entry's page", () => {
    const quiet = widget("quiet", { roles: ["Member"] });
    const pieces = defineConfig({
        site: { name: "Test", url: "https://test.example" },
        cmsUrl: CMS,
        tenant: "t",
        viewerSessions: true,
        collections: {
            pieces: { type: "piece", route: "/pieces", layout: "article", blocksField: "Blocks", fields: { title: "Headline", slug: "Permalink", body: "Story" } },
        },
    });
    const gatedLayout = defineConfig({
        site: { name: "Test", url: "https://test.example" },
        cmsUrl: CMS,
        tenant: "t",
        viewerSessions: true,
        collections: {
            pieces: {
                type: "piece",
                route: "/pieces",
                layout: "article",
                related: "semantic",
                detailBlocks: [{ type: "quiet", props: {} }],
                fields: { title: "Headline", slug: "Permalink", body: "Story" },
            },
        },
    });

    function serve(story: string, blocks: unknown[]) {
        const base = cms();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
                new URL(String(input)).pathname === "/api/public/piece/piece"
                    ? (calls.push({ path: "/api/public/piece/piece", headers: new Headers(init?.headers), viewerToken: null, cache: init?.cache }),
                      Response.json({ id: "p1", slug: "piece", data: { Headline: "A piece", Permalink: "piece", Story: story, Blocks: blocks } }))
                    : base(input, init),
            ),
        );
    }
    const detail = (config: typeof pieces) =>
        html(createCollectionDetail(config, "pieces", { blocks: createBlockRegistry(config, [quiet]), perViewer: true })({ params: Promise.resolve({ slug: "piece" }) }));

    it("places a gated block at its marker for a member who passes the gate", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        serve("Intro paragraph.\n\n{{block:quiet}}\n\nClosing paragraph.", [{ id: "quiet", type: "quiet", props: {} }]);
        const out = await detail(pieces);
        const wrapper = '<div data-block="quiet" style="--bp-list:flex"><p>quiet drawn</p></div>';
        expect(out.split(wrapper).length - 1).toBe(1);
        expect(out.indexOf("Intro paragraph.")).toBeLessThan(out.indexOf(wrapper));
        expect(out.indexOf(wrapper)).toBeLessThan(out.indexOf("Closing paragraph."));
    });

    it("gives a refused viewer a layout with nothing in it, never the entry's own view", async () => {
        serve("Body text of the piece.", []);
        const out = await detail(gatedLayout);
        expect(out).not.toContain("A piece");
        expect(out).not.toContain("Body text of the piece.");
        expect(out).not.toContain('data-block="quiet"');
        expect(calls.filter((c) => c.path.startsWith("/api/public/piece/")).map((c) => c.path)).toEqual(["/api/public/piece/piece"]);
    });

    it("gives a member the layout", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        serve("Body text of the piece.", []);
        const out = await detail(gatedLayout);
        expect(out).toContain('<div data-block="quiet" style="--bp-list:flex"><p>quiet drawn</p></div>');
        expect(out).not.toContain("Body text of the piece.");
    });
});

describe("preset and registry bookkeeping", () => {
    it("lists a preset holding a gated block, nested or not, as per-viewer in the block schema", async () => {
        const { blockSchema } = await import("./blocks/schema.js");
        const registry = createBlockRegistry(on, [report], { presets: [guarded] });
        expect(blockSchema(registry).blocks.find((b) => b.type === "guardedBand")?.perViewer).toBe(true);
        const nested = { type: "nestedBand", label: "Nested", fields: [], blocks: [{ type: "columns", props: { columns: [[{ type: "report", props: {} }]] } }] };
        const only = createBlockRegistry(on, [report], { presets: [nested] });
        expect(blockSchema(only).blocks.find((b) => b.type === "nestedBand")?.perViewer).toBe(true);
    });

    it("keeps a site's own viewerSignIn over the built-in one", async () => {
        const own = defineBlock({ type: "viewerSignIn", label: "Mine", fields: [], component: () => <p>my sign in</p> });
        const registry = createBlockRegistry(on, [own]);
        expect(registry.get("viewerSignIn")).toBe(own);
        const out = await html(createViewerPage(on, registry)(args));
        expect(out).toContain("my sign in");
        expect(out).not.toContain("viewer-sign-in");
    });
});

describe("the Pages module path", () => {
    it("carries the viewer token on the path lookup inside a viewer scope", async () => {
        await withViewerToken(minted(), async () => {
            await pageAtPath(on, "/members/report");
        });
        const lookup = calls.filter((c) => c.path === "/api/public/pages/resolve");
        expect(lookup).toHaveLength(1);
        expect(lookup[0].viewerToken).toBe(minted());
        expect(lookup[0].cache).toBe("no-store");
    });

    it("reads a 401 on the path lookup with a viewer token as no page, not a failure", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("", { status: 401 })),
        );
        await withViewerToken(minted(), async () => {
            await expect(pageAtPath(on, "/members/report")).resolves.toBeNull();
        });
    });

    it("still fails a 401 on the path lookup when no viewer token was sent", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("", { status: 401 })),
        );
        await expect(pageAtPath(on, "/members/report")).rejects.toMatchObject({ status: 401 });
    });

    it("still fails a 401 inside a viewer scope when the CMS is plain http and the token was not sent", async () => {
        const plain = defineConfig({
            site: { name: "Test", url: "https://test.example" },
            cmsUrl: "http://cms.example",
            tenant: "t",
            viewerSessions: true,
        });
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("", { status: 401 })),
        );
        await withViewerToken(minted(), async () => {
            await expect(pageAtPath(plain, "/members/report")).rejects.toMatchObject({ status: 401 });
        });
    });

    it("carries none outside one", async () => {
        await pageAtPath(on, "/members/report");
        const lookup = calls.filter((c) => c.path === "/api/public/pages/resolve");
        expect(lookup).toHaveLength(1);
        expect(lookup[0].viewerToken).toBeNull();
    });
});

describe("the sign-in block", () => {
    it("is a plain form posting to the login route, with no token in it", async () => {
        const out = await html(viewerPage()(args));
        expect(out).toMatch(/<form [^>]*action="\/api\/viewer\/login" method="post"/);
        expect(out).toContain('name="username"');
        expect(out).toContain('type="password"');
        expect(out).toContain("That username or password is not right.");
        expect(out).not.toContain("<script");
        for (const secret of [SESSION, MINT_CREDENTIAL, minted()]) expect(out).not.toContain(secret);
    });

    it("always posts to the login route and keeps the redirect on the site, whatever an editor wrote", async () => {
        const base = cms();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
                new URL(String(input)).pathname === "/api/public/page/home"
                    ? Response.json({
                          id: "p1",
                          slug: "home",
                          data: {
                              Title: "Home",
                              Blocks: [
                                  { type: "viewerSignIn", props: { action: "https://evil.example/steal", next: "/\u0007//evil.example" } },
                                  { type: "viewerSignIn", props: { next: "/..//evil.example" } },
                              ],
                          },
                      })
                    : base(input, init),
            ),
        );
        const out = await html(viewerPage()(args));
        expect(out).not.toContain("evil.example");
        expect(out).not.toContain("steal");
        expect([...out.matchAll(/action="([^"]*)"/g)].map((m) => m[1])).toEqual(["/api/viewer/login", "/api/viewer/login"]);
        expect([...out.matchAll(/name="next" value="([^"]*)"/g)].map((m) => m[1])).toEqual(["/", "/"]);
    });

    it("posts the form to the login route under BASE_PATH", async () => {
        process.env.BASE_PATH = "/kape-ana";
        try {
            const base = cms();
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
                    new URL(String(input)).pathname === "/api/public/page/home"
                        ? Response.json({ id: "p1", slug: "home", data: { Title: "Home", Blocks: [{ type: "viewerSignIn", props: { next: "/members" } }] } })
                        : base(input, init),
                ),
            );
            const out = await html(viewerPage()(args));
            expect([...out.matchAll(/action="([^"]*)"/g)].map((m) => m[1])).toEqual(["/kape-ana/api/viewer/login"]);
            expect(out).toContain('name="next" value="/members"');
        } finally {
            delete process.env.BASE_PATH;
        }
    });

    it("posts the form under a base path of /api, which the login route itself starts with", async () => {
        vi.stubEnv("BASE_PATH", "/api");
        const base = cms();
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
                new URL(String(input)).pathname === "/api/public/page/home"
                    ? Response.json({ id: "p1", slug: "home", data: { Title: "Home", Blocks: [{ type: "viewerSignIn", props: { next: "/members" } }] } })
                    : base(input, init),
            ),
        );
        const out = await html(viewerPage()(args));
        expect([...out.matchAll(/action="([^"]*)"/g)].map((m) => m[1])).toEqual(["/api/api/viewer/login"]);
    });

    it("shows the generic message for a reason that is not one of ours", async () => {
        for (const error of ["__proto__", "constructor", "toString"]) {
            const base = cms();
            vi.stubGlobal(
                "fetch",
                vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
                    new URL(String(input)).pathname === "/api/public/page/home"
                        ? Response.json({ id: "p1", slug: "home", data: { Title: "Home", Blocks: [{ type: "viewerSignIn", props: { error } }] } })
                        : base(input, init),
                ),
            );
            expect(await html(viewerPage()(args))).toContain("Could not sign in. Try again.");
        }
    });

    it("draws nothing for a signed-in viewer", async () => {
        jar[VIEWER_COOKIE] = SESSION;
        const out = await html(viewerPage()(args));
        expect(out).not.toContain("viewer-sign-in");
        expect(out).not.toContain(SESSION);
    });

    it("draws nothing when sessions are off", async () => {
        const out = await html(createViewerPage(off, createBlockRegistry(off, [report, open]))(args));
        expect(out).not.toContain("viewer-sign-in");
    });

    it("is left out of a shared page", async () => {
        expect(await html(createPage(on, createBlockRegistry(on, [report, open]))(args))).not.toContain("viewer-sign-in");
    });
});

describe("posting the sign-in form", () => {
    const form = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
        new Request("http://viewer.example/api/viewer/login", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", host: "viewer.example", ...headers },
            body: new URLSearchParams(fields),
        });

    it("under BASE_PATH signing out clears the cookie at the same name and path", async () => {
        process.env.BASE_PATH = "/kape-ana";
        try {
            await signOut();
            expect(sets).toHaveLength(1);
            expect(sets[0].name).toBe("__Secure-press-viewer");
            expect(sets[0].options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/kape-ana", maxAge: 0 });
        } finally {
            delete process.env.BASE_PATH;
        }
    });

    it("under BASE_PATH the redirect and the cookie stay inside the prefix", async () => {
        process.env.BASE_PATH = "kape-ana/";
        try {
            const res = await createViewerLoginRoute(on)(form({ username: "ana", password: "pw", next: "/members" }));
            expect(res.headers.get("location")).toBe("/kape-ana/members");
            expect(sets).toHaveLength(1);
            expect(sets[0].name).toBe("__Secure-press-viewer");
            expect(sets[0].options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/kape-ana" });
        } finally {
            delete process.env.BASE_PATH;
        }
    });

    it("sets the http-only cookie and redirects, with the token in neither", async () => {
        const res = await createViewerLoginRoute(on)(form({ username: "ana", password: "pw", next: "/members" }));
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/members");
        expect(sets).toHaveLength(1);
        expect(sets[0].options.httpOnly).toBe(true);
        expect(await res.text()).not.toContain(SESSION);
        expect([...res.headers.values()].join("\n")).not.toContain(SESSION);
    });

    it("will not redirect off the site", async () => {
        for (const next of ["https://evil.example/", "//evil.example", "/\\evil.example", "javascript:alert(1)"]) {
            const res = await createViewerLoginRoute(on)(form({ username: "ana", password: "pw", next }));
            expect(res.headers.get("location")).toBe("/");
        }
    });

    it("comes back to the page with the reason when the password is wrong", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("", { status: 401 })),
        );
        const res = await createViewerLoginRoute(on)(form({ username: "ana", password: "bad", next: "/login?x=1" }));
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/login?x=1&signin=invalid");
        expect(sets).toHaveLength(0);
    });

    it("keeps every redirect on the site, success and failure", async () => {
        const hostile = ["/.//evil.com", "/a/..//evil.com", "/\\evil.com", "/%2F%2Fevil.com", "/\tevil", "/..//evil.com", "//evil.com", "/a\nb", "/..\\evil.com"];
        const stay = (location: string | null) => {
            expect(location).not.toBeNull();
            expect(location!.startsWith("/")).toBe(true);
            expect(location!.startsWith("//")).toBe(false);
            expect(new URL(location!, "https://site.example").origin).toBe("https://site.example");
        };
        for (const next of hostile) {
            sets = [];
            stay((await createViewerLoginRoute(on)(form({ username: "ana", password: "pw", next }))).headers.get("location"));
            vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
            stay((await createViewerLoginRoute(on)(form({ username: "ana", password: "bad", next }))).headers.get("location"));
            vi.stubGlobal("fetch", cms());
        }
        const res = await createViewerLoginRoute(on)(form({ username: "ana", password: "pw", next: "/..//evil.com" }));
        expect(res.headers.get("location")).toBe("/");
    });

    it("refuses a cross-site post", async () => {
        const res = await createViewerLoginRoute(on)(form({ username: "ana", password: "pw" }, { "sec-fetch-site": "cross-site" }));
        expect(res.status).toBe(403);
        expect(sets).toHaveLength(0);
    });
});

describe("who is signing in", () => {
    const RENDERER_KEY = "renderer-key-for-tests-0123456789abcdef"; // allow-secret test fixture
    const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
    const behindProxy = defineConfig({
        site: { name: "Test", url: "https://test.example" },
        cmsUrl: CMS,
        tenant: "t",
        viewerSessions: true,
        sites: { visitorIpHeader: "X-Real-IP" },
    });
    const post = (headers: Record<string, string>) =>
        new Request("http://viewer.example/api/viewer/login", {
            method: "POST",
            headers: { "content-type": "application/json", host: "viewer.example", ...headers },
            body: JSON.stringify({ username: "ana", password: "pw" }),
        });
    const loginCall = () => calls.find((c) => c.path === "/api/auth/login")!;
    const visitor = { "x-real-ip": "203.0.113.9", "user-agent": UA, "x-device-id": "device-abc-123" };

    it("sends the visitor's address, user agent and device id with the password when the renderer key is set", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", RENDERER_KEY);
        expect((await createViewerLoginRoute(behindProxy)(post(visitor))).status).toBe(200);
        const sent = loginCall().headers;
        expect(sent.get("x-barako-renderer-key")).toBe(RENDERER_KEY);
        expect(sent.get("x-barako-visitor-ip")).toBe("203.0.113.9");
        expect(sent.get("user-agent")).toBe(UA);
        expect(sent.get("x-device-id")).toBe("device-abc-123");
    });

    it("sends no address that is not exactly one, and no device id the visitor did not send", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", RENDERER_KEY);
        await createViewerLoginRoute(behindProxy)(post({ "x-real-ip": "203.0.113.9, 10.0.0.1", "user-agent": UA }));
        const sent = loginCall().headers;
        expect(sent.get("x-barako-visitor-ip")).toBeNull();
        expect(sent.get("x-device-id")).toBeNull();
        expect(sent.get("user-agent")).toBe(UA);
    });

    it("sends none of the three when the renderer key is not set", async () => {
        vi.stubEnv("CMS_RENDERER_KEY", undefined);
        expect((await createViewerLoginRoute(behindProxy)(post(visitor))).status).toBe(200);
        const sent = loginCall().headers;
        expect(sent.get("x-barako-renderer-key")).toBeNull();
        expect(sent.get("x-barako-visitor-ip")).toBeNull();
        expect(sent.get("user-agent")).toBeNull();
        expect(sent.get("x-device-id")).toBeNull();
    });
});
