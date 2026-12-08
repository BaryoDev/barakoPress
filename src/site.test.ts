import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The request is whatever the test says it is. `headers()` throwing when nothing set it is the
 * assertion that a build-time site never reads the request at all.
 */
let requestHeaders: Headers | null = null;
vi.mock("next/headers", () => ({
    headers: async () => {
        if (!requestHeaders) throw new Error("headers() was read");
        return requestHeaders;
    },
}));
vi.mock("next/navigation", () => ({
    notFound: () => {
        throw Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    },
}));

const { defineConfig } = await import("./config.js");
const { listPosts } = await import("./cms.js");
const { forgetCachedReads, tenantForHost } = await import("./delivery.js");
const { applySiteSettings, normaliseHost, resolveSite, siteConfig, siteFromRoute, tenantFromHeaders } = await import("./site.js");
const { createFeed } = await import("./routes/feed.js");
const { createSitemap } = await import("./routes/sitemap.js");
const { createRobots } = await import("./routes/robots.js");
const { DEFAULT_THEME, forgetThemeWarnings, themeVariablesCss } = await import("./theme.js");
const { variantScript } = await import("./screens/theme-variants.js");

const CMS = "http://cms.test";

/* A CMS with two tenants on two domains, each with its own settings and its own posts. */
const TENANTS: Record<string, { host: string; settings: Record<string, unknown>; post: string }> = {
    rckoronadal: {
        host: "rckoronadal.org",
        settings: {
            Name: "Rotary Club of Koronadal",
            Url: "https://rckoronadal.org",
            Locale: "en-PH",
            Colors: { accent: "#17458F", royalBlue: "#17458F" },
            Fonts: { heading: "Zilla Slab" },
        },
        post: "club-news",
    },
    baryo: {
        host: "baryo.dev",
        settings: {
            Name: "BaryoDev",
            Url: "https://baryo.dev",
            // A JSON field saved as text, which is how some editors send it.
            Colors: JSON.stringify({ accent: "#1A6B41" }),
            Fonts: { heading: "Sora" },
        },
        post: "shipping-notes",
    },
};

type Call = { url: string; tenant: string | null; tags: string[] };

/*
 * A CMS in Multi mode. `paused` is a tenant barakoCMS 5.0 no longer serves (#894): its host answers
 * 404, and every delivery read answers 404 with the plain text body a tenant nobody registered gets.
 * `unset` is a served tenant with no settings type, whose settings read is an endpoint's empty 404 and
 * which renders with the configured identity (#14).
 */
function cms(options: { down?: boolean; paused?: string[]; unset?: string[] } = {}) {
    const calls: Call[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit & { next?: { tags?: string[] } }) => {
        const url = new URL(String(input));
        const tenant = new Headers(init?.headers).get("x-tenant");
        calls.push({ url: url.pathname + url.search, tenant, tags: init?.next?.tags ?? [] });
        if (options.down) throw new Error("ECONNREFUSED");

        const byHost = url.pathname.match(/^\/api\/tenants\/by-host\/(.+)$/);
        if (byHost) {
            const entry = Object.entries(TENANTS).find(([, t]) => t.host === decodeURIComponent(byHost[1]));
            const live = entry && !options.paused?.includes(entry[0]);
            return live ? Response.json({ handle: entry[0] }) : new Response("", { status: 404 });
        }

        const t = tenant && !options.paused?.includes(tenant) ? TENANTS[tenant] : undefined;
        if (!t) return new Response("This deployment serves registered tenants only.", { status: 404 });
        if (url.pathname === "/api/public/site" && options.unset?.includes(tenant!)) return new Response("", { status: 404 });
        const page = (items: unknown[]) =>
            Response.json({ items, page: 1, pageSize: 20, totalItems: items.length, totalPages: 1, hasNextPage: false });
        if (url.pathname === "/api/public/site") return page([{ id: "s", data: t.settings }]);
        if (url.pathname === "/api/public/post")
            return page([{ id: t.post, slug: t.post, data: { Title: `${t.settings.Name} post`, Slug: t.post, Body: "x" } }]);
        return new Response("", { status: 404 });
    });
    return { calls, fetchMock };
}

const requestTime = () => defineConfig({ sites: {}, cmsUrl: CMS });

function onHost(host: string, extra: Record<string, string> = {}) {
    requestHeaders = new Headers({ host, ...extra });
}

beforeEach(() => {
    forgetCachedReads();
    requestHeaders = null;
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe("a build-time site", () => {
    const buildTime = defineConfig({
        site: { name: "barakoCMS", tagline: "Notes", url: "https://barakocms.com" },
        routes: { post: "/blog", author: undefined, category: undefined },
        cmsUrl: CMS,
    });

    it("builds the same config it always did", () => {
        expect(buildTime.sites).toBeUndefined();
        expect("sites" in buildTime).toBe(false);
        expect(buildTime.site).toEqual({ name: "barakoCMS", tagline: "Notes", url: "https://barakocms.com" });
        expect(buildTime.theme).toEqual(DEFAULT_THEME);
        expect(buildTime.cacheTag).toBe("cms");
    });

    it("resolves to its own config without reading the request or the CMS", async () => {
        const { calls, fetchMock } = cms();
        vi.stubGlobal("fetch", fetchMock);

        // requestHeaders is null, so reading the request would throw.
        await expect(siteConfig(buildTime)).resolves.toBe(buildTime);
        expect(calls).toHaveLength(0);
    });

    it("renders feed, sitemap and robots from press.config.ts identity with the one configured tag", async () => {
        const { calls, fetchMock } = cms();
        vi.stubGlobal("fetch", fetchMock);
        // A build-time site on a multi-tenant CMS names its tenant with CMS_TENANT, as it always could.
        const pinned = { ...buildTime, tenant: "baryo" };

        const feed = await (await createFeed(pinned)()).text();
        const sitemap = await createSitemap(pinned)();
        const robots = await createRobots(pinned)();

        expect(feed).toContain("<title>barakoCMS</title>");
        expect(feed).toContain("https://barakocms.com/blog/shipping-notes");
        expect(sitemap[0].url).toBe("https://barakocms.com");
        expect(robots.sitemap).toBe("https://barakocms.com/sitemap.xml");

        // The two list reads, and the post type's description, asked once: this CMS answers 404 for it.
        expect(calls).toHaveLength(3);
        for (const call of calls) {
            expect(call.url.startsWith("/api/public/post") || call.url === "/api/public/types/post/description").toBe(true);
            // The configured tag, and the type's, which is what a purge naming the type drops (#56).
            expect(call.tags).toEqual(["cms", "cms:type:post"]);
        }
    });
});

describe("normaliseHost", () => {
    it("lowercases and drops the port and a trailing dot", () => {
        expect(normaliseHost("BaryO.dev:443")).toBe("baryo.dev");
        expect(normaliseHost("baryo.dev.")).toBe("baryo.dev");
    });

    it("refuses anything that is not a DNS name", () => {
        for (const bad of ["", "a/b", "../x", "[::1]:3000", "a..b", "x".repeat(254), "exa mple.com"]) {
            expect(normaliseHost(bad)).toBeNull();
        }
    });
});

describe("resolving the tenant", () => {
    it("finds each tenant by its own host", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = requestTime();

        expect(await tenantFromHeaders(config, new Headers({ host: "rckoronadal.org" }))).toEqual({
            tenant: "rckoronadal",
            host: "rckoronadal.org",
        });
        expect((await tenantFromHeaders(config, new Headers({ host: "baryo.dev" })))?.tenant).toBe("baryo");
    });

    it("gives a host with no tenant nothing, and the page a 404", async () => {
        const { calls, fetchMock } = cms();
        vi.stubGlobal("fetch", fetchMock);
        vi.stubEnv("CMS_DEFAULT_TENANT", "");

        expect(await tenantFromHeaders(requestTime(), new Headers({ host: "unknown.example" }))).toBeNull();
        onHost("unknown.example");
        await expect(siteConfig(requestTime())).rejects.toThrow("NEXT_NOT_FOUND");
        // No settings or content read happened for a request that belongs to nobody.
        expect(calls.filter((c) => !c.url.startsWith("/api/tenants/by-host/"))).toHaveLength(0);
    });

    it("gives the feed for a host with no tenant a 404", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        onHost("unknown.example");

        const res = await createFeed(requestTime())();
        expect(res.status).toBe(404);
    });

    it("sends a host with no tenant to the configured default", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = defineConfig({ sites: { defaultTenant: "baryo" }, cmsUrl: CMS });

        expect((await tenantFromHeaders(config, new Headers({ host: "unknown.example" })))?.tenant).toBe("baryo");
    });

    it("reads the default from CMS_DEFAULT_TENANT at request time", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = requestTime();
        vi.stubEnv("CMS_DEFAULT_TENANT", "baryo");

        expect((await tenantFromHeaders(config, new Headers({ host: "unknown.example" })))?.tenant).toBe("baryo");
    });

    it("never takes a tenant from a request header the operator did not name", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const forged = new Headers({
            host: "unknown.example",
            "x-tenant": "baryo",
            "x-forwarded-host": "baryo.dev",
            "x-press-tenant": "baryo",
        });

        expect(await tenantFromHeaders(requestTime(), forged)).toBeNull();
    });

    it("takes the tenant from a header only when one is configured", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = defineConfig({ sites: { tenantHeader: "X-Press-Tenant" }, cmsUrl: CMS });

        expect(
            (await tenantFromHeaders(config, new Headers({ host: "unknown.example", "x-press-tenant": "baryo" })))?.tenant,
        ).toBe("baryo");
        // A value that is not a handle is ignored rather than sent to the CMS.
        expect(
            await tenantFromHeaders(config, new Headers({ host: "unknown.example", "x-press-tenant": "../admin" })),
        ).toBeNull();
    });

    it("reads the host from a forwarded header only when one is configured", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = defineConfig({ sites: { hostHeader: "X-Forwarded-Host" }, cmsUrl: CMS });

        expect(
            (await tenantFromHeaders(config, new Headers({ host: "internal:3000", "x-forwarded-host": "baryo.dev" })))
                ?.tenant,
        ).toBe("baryo");
    });

    it("pins every host to CMS_TENANT without a lookup", async () => {
        const { calls, fetchMock } = cms();
        vi.stubGlobal("fetch", fetchMock);
        const config = defineConfig({ sites: {}, tenant: "rckoronadal", cmsUrl: CMS });

        expect((await tenantFromHeaders(config, new Headers({ host: "baryo.dev" })))?.tenant).toBe("rckoronadal");
        expect(calls).toHaveLength(0);
    });

    it("keeps resolving a known host while the CMS is down", async () => {
        const up = cms();
        vi.stubGlobal("fetch", up.fetchMock);
        const config = requestTime();
        await tenantFromHeaders(config, new Headers({ host: "baryo.dev" }));

        vi.stubGlobal("fetch", cms({ down: true }).fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);

        expect((await tenantFromHeaders(config, new Headers({ host: "baryo.dev" })))?.tenant).toBe("baryo");
        await expect(tenantFromHeaders(config, new Headers({ host: "rckoronadal.org" }))).rejects.toThrow("ECONNREFUSED");
    });
});

describe("one build serving two sites", () => {
    it("renders two hosts with two names, palettes, fonts and locales", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = requestTime();

        const rotary = await resolveSite(config, new Headers({ host: "rckoronadal.org" }));
        const baryo = await resolveSite(config, new Headers({ host: "baryo.dev" }));

        expect(rotary?.site.name).toBe("Rotary Club of Koronadal");
        expect(baryo?.site.name).toBe("BaryoDev");
        expect(rotary?.theme.colors.accent).toBe("#17458F");
        expect(baryo?.theme.colors.accent).toBe("#1A6B41");
        expect(rotary?.theme.fonts.heading.startsWith("'Zilla Slab',")).toBe(true);
        expect(baryo?.theme.fonts.heading.startsWith("'Sora',")).toBe(true);
        expect(rotary?.locale).toBe("en-PH");
        expect(baryo?.locale).toBe("en-GB");
        // The palette slots not set stay at the configured theme, not blank.
        expect(rotary?.theme.colors.ink).toBe(DEFAULT_THEME.colors.ink);
    });

    it("renders feed, sitemap and robots for the tenant the host resolved to", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = requestTime();

        onHost("baryo.dev");
        const feed = await (await createFeed(config)()).text();
        const sitemap = await createSitemap(config)();
        const robots = await createRobots(config)();

        expect(feed).toContain("<title>BaryoDev</title>");
        expect(feed).toContain("https://baryo.dev/blog/shipping-notes");
        expect(feed).not.toContain("club-news");
        expect(sitemap.map((e) => e.url)).toEqual(["https://baryo.dev", "https://baryo.dev/blog/shipping-notes"]);
        expect(robots.sitemap).toBe("https://baryo.dev/sitemap.xml");

        onHost("rckoronadal.org");
        const other = await (await createFeed(config)()).text();
        expect(other).toContain("<title>Rotary Club of Koronadal</title>");
        expect(other).not.toContain("shipping-notes");
    });

    it("puts the tenant in the header and the cache tag of every read", async () => {
        const { calls, fetchMock } = cms();
        vi.stubGlobal("fetch", fetchMock);
        const config = requestTime();

        const a = await resolveSite(config, new Headers({ host: "rckoronadal.org" }));
        const b = await resolveSite(config, new Headers({ host: "baryo.dev" }));
        await listPosts(a!);
        await listPosts(b!);

        // For each tenant its settings, a list and the type description, each carrying the tenant.
        const reads = calls.filter((c) => c.url.startsWith("/api/public/"));
        expect(reads).toHaveLength(6);
        for (const read of reads) {
            expect(read.tenant).not.toBeNull();
            // The tenant's tag on every read, whatever narrower tag it carries beside it.
            expect(read.tags[0]).toBe(`cms:${read.tenant}`);
            expect(read.tags.every((tag) => tag.startsWith(`cms:${read.tenant}`))).toBe(true);
        }
        const posts = reads.filter((r) => r.url.startsWith("/api/public/post"));
        expect(posts.map((r) => r.tenant)).toEqual(["rckoronadal", "baryo"]);
        // Same path, different tag, so a purge of one cannot drop the other.
        expect(posts[0].url).toBe(posts[1].url);
        expect(posts[0].tags).not.toEqual(posts[1].tags);
    });

    it("refuses to read with a request-time config that was never resolved", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        await expect(listPosts(requestTime())).rejects.toThrow("resolved");
    });
});

describe("a tenant barakoCMS no longer serves", () => {
    it("is no site: the page, the feed, the sitemap and robots all answer 404", async () => {
        vi.stubGlobal("fetch", cms({ paused: ["baryo"] }).fetchMock);
        const config = defineConfig({ sites: { tenantHeader: "X-Press-Tenant" }, cmsUrl: CMS });

        onHost("anything.example", { "x-press-tenant": "baryo" });
        expect(await resolveSite(config, requestHeaders!)).toBeNull();
        await expect(siteConfig(config)).rejects.toThrow("NEXT_NOT_FOUND");
        expect((await createFeed(config)()).status).toBe(404);
        await expect(createSitemap(config)()).rejects.toThrow("NEXT_NOT_FOUND");
        await expect(createRobots(config)()).rejects.toThrow("NEXT_NOT_FOUND");
    });

    it("is no site when the proxy already put it in the path", async () => {
        vi.stubGlobal("fetch", cms({ paused: ["baryo"] }).fetchMock);
        const config = requestTime();

        await expect(siteFromRoute(config, { tenant: "baryo", gate: "public", host: "baryo.dev" })).resolves.toBeNull();
        const served = await siteFromRoute(config, { tenant: "rckoronadal", gate: "public", host: "rckoronadal.org" });
        expect(served?.site.name).toBe("Rotary Club of Koronadal");
    });

    it("still renders a served tenant with no settings type, with the configured identity", async () => {
        vi.stubGlobal("fetch", cms({ unset: ["baryo"] }).fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const config = defineConfig({ sites: {}, cmsUrl: CMS, site: { name: "Configured", tagline: "", url: "https://configured.example" } });

        const site = await resolveSite(config, new Headers({ host: "baryo.dev" }));
        expect(site?.tenant).toBe("baryo");
        expect(site?.site.name).toBe("Configured");
    });

    it("keeps rendering the configured identity on a Single-mode CMS, which says nothing about a tenant it refuses", async () => {
        // Single mode answers a paused tenant, and a tenant with no record and no settings type, with
        // the same bare 404, and the profile route 404s for both. 0.12.0 rendered the configured identity.
        vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
        const config = defineConfig({ sites: {}, tenant: "default", cmsUrl: CMS, site: { name: "Configured", tagline: "", url: "https://configured.example" } });

        const site = await resolveSite(config, new Headers({ host: "anything.example" }));
        expect(site?.tenant).toBe("default");
        expect(site?.site.name).toBe("Configured");
        await expect(siteFromRoute(config, { tenant: "default", gate: "public", host: null })).resolves.toMatchObject({
            site: { name: "Configured" },
        });
    });

    it("does not come back from a kept answer when the CMS goes down after it was paused", async () => {
        const config = defineConfig({ sites: { tenantHeader: "X-Press-Tenant" }, cmsUrl: CMS });
        const headers = new Headers({ host: "anything.example", "x-press-tenant": "baryo" });
        vi.stubGlobal("fetch", cms().fetchMock);
        const live = await resolveSite(config, headers);
        await listPosts(live!);

        vi.stubGlobal("fetch", cms({ paused: ["baryo"] }).fetchMock);
        expect(await resolveSite(config, headers)).toBeNull();
        await expect(listPosts(live!)).rejects.toThrow("404");

        vi.stubGlobal("fetch", cms({ down: true }).fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await expect(listPosts(live!)).rejects.toThrow("ECONNREFUSED");
        expect((await resolveSite(config, headers))?.site.name).not.toBe("BaryoDev");
    });

    it("forgets the tenant a host resolved to once the lookup says the host has none", async () => {
        const config = requestTime();
        let now = 1_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        vi.stubGlobal("fetch", cms().fetchMock);
        expect(await tenantForHost(config, "baryo.dev")).toBe("baryo");

        vi.stubGlobal("fetch", cms({ paused: ["baryo"] }).fetchMock);
        now += 61_000;
        expect(await tenantForHost(config, "baryo.dev")).toBeNull();

        vi.stubGlobal("fetch", cms({ down: true }).fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        now += 61_000;
        await expect(tenantForHost(config, "baryo.dev")).rejects.toThrow("ECONNREFUSED");
    });
});

describe("the feed behind a shared cache", () => {
    it("varies on a tenant header and on a host header other than host, since the URL names neither", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);

        onHost("anything.example", { "x-press-tenant": "baryo" });
        const byTenant = await createFeed(defineConfig({ sites: { tenantHeader: "X-Press-Tenant" }, cmsUrl: CMS }))();
        expect(await byTenant.text()).toContain("https://baryo.dev/blog/shipping-notes");
        expect(byTenant.headers.get("vary")).toBe("x-press-tenant");

        onHost("internal", { "x-forwarded-host": "baryo.dev" });
        const byHost = await createFeed(defineConfig({ sites: { hostHeader: "X-Forwarded-Host" }, cmsUrl: CMS }))();
        expect(await byHost.text()).toContain("https://baryo.dev/blog/shipping-notes");
        expect(byHost.headers.get("vary")).toBe("x-forwarded-host");
    });

    it("adds no Vary when the host header alone picks the tenant", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        onHost("baryo.dev");
        const res = await createFeed(requestTime())();
        expect(await res.text()).toContain("https://baryo.dev/blog/shipping-notes");
        expect(res.headers.get("vary")).toBeNull();
    });
});

describe("while the CMS is down", () => {
    it("serves each tenant its own last good pages, identity and theme", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = requestTime();
        onHost("baryo.dev");
        const warm = await (await createFeed(config)()).text();
        expect(warm).toContain("shipping-notes");

        vi.stubGlobal("fetch", cms({ down: true }).fetchMock);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        const site = await siteConfig(config);
        const feed = await (await createFeed(config)()).text();

        expect(site.site.name).toBe("BaryoDev");
        expect(site.theme.colors.accent).toBe("#1A6B41");
        expect(feed).toContain("<title>BaryoDev</title>");
        expect(feed).toContain("https://baryo.dev/blog/shipping-notes");
        expect(warn).toHaveBeenCalled();
    });

    it("never serves one tenant's kept answer to another tenant", async () => {
        vi.stubGlobal("fetch", cms().fetchMock);
        const config = requestTime();
        const baryo = await resolveSite(config, new Headers({ host: "baryo.dev" }));
        await listPosts(baryo!);

        vi.stubGlobal("fetch", cms({ down: true }).fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});

        // Same path, same CMS, a tenant that never read it while the CMS was up.
        const other = { ...baryo!, tenant: "rckoronadal" };
        await expect(listPosts(other)).rejects.toThrow("ECONNREFUSED");
        await expect(listPosts(baryo!)).resolves.toMatchObject({ posts: [{ slug: "shipping-notes" }] });
    });

    it("keeps a host's tenant for another minute after a failed lookup, instead of asking again on every request", async () => {
        const config = requestTime();
        let now = 1_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        vi.stubGlobal("fetch", cms().fetchMock);
        expect(await tenantForHost(config, "baryo.dev")).toBe("baryo");

        const down = cms({ down: true });
        vi.stubGlobal("fetch", down.fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        now += 61_000;
        expect(await tenantForHost(config, "baryo.dev")).toBe("baryo");
        now += 1_000;
        expect(await tenantForHost(config, "baryo.dev")).toBe("baryo");
        now += 1_000;
        expect(await tenantForHost(config, "baryo.dev")).toBe("baryo");

        expect(down.calls).toHaveLength(1);
        now += 61_000;
        expect(await tenantForHost(config, "baryo.dev")).toBe("baryo");
        expect(down.calls).toHaveLength(2);
    });

    it("replaces the kept answer on the next successful read", async () => {
        const config = requestTime();
        let title = "first";
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            if (title === "down") throw new Error("ECONNREFUSED");
            const items = [{ id: "1", slug: "p", data: { Title: title, Slug: "p", Body: "" } }];
            void input;
            return Response.json({ items, page: 1, pageSize: 20, totalItems: 1, totalPages: 1, hasNextPage: false });
        });
        vi.stubGlobal("fetch", fetchMock);
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const site = { ...config, tenant: "baryo" };

        await listPosts(site);
        title = "second";
        await listPosts(site);
        title = "down";

        expect((await listPosts(site)).posts[0].title).toBe("second");
    });
});

describe("applySiteSettings", () => {
    it("reads Variants saved as a JSON string, as it does Tokens and Tones", () => {
        const saved = applySiteSettings(base, { Variants: JSON.stringify({ dark: { ink: "#fff" } }) }, null);
        expect(saved.theme.variants).toEqual({ dark: { ink: "#fff" } });
    });

    const base = { ...defineConfig({ sites: {}, site: { name: "Fallback" }, theme: { colors: { accent: "#000001" } } }), tenant: "t" };

    it("reads a tenant's variants with tokens, and the variant it names as the dark one", () => {
        const saved = applySiteSettings(
            base,
            {
                Variants: { dark: { ink: "#fff", tokens: { accent: "#FF8A65", "bad name": "#fff" } } },
                DarkVariant: " dark ",
            },
            null,
        );

        expect(saved.theme.variants).toEqual({ dark: { ink: "#fff", tokens: { accent: "#FF8A65" } } });
        expect(saved.theme.darkVariant).toBe("dark");
    });

    it("keeps the configured dark variant when the tenant names none, and when it names one that is not there", () => {
        forgetThemeWarnings();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const configured = {
            ...defineConfig({
                sites: {},
                site: { name: "Fallback" },
                theme: { darkVariant: "night", variants: { night: { pageBg: "#101010" } } },
            }),
            tenant: "t",
        };

        expect(applySiteSettings(configured, {}, null).theme.darkVariant).toBe("night");
        expect(applySiteSettings(configured, { DarkVariant: "" }, null).theme.darkVariant).toBe("night");
        expect(applySiteSettings(configured, { DarkVariant: "gone" }, null).theme.darkVariant).toBe("night");
        expect(applySiteSettings(configured, { DarkVariant: "dusk", Variants: { dusk: { ink: "#eee" } } }, null).theme.darkVariant).toBe("dusk");
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
    });

    it("ignores a DarkVariant that is not the name of a variant, and writes nothing of it", () => {
        forgetThemeWarnings();
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const hostile = 'x"]{}</style>';
        for (const bad of [5, null, {}, [], hostile, "Dark", "constructor", "__proto__"]) {
            const { theme } = applySiteSettings(base, { Variants: { dark: { ink: "#fff" } }, DarkVariant: bad }, null);
            const css = themeVariablesCss(theme);
            const script = variantScript(theme) ?? "";

            expect(theme.darkVariant).toBeUndefined();
            expect(css).not.toContain("@media");
            expect(script).not.toContain("_base");
            for (const text of [css, script]) expect(text).not.toMatch(/x"\]|<\/style|<\/script/);
        }
        vi.restoreAllMocks();
    });

    it("keeps hostile variant names and keys out of the css and the script", () => {
        const sent = JSON.parse(
            '{"__proto__":{"pageBg":"#fff"},"x\\"]{}</style><script>":{"pageBg":"#fff"},' +
                '"constructor":{"tokens":{"__proto__":"#fff","a}":"#fff","b":"red;}</style>"}},' +
                '"ok":{"pageBg":"#101010","tokens":{"__proto__":"#fff","fine":"#00ff00"}}}',
        );
        const { theme } = applySiteSettings(base, { Variants: sent, DarkVariant: "ok" }, null);
        const css = themeVariablesCss(theme);
        const script = variantScript(theme) ?? "";

        expect(Object.keys(theme.variants ?? {})).toEqual(["ok"]);
        expect(Object.getPrototypeOf(theme.variants)).toBe(Object.prototype);
        expect(Object.getPrototypeOf(theme.variants?.ok.tokens)).toBe(Object.prototype);
        expect(theme.variants?.ok.tokens).toEqual({ fine: "#00ff00" });
        expect(theme.darkVariant).toBe("ok");
        expect(css).toContain("@media");
        for (const text of [css, script]) expect(text).not.toMatch(/x"\]|<\/style|<\/script|<script|__proto__|constructor|--t-a\}/);
    });

    it("leaves a tenant with no dark variant without one", () => {
        expect(applySiteSettings(base, { Variants: { dark: { ink: "#fff" } } }, null).theme).not.toHaveProperty("darkVariant");
    });

    it("reads a collection blocksField and drops one that is not a data field name", () => {
        const read = (blocksField: unknown) =>
            applySiteSettings(base, { Collections: { p: { type: "profile", route: "/find", fields: { title: "Name" }, blocksField } } }, null).collections.p;
        expect(read("Blocks").blocksField).toBe("Blocks");
        for (const bad of ["1Blocks", "has space", "a.b", "", 5, null]) expect(Object.hasOwn(read(bad), "blocksField")).toBe(false);
    });

    it("reads a collection's detailBlocks as a list of blocks and drops anything else", () => {
        const read = (detailBlocks: unknown) =>
            applySiteSettings(base, { Collections: { p: { type: "profile", route: "/find", fields: { title: "Name" }, detailBlocks } } }, null).collections.p;
        const blocks = [{ type: "richText", props: { markdown: "Hi" } }];
        expect(read(blocks).detailBlocks).toEqual(blocks);
        expect(read(JSON.stringify(blocks)).detailBlocks).toEqual(blocks);
        for (const bad of ["nope", 5, null, [], [5], [{ props: {} }]]) expect(Object.hasOwn(read(bad), "detailBlocks")).toBe(false);
    });

    it("keeps the configured links, footer columns and social links when a field is not a list, and clears them when it is an empty one", () => {
        const configured = {
            ...base,
            site: {
                ...base.site,
                headerLinks: [{ label: "Home", href: "/" }],
                footerColumns: [{ heading: "Club", links: [{ label: "About", href: "/about" }] }],
                socialLinks: [{ network: "facebook", href: "https://facebook.com/x" }],
            },
        };

        for (const wrong of ["[not json", { label: "Home" }, 5, "\"text\"", null]) {
            const out = applySiteSettings(configured, { HeaderLinks: wrong, FooterColumns: wrong, SocialLinks: wrong }, null);
            expect(out.site.headerLinks).toHaveLength(1);
            expect(out.site.headerLinks).toEqual(configured.site.headerLinks);
            expect(out.site.footerColumns).toHaveLength(1);
            expect(out.site.footerColumns).toEqual(configured.site.footerColumns);
            expect(out.site.socialLinks).toHaveLength(1);
            expect(out.site.socialLinks).toEqual(configured.site.socialLinks);
        }

        const cleared = applySiteSettings(configured, { HeaderLinks: [], FooterColumns: "[]", SocialLinks: [] }, null);
        expect(cleared.site.headerLinks).toEqual([]);
        expect(cleared.site.footerColumns).toEqual([]);
        expect(cleared.site.socialLinks).toEqual([]);
    });

    it("reads a link's badge and external flag, and drops either when it is not the right kind", () => {
        const out = applySiteSettings(
            base,
            {
                HeaderLinks: [
                    { label: "barakoBrew", href: "https://github.com/BaryoDev/barakoBrew", external: true, badge: "V1" },
                    { label: "Docs", href: "/docs/", external: "yes", badge: 7 },
                    { label: "Blog", href: "/blog/", badge: "a badge far too long to be one" },
                    { label: "Roadmap", href: "/roadmap/" },
                ],
            },
            null,
        );

        expect(out.site.headerLinks).toHaveLength(4);
        expect(out.site.headerLinks).toEqual([
            { label: "barakoBrew", href: "https://github.com/BaryoDev/barakoBrew", external: true, badge: "V1" },
            { label: "Docs", href: "/docs/" },
            { label: "Blog", href: "/blog/" },
            { label: "Roadmap", href: "/roadmap/" },
        ]);
    });

    it("falls back to the configured identity and theme when there are no settings", () => {
        const out = applySiteSettings(base, undefined, "t.example");
        expect(out.site.name).toBe("Fallback");
        expect(out.site.url).toBe("https://t.example");
        expect(out.theme.colors.accent).toBe("#000001");
    });

    it("drops values that could carry markup or a script", () => {
        const out = applySiteSettings(
            base,
            {
                Name: "T",
                Url: "javascript:alert(1)",
                Logo: "javascript:alert(1)",
                Colors: { accent: "red;}</style><script>", ink: "#123" },
                Fonts: { heading: "x'</style>" },
                Radii: { panel: "calc(1px)" },
                HeaderLinks: [
                    { label: "Ok", href: "/about" },
                    { label: "Bad", href: "javascript:alert(1)" },
                    { label: "Protocol relative", href: "//evil.example" },
                ],
                SocialLinks: [{ network: "facebook", href: "https://facebook.com/x" }],
            },
            null,
        );
        expect(out.site.url).toBe("");
        expect(out.site.logo).toBeUndefined();
        expect(out.theme.colors.accent).toBe("#000001");
        expect(out.theme.colors.ink).toBe("#123");
        expect(out.theme.fonts.heading).toBe(DEFAULT_THEME.fonts.heading);
        expect(out.theme.radii.panel).toBe(DEFAULT_THEME.radii.panel);
        expect(out.site.headerLinks).toEqual([{ label: "Ok", href: "/about" }]);
        expect(out.site.socialLinks).toHaveLength(1);
    });

    it("refuses a Text value that is not a length or a three-argument clamp of lengths", () => {
        for (const wrong of [
            "calc(1px)",
            "clamp(32px, 4vw)",
            "clamp(32px, 4vw, 52px, 10px)",
            "clamp(32px 4vw 52px)",
            "clamp(32px, 4vw, 52px);}</style><script>alert(1)</script>",
            "clamp(calc(1px), 4vw, 52px)",
            "not-clamp(32px, 4vw, 52px)",
            "clamp(32px, 4vw, -52px)",
        ]) {
            const out = applySiteSettings(base, { Text: { pageTitle: wrong } }, null);
            expect(out.theme.text.pageTitle).toBe(DEFAULT_THEME.text.pageTitle);
        }
    });

    it("accepts a clamp() of three lengths for a Text role, the same shape the engine's own default uses", () => {
        const out = applySiteSettings(base, { Text: { pageTitle: "clamp(32px, 5.4vw, 72px)" } }, null);
        expect(out.theme.text.pageTitle).toBe("clamp(32px, 5.4vw, 72px)");
    });

    it("reads the chrome fields the site blueprint defines", () => {
        const out = applySiteSettings(
            base,
            {
                Name: "Club",
                Tagline: "Service above self",
                Copyright: "2026 Club",
                Favicon: "https://files.example/f.png",
                TopBar: { text: "City of Koronadal", links: [{ label: "Facebook", href: "https://facebook.com/x" }] },
                FooterColumns: [{ heading: "Club", links: [{ label: "About", href: "/about" }] }],
                Layout: { prose: "680px" },
            },
            null,
        );
        expect(out.site.tagline).toBe("Service above self");
        expect(out.site.copyright).toBe("2026 Club");
        expect(out.site.favicon).toBe("https://files.example/f.png");
        expect(out.site.topBar).toEqual({ text: "City of Koronadal", links: [{ label: "Facebook", href: "https://facebook.com/x" }] });
        expect(out.site.footerColumns).toHaveLength(1);
        expect(out.site.footerColumns?.[0].links).toEqual([{ label: "About", href: "/about" }]);
        expect(out.theme.layout.prose).toBe("680px");
    });

    describe("the analytics script (#179)", () => {
        const SCRIPT = "https://playground.baryo.dev/analytics/script.js";
        const ID = "0f6a1c2e-3b4d-4e5f-8a9b-1c2d3e4f5a6b";

        it("reads AnalyticsScript and AnalyticsWebsiteId from the settings", () => {
            const out = applySiteSettings(base, { AnalyticsScript: SCRIPT, AnalyticsWebsiteId: ID }, null);
            expect(out.site.analyticsScript).toBe(SCRIPT);
            expect(out.site.analyticsWebsiteId).toBe(ID);
        });

        it("falls back to the configured script and id when the settings leave them out", () => {
            const configured = {
                ...base,
                site: { ...base.site, analyticsScript: SCRIPT, analyticsWebsiteId: ID },
            };
            const out = applySiteSettings(configured, { Name: "Club" }, null);
            expect(out.site.analyticsScript).toBe(SCRIPT);
            expect(out.site.analyticsWebsiteId).toBe(ID);
        });

        it("drops a script that is not an https URL and an id that is not a UUID", () => {
            // The same fields written right are read, so the loop below cannot pass on a function
            // that reads neither.
            expect(applySiteSettings(base, { AnalyticsScript: SCRIPT, AnalyticsWebsiteId: ID }, null).site.analyticsScript).toBe(SCRIPT);
            for (const [script, id] of [
                ["javascript:alert(1)", `${ID}" onload="alert(1)`],
                ["http://playground.baryo.dev/analytics/script.js", "not-a-uuid"],
                ["//playground.baryo.dev/analytics/script.js", `"${ID}"`],
                ["/analytics/script.js", 42],
                ["https://user:pass@playground.baryo.dev/analytics/script.js", ""],
                ['https://playground.baryo.dev/a"><script>alert(1)</script>', `${ID}x`],
            ]) {
                const out = applySiteSettings(base, { AnalyticsScript: script, AnalyticsWebsiteId: id }, null);
                expect(out.site.analyticsScript).toBeUndefined();
                expect(out.site.analyticsWebsiteId).toBeUndefined();
            }
        });
    });
});
