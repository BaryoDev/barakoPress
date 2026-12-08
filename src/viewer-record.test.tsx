import type { ReactNode } from "react";
import { prerender } from "react-dom/static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The operator desk, second slice (#7): a recordPanel shows one entry as the signed-in viewer, and a
 * transitionButton moves it through its workflow with that viewer's token, never a server key.
 */

const ANA_TOKEN = "eyJhbGciOiJIUzI1NiJ9.ana-session-token.signaturepart";
const BEN_TOKEN = "eyJhbGciOiJIUzI1NiJ9.ben-session-token.signaturepart";

// React's `cache` only memoizes inside a server request. This stands in for one request per test.
const memos = vi.hoisted(() => [] as Map<string, unknown>[]);
vi.mock("react", async (original) => {
    const real = await original<typeof import("react")>();
    const cache = <A extends unknown[], R>(fn: (...args: A) => R) => {
        const seen = new Map<string, unknown>();
        memos.push(seen);
        const ids = new Map<unknown, number>();
        const keyOf = (args: A) => args.map((a) => (typeof a === "object" && a !== null ? `o${ids.get(a) ?? ids.set(a, ids.size).get(a)}` : `p${String(a)}`)).join("|");
        return (...args: A): R => {
            const key = keyOf(args);
            if (!seen.has(key)) seen.set(key, fn(...args));
            return seen.get(key) as R;
        };
    };
    return { ...real, cache, default: { ...real, cache } };
});

let jar: Record<string, string> = {};
vi.mock("next/headers", () => ({
    headers: async () => new Headers({ host: "desk.example" }),
    cookies: async () => ({
        get: (name: string) => (name in jar ? { name, value: jar[name] } : undefined),
        set: () => {},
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
vi.mock("next/og", () => ({ ImageResponse: class { constructor() { return new Response("png"); } } }));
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
const { VIEWER_COOKIE } = await import("./viewer.js");
const { cookieName } = await import("./base-path.js");
const { createPage, createViewerPage } = await import("./screens/page.js");
const { createViewerTransitionRoute } = await import("./routes/viewer-transition.js");

const CMS = "https://cms.test";
const SERVER_KEY = "server-renderer-key-must-not-travel";
const ID = "3f2c1b8e-5a4d-4c7e-9b1a-2d6e8f0a1b2c";
const config = defineConfig({
    site: { name: "Test", url: "https://test.example" },
    cmsUrl: CMS,
    tenant: "t",
    viewerSessions: true,
    collections: { requests: { type: "catering-request", fields: { title: "Name" } } },
});

const DAN_TOKEN = "eyJhbGciOiJIUzI1NiJ9.dan-session-token.signaturepart";
const ACCOUNTS: Record<string, { username: string; roles: string[]; tenant?: string }> = {
    [ANA_TOKEN]: { username: "ana", roles: ["Front of house"] },
    [BEN_TOKEN]: { username: "ben", roles: ["Owner"] },
    // Signed in to another tenant than the one this site is pinned to.
    [DAN_TOKEN]: { username: "dan", roles: ["Owner"], tenant: "other" },
};

// What each token may read of the same entry. The CMS applies the account's field rules.
const FIELDS: Record<string, Record<string, unknown>> = {
    [ANA_TOKEN]: { Name: "Wedding lunch", Guests: 40 },
    [BEN_TOKEN]: { Name: "Wedding lunch", Guests: 40, Budget: "12000", Margin: "30%" },
    [DAN_TOKEN]: { Name: "Wedding lunch", Guests: 40, Budget: "12000" },
};

interface Call {
    method: string;
    path: string;
    auth: string | null;
    body: string | null;
}
let calls: Call[] = [];
let state = "Pending";
let putStatus = 200;
let typeName = "catering-request";
let returnId = ID;
let pages: Record<string, { id: string; slug: string; data: Record<string, unknown> }> = {};

function cms() {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const method = init?.method ?? "GET";
        calls.push({ method, path: url.pathname + url.search, auth: headers.get("authorization"), body: typeof init?.body === "string" ? init.body : null });
        const token = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
        if (url.pathname === "/api/me") {
            const who = ACCOUNTS[token];
            return who
                ? Response.json({ userId: `u-${who.username}`, username: who.username, tenant: who.tenant ?? "t", roles: who.roles.map((name) => ({ id: name, name })), capabilities: [] })
                : new Response("", { status: 401 });
        }
        if (url.pathname === `/api/contents/${ID}/status` && method === "PUT") {
            if (!ACCOUNTS[token]) return new Response("", { status: 401 });
            if (putStatus === 200) state = JSON.parse(String(init?.body)).transition === "Approve" ? "Approved" : "Declined";
            return new Response("{}", { status: putStatus });
        }
        if (url.pathname === `/api/contents/${ID}`) {
            if (!ACCOUNTS[token]) return new Response("", { status: 401 });
            return Response.json({ id: returnId, contentType: typeName, data: FIELDS[token], status: 0, lifecycleState: state });
        }
        if (url.pathname === "/api/public/pages/navigation") return Response.json({ contract: 2, truncated: false, items: [] });
        if (url.pathname === "/api/public/post") return Response.json({ items: [], page: 1, pageSize: 20, totalItems: 0, totalPages: 0, hasNextPage: false });
        if (url.pathname === "/api/public/page") {
            const items = Object.values(pages);
            return Response.json({ items, page: 1, pageSize: 100, totalItems: items.length, totalPages: 1, hasNextPage: false });
        }
        if (url.pathname === "/api/public/pages/resolve") {
            const entry = pages[(url.searchParams.get("path") ?? "").replace(/^\//, "")];
            return entry ? Response.json({ contract: 2, path: `/${entry.slug}`, entry, breadcrumbs: [] }) : new Response("", { status: 404 });
        }
        const page = url.pathname.match(/^\/api\/public\/page\/(.+)$/);
        if (page && pages[page[1]]) return Response.json(pages[page[1]]);
        return new Response("", { status: 404 });
    });
}

beforeEach(() => {
    forgetCachedReads();
    jar = {};
    calls = [];
    pages = {};
    state = "Pending";
    putStatus = 200;
    typeName = "catering-request";
    returnId = ID;
    for (const m of memos) m.clear();
    vi.stubGlobal("fetch", cms());
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

const html = async (page: Promise<ReactNode> | ReactNode) => new Response((await prerender(await page)).prelude).text();
const at = (slug: string, query: Record<string, string> = {}) => ({ params: Promise.resolve({ slug }), searchParams: Promise.resolve(query) });
const entryCalls = () => calls.filter((c) => c.path.startsWith("/api/contents"));

const panel = (props: Record<string, unknown> = {}) => ({
    type: "recordPanel",
    props: { collection: "requests", empty: "Pick a request", ...props },
});
const approve = { type: "transitionButton", props: { collection: "requests", label: "Approve", transition: "Approve", next: "/desk" } };

function addPage(slug: string, blocks: unknown[]) {
    pages[slug] = { id: `p-${slug}`, slug, data: { Title: "Desk", Slug: slug, Blocks: blocks } };
}

const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
    new Request("http://desk.example/api/viewer/transition", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", host: "desk.example", ...headers },
        body: new URLSearchParams(fields).toString(),
    });
const form = (extra: Record<string, string> = {}) => ({ record: ID, transition: "Approve", collection: "requests", next: "/desk", ...extra });
const route = createViewerTransitionRoute(config);

describe("a record panel", () => {
    it("sends each viewer's own token and shows what the CMS returns for it", async () => {
        addPage("desk", [panel({ fields: [{ field: "Name", label: "Event" }, { field: "Budget", label: "Budget" }] })]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const ana = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(ana).toContain("Wedding lunch");
        expect(ana).not.toContain("12000");
        jar[VIEWER_COOKIE] = BEN_TOKEN;
        forgetCachedReads();
        const ben = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(ben).toContain("12000");
        expect(entryCalls().map((c) => c.auth)).toEqual([`Bearer ${ANA_TOKEN}`, `Bearer ${BEN_TOKEN}`]);
    });

    it("reads nothing with no viewer", async () => {
        addPage("desk", [panel()]);
        const out = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(out).toContain("Pick a request");
        expect(entryCalls()).toHaveLength(0);
    });

    it("reads nothing for a bad id shape", async () => {
        addPage("desk", [panel()]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        for (const bad of ["../x", "12", `${ID}/status`, "a b"]) {
            const out = await html(createViewerPage(config)(at("desk", { record: bad })));
            expect(out).toContain("Pick a request");
        }
        expect(entryCalls()).toHaveLength(0);
    });

    it("draws empty and reads nothing on the shared route", async () => {
        addPage("desk", [panel()]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const out = await html(createPage(config)(at("desk", { record: ID })));
        expect(out).not.toContain("Wedding lunch");
        expect(entryCalls()).toHaveLength(0);
    });

    it("reads nothing for a viewer of another tenant", async () => {
        addPage("desk", [panel()]);
        jar[VIEWER_COOKIE] = DAN_TOKEN;
        const out = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(out).toContain("Pick a request");
        expect(out).not.toContain("Wedding lunch");
        expect(entryCalls()).toHaveLength(0);
    });

    it("draws empty for an entry of another content type", async () => {
        addPage("desk", [panel()]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        typeName = "invoice";
        const out = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(out).toContain("Pick a request");
        expect(out).not.toContain("Wedding lunch");
    });

    it("draws an entry whose type name differs from the collection's only in case", async () => {
        addPage("desk", [panel()]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        typeName = "Catering-Request";
        expect(await html(createViewerPage(config)(at("desk", { record: ID })))).toContain("Wedding lunch");
    });

    it("draws empty when the CMS answers with another entry's id", async () => {
        addPage("desk", [panel()]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        returnId = "00000000-0000-4000-8000-000000000000";
        const out = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(out).toContain("Pick a request");
        expect(out).not.toContain("Wedding lunch");
    });

    it("draws no form for a reason field name it may not use", async () => {
        addPage("desk", [{ type: "transitionButton", props: { ...approve.props, requireReason: true, reasonField: "a b" } }]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        expect(await html(createViewerPage(config)(at("desk", { record: ID })))).not.toContain("transition-button");
    });

    it("names the reason field Reason when the button does not say, since the core takes PascalCase names only", async () => {
        addPage("desk", [{ type: "transitionButton", props: { ...approve.props, requireReason: true } }]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        expect(await html(createViewerPage(config)(at("desk", { record: ID })))).toContain('name="reasonField" value="Reason"');
    });

    it("asks the CMS who the viewer is once for a panel and two buttons", async () => {
        addPage("desk", [panel(), approve, { ...approve, props: { ...approve.props, label: "Decline", transition: "Decline" } }]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const out = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(out.match(/data-press="transition-button"/g)).toHaveLength(2);
        expect(calls.filter((c) => c.path === "/api/me")).toHaveLength(1);
    });

    it("shows the entry's status", async () => {
        addPage("desk", [panel()]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const out = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(out).toContain("Pending");
    });

    it("draws nothing for an unknown result key", async () => {
        addPage("desk", [panel()]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const out = await html(createViewerPage(config)(at("desk", { record: ID, result: "<b>hacked</b>" })));
        expect(out).not.toContain("hacked");
        expect(out).not.toContain("The decision was recorded.");
    });

    describe("the form action", () => {
        const actionOf = async () => {
            addPage("desk", [panel(), approve]);
            // Under a base path the viewer cookie is read under its prefixed name, so set it under the name the code reads.
            jar[cookieName(VIEWER_COOKIE)] = ANA_TOKEN;
            const out = await html(createViewerPage(config)(at("desk", { record: ID })));
            // React writes a form's own attributes (data-press, style) before its action and method, so find the
            // opening tag first and read the action out of it, whatever the order.
            const tags = [...out.matchAll(/<form\b[^>]*\bdata-press="transition-button"[^>]*>/g)].map((m) => m[0]);
            expect(tags).toHaveLength(1);
            return tags.map((tag) => /\baction="([^"]*)"/.exec(tag)?.[1]);
        };

        it("posts to the transition route at the root", async () => {
            expect(await actionOf()).toEqual(["/api/viewer/transition"]);
        });

        it("posts under the base path", async () => {
            vi.stubEnv("BASE_PATH", "/kape-ana");
            expect(await actionOf()).toEqual(["/kape-ana/api/viewer/transition"]);
        });

        it("posts under a base path of /api, which the route itself starts with", async () => {
            vi.stubEnv("BASE_PATH", "/api");
            expect(await actionOf()).toEqual(["/api/api/viewer/transition"]);
        });
    });

    it("never puts the token in the page", async () => {
        addPage("desk", [panel(), approve]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const out = await html(createViewerPage(config)(at("desk", { record: ID })));
        expect(out).toContain("/api/viewer/transition");
        expect(out).not.toContain(ANA_TOKEN);
        expect(out).not.toContain(SERVER_KEY);
    });
});

describe("the transition route", () => {
    it("refuses a cross-origin POST", async () => {
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const res = await route(post(form(), { origin: "https://evil.example" }));
        expect(res.status).toBe(403);
        expect(entryCalls()).toHaveLength(0);
    });

    it("refuses Decline without a reason", async () => {
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const res = await route(post(form({ transition: "Decline", reasonRequired: "1", reasonField: "Reason", reason: "  " })));
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toContain("result=reason");
        expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    });

    it("sends the viewer's token, not a server key, to the core transition endpoint", async () => {
        vi.stubEnv("BARAKO_RENDERER_KEY", SERVER_KEY);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const res = await route(post(form({ transition: "Decline", reasonRequired: "1", reasonField: "Reason", reason: "Too many guests" })));
        const put = calls.find((c) => c.method === "PUT");
        expect(put?.path).toBe(`/api/contents/${ID}/status`);
        expect(put?.auth).toBe(`Bearer ${ANA_TOKEN}`);
        expect(JSON.parse(put?.body ?? "{}")).toEqual({ transition: "Decline", data: { Reason: "Too many guests" } });
        expect(res.headers.get("location")).toBe(`/desk?record=${ID}&result=done`);
        expect(String(res.headers.get("location"))).not.toContain(ANA_TOKEN);
    });

    it("sends the reason under Reason when the form names no field", async () => {
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        await route(post(form({ transition: "Decline", reasonRequired: "1", reason: "Too many guests" })));
        const put = calls.find((c) => c.method === "PUT");
        expect(JSON.parse(put?.body ?? "{}")).toEqual({ transition: "Decline", data: { Reason: "Too many guests" } });
    });

    it("answers forbidden when there is no viewer, with no CMS call", async () => {
        const res = await route(post(form()));
        expect(res.headers.get("location")).toContain("result=forbidden");
        expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    });

    it("answers forbidden for a viewer of another tenant, with no PUT", async () => {
        jar[VIEWER_COOKIE] = DAN_TOKEN;
        const res = await route(post(form()));
        expect(res.headers.get("location")).toContain("result=forbidden");
        expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    });

    it("refuses a reason field name it may not use, with no PUT", async () => {
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const res = await route(post(form({ reason: "Too many", reasonField: "a b" })));
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toContain("result=invalid");
        expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    });

    it("refuses a chunked body past the size cap", async () => {
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const big = new ReadableStream<Uint8Array>({
            start(c) {
                for (let i = 0; i < 4; i++) c.enqueue(new TextEncoder().encode(`x=${"a".repeat(4000)}&`));
                c.close();
            },
        });
        const req = new Request("http://desk.example/api/viewer/transition", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", host: "desk.example" },
            body: big,
            duplex: "half",
        } as RequestInit);
        expect((await route(req)).status).toBe(400);
        expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    });

    it("maps a refusal from the core to a fixed key", async () => {
        putStatus = 403;
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const res = await route(post(form()));
        expect(res.headers.get("location")).toContain("result=forbidden");
    });

    it("is a 404 unless sessions are on", async () => {
        const off = createViewerTransitionRoute(defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl: CMS, tenant: "t" }));
        expect((await off(post(form()))).status).toBe(404);
    });
});

describe("after a decision", () => {
    it("shows the new status and the result message", async () => {
        addPage("desk", [panel(), approve]);
        jar[VIEWER_COOKIE] = ANA_TOKEN;
        const res = await route(post(form()));
        const loc = new URL(String(res.headers.get("location")), "http://desk.example");
        const out = await html(createViewerPage(config)(at("desk", Object.fromEntries(loc.searchParams))));
        expect(out).toContain("Approved");
        expect(out).toContain("The decision was recorded.");
    });
});
