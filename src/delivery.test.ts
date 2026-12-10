import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { defineConfig } from "./config.js";
import {
    bySlug,
    bySlugPreview,
    classifyDeliveryContract,
    forgetCachedReads,
    forgetTrustedHostWarnings,
    list,
    openShareLink,
    pageAtPath,
    redeemShareLink,
    semantic,
    speaksPagesContract,
    tenantForHost,
    withViewerToken,
} from "./delivery.js";

const config = defineConfig({
    site: { name: "Test", url: "https://test.example" },
    cmsUrl: "http://cms.invalid",
});

// Typed with the arguments fetch is actually called with, so a test can assert on the URL.
function answer(status: number, body: unknown) {
    return vi.fn(
        async (_url: string | URL | Request, _init?: RequestInit) =>
            new Response(JSON.stringify(body), { status }),
    );
}

afterEach(() => vi.unstubAllGlobals());

/*
 * The three ways a CMS can decline this, all of them normal:
 *
 *   404  the AI module is not installed, or the type is not publicly deliverable
 *   200  with an empty list, the module is installed but ships inert until Ai:Enabled
 *   throw the CMS is unreachable
 *
 * None of them may take the post page down with it.
 */
describe("semantic", () => {
    it("returns the hits when the module answers", async () => {
        vi.stubGlobal(
            "fetch",
            answer(200, {
                results: [{ contentType: "post", slug: "a", title: "A", score: 0.8871 }],
                count: 1,
                query: "x",
            }),
        );

        const hits = await semantic(config, "post", "deploying with docker", 4);

        expect(hits).toHaveLength(1);
        expect(hits[0].score).toBe(0.8871);
    });

    it("gives back nothing when the type is not publicly deliverable", async () => {
        vi.stubGlobal("fetch", answer(404, {}));

        await expect(semantic(config, "doc", "deploying with docker", 4)).resolves.toEqual([]);
    });

    it("gives back nothing when the embedder is off", async () => {
        vi.stubGlobal("fetch", answer(200, { results: [], count: 0, query: "x" }));

        await expect(semantic(config, "post", "deploying with docker", 4)).resolves.toEqual([]);
    });

    it("gives back nothing when the CMS is unreachable", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("ECONNREFUSED");
            }),
        );

        await expect(semantic(config, "post", "deploying with docker", 4)).resolves.toEqual([]);
        warn.mockRestore();
    });

    it("does not spend a request on a query the API would refuse", async () => {
        const fetchMock = answer(200, { results: [], count: 0, query: "" });
        vi.stubGlobal("fetch", fetchMock);

        await semantic(config, "post", " a ", 4);

        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("sends a query the API will accept, cut to 500 characters", async () => {
        const fetchMock = answer(200, { results: [], count: 0, query: "x" });
        vi.stubGlobal("fetch", fetchMock);

        await semantic(config, "post", "a".repeat(800), 4);

        const sent = new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("q")!;
        expect(sent).toBe("a".repeat(500));
    });

    it("does not cut a surrogate pair in half when it clamps", async () => {
        const fetchMock = answer(200, { results: [], count: 0, query: "x" });
        vi.stubGlobal("fetch", fetchMock);

        // 499 letters then a pair: the pair would start at unit 499 and end at 500, so it is dropped whole.
        await semantic(config, "post", `${"a".repeat(499)}\u{1F600}tail`, 4);
        // A pair that ends exactly at 500 stays.
        await semantic(config, "post", `${"a".repeat(498)}\u{1F600}tail`, 4);

        const first = new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("q")!;
        const second = new URL(String(fetchMock.mock.calls[1][0])).searchParams.get("q")!;
        expect(first).toBe("a".repeat(499));
        expect(second).toBe(`${"a".repeat(498)}\u{1F600}`);
    });

    it("trims what is left after the cut, and sends nothing when under two characters remain", async () => {
        const fetchMock = answer(200, { results: [], count: 0, query: "x" });
        vi.stubGlobal("fetch", fetchMock);

        // The cut falls in the run of spaces, which are then trimmed off.
        await semantic(config, "post", `ab${" ".repeat(600)}more text`, 4);
        expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get("q")).toBe("ab");

        // One character is left after the cut and the trim, so there is nothing to ask.
        await semantic(config, "post", `a${" ".repeat(600)}more text`, 4);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("sends a limit the API will accept", async () => {
        const fetchMock = answer(200, { results: [], count: 0, query: "x" });
        vi.stubGlobal("fetch", fetchMock);

        await semantic(config, "post", "docker", 50);

        // The API clamps to 20 itself. Asking for 50 anyway is a request that says one thing and
        // means another, and it is the sort of thing a later reader trusts.
        expect(String(fetchMock.mock.calls[0][0])).toContain("limit=20");
    });
});

/*
 * A CMS that is busy. 429 with `Retry-After: 1` means too many searches at once, and is tried once more
 * after the wait. 503 with `Retry-After: 30` means one search ran past the database limit, and is not
 * waited out. Time is faked in these, so nothing here waits.
 */
describe("semantic when the CMS is busy", () => {
    const QUERY = "needle-in-the-query";
    const hit = { contentType: "post", slug: "a", title: "A", score: 0.9 };
    const hits = { results: [hit], count: 1, query: QUERY };
    const none = { results: [], count: 0, query: QUERY };

    /** One response per call, in order (the last repeats), built fresh each time since a body is read once. */
    function sequence(...steps: Array<{ status: number; body?: unknown; retryAfter?: string } | Error>) {
        let call = 0;
        return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
            const step = steps[Math.min(call++, steps.length - 1)];
            if (step instanceof Error) throw step;
            const headers: Record<string, string> = { "cache-control": "no-store" };
            if (step.retryAfter !== undefined) headers["retry-after"] = step.retryAfter;
            return new Response(JSON.stringify(step.body ?? {}), { status: step.status, headers });
        });
    }

    const flush = () => vi.advanceTimersByTimeAsync(0);
    let warn: MockInstance<typeof console.warn>;

    beforeEach(() => {
        vi.useFakeTimers();
        warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const logged = () => warn.mock.calls.map((c) => String(c[0]));

    it("returns the hits after a 429 and a 200, with two requests", async () => {
        const fetchMock = sequence({ status: 429, retryAfter: "1" }, { status: 200, body: hits });
        vi.stubGlobal("fetch", fetchMock);

        const pending = semantic(config, "post", QUERY, 4);
        await vi.advanceTimersByTimeAsync(1000);

        await expect(pending).resolves.toEqual([hit]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(warn).not.toHaveBeenCalled();
    });

    it("returns nothing after two 429s, with two requests and one log line", async () => {
        const fetchMock = sequence({ status: 429, retryAfter: "1" });
        vi.stubGlobal("fetch", fetchMock);

        const pending = semantic(config, "post", QUERY, 4);
        await vi.advanceTimersByTimeAsync(5000);

        await expect(pending).resolves.toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(logged()).toHaveLength(1);
        expect(logged()[0]).toContain('"post"');
        expect(logged()[0]).toContain("429");
        expect(logged()[0]).not.toContain(QUERY);
    });

    it("returns nothing after a 503 without waiting, with one request and one log line", async () => {
        const fetchMock = sequence({ status: 503, retryAfter: "30" }, { status: 200, body: hits });
        vi.stubGlobal("fetch", fetchMock);

        // No timer advance: a 503 must come back on its own, not after the 30 seconds it asks for.
        await expect(semantic(config, "post", QUERY, 4)).resolves.toEqual([]);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(logged()).toHaveLength(1);
        expect(logged()[0]).toContain("503");
        expect(logged()[0]).not.toContain(QUERY);
    });

    it("does not retry a 503 even when it asks for a short wait", async () => {
        const fetchMock = sequence({ status: 503, retryAfter: "1" }, { status: 200, body: hits });
        vi.stubGlobal("fetch", fetchMock);

        await expect(semantic(config, "post", QUERY, 4)).resolves.toEqual([]);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(logged()).toHaveLength(1);
        expect(logged()[0]).toContain("503");
    });

    it("does not retry or log a 404, the type or module that is not there", async () => {
        const fetchMock = sequence({ status: 404 }, { status: 200, body: hits });
        vi.stubGlobal("fetch", fetchMock);

        await expect(semantic(config, "doc", QUERY, 4)).resolves.toEqual([]);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it("does not log an empty list the CMS answered", async () => {
        vi.stubGlobal("fetch", sequence({ status: 200, body: none }));

        await expect(semantic(config, "post", QUERY, 4)).resolves.toEqual([]);

        expect(warn).not.toHaveBeenCalled();
    });

    it("does not retry a 400, a 500 or an unreachable CMS, and logs each once without the query", async () => {
        for (const step of [{ status: 400 }, { status: 500 }, new Error(`ECONNREFUSED while asking for ${QUERY}`)]) {
            warn.mockClear();
            const fetchMock = sequence(step, { status: 200, body: hits });
            vi.stubGlobal("fetch", fetchMock);

            await expect(semantic(config, "post", QUERY, 4)).resolves.toEqual([]);

            await vi.advanceTimersByTimeAsync(60_000);
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(logged()).toHaveLength(1);
            expect(logged()[0]).not.toContain(QUERY);
        }
    });

    describe("the wait before the retry", () => {
        /** Starts a search that gets a 429 with this header, and says how many milliseconds passed before the second request. */
        async function waited(retryAfter: string | undefined): Promise<number> {
            const fetchMock = sequence({ status: 429, retryAfter }, { status: 200, body: hits });
            vi.stubGlobal("fetch", fetchMock);
            const pending = semantic(config, "post", QUERY, 4);
            await flush();
            let elapsed = 0;
            while (fetchMock.mock.calls.length < 2 && elapsed < 10_000) {
                await vi.advanceTimersByTimeAsync(1);
                elapsed++;
            }
            await expect(pending).resolves.toEqual([hit]);
            return elapsed;
        }

        it("is one second when the header is missing", async () => {
            expect(await waited(undefined)).toBe(1000);
        });

        it("is one second when the header is empty", async () => {
            expect(await waited("")).toBe(1000);
        });

        it("is the header's seconds, up to 2", async () => {
            expect(await waited("1")).toBe(1000);
            expect(await waited("2")).toBe(2000);
        });

        it("is none for zero", async () => {
            expect(await waited("0")).toBe(0);
        });

        it("is one second for the date form", async () => {
            expect(await waited("Wed, 21 Oct 2099 07:28:00 GMT")).toBe(1000);
        });

        it.each(["soon", "-5", "1.5", "2s"])("is one second for an unreadable value (%j)", async (value) => {
            expect(await waited(value)).toBe(1000);
        });

        it.each(["3", "60", "3600", "99999999999999999999999"])(
            "gives up at once, with one request and one log line, when the header asks for %s seconds",
            async (value) => {
                const fetchMock = sequence({ status: 429, retryAfter: value }, { status: 200, body: hits });
                vi.stubGlobal("fetch", fetchMock);

                await expect(semantic(config, "post", QUERY, 4)).resolves.toEqual([]);

                await vi.advanceTimersByTimeAsync(60_000);
                expect(fetchMock).toHaveBeenCalledTimes(1);
                expect(logged()).toHaveLength(1);
                expect(logged()[0]).toContain("429");
                expect(logged()[0]).not.toContain(QUERY);
            },
        );
    });

    describe("the time one call may take", () => {
        const timed = defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl: "http://cms.invalid", cmsTimeoutMs: 3000 });

        /** A fetch whose first answer, a 429, takes `took` milliseconds to arrive. */
        function slowRefusal(took: number) {
            let call = 0;
            return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
                if (call++ === 0) {
                    vi.setSystemTime(Date.now() + took);
                    return new Response("{}", { status: 429, headers: { "retry-after": "1" } });
                }
                return new Response(JSON.stringify(hits), { status: 200 });
            });
        }

        it("does not retry when the first attempt used most of the timeout", async () => {
            const fetchMock = slowRefusal(2500);
            vi.stubGlobal("fetch", fetchMock);

            await expect(semantic(timed, "post", QUERY, 4)).resolves.toEqual([]);

            await vi.advanceTimersByTimeAsync(60_000);
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(logged()).toHaveLength(1);
        });

        it("retries when the first attempt and the wait fit in the timeout", async () => {
            const fetchMock = slowRefusal(1500);
            vi.stubGlobal("fetch", fetchMock);

            const pending = semantic(timed, "post", QUERY, 4);
            await vi.advanceTimersByTimeAsync(1000);

            await expect(pending).resolves.toEqual([hit]);
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });
    });

    it("returns nothing and writes nothing for an error that carries a Next digest", async () => {
        const fetchMock = vi.fn(async () => {
            throw Object.assign(new Error("Dynamic server usage"), { digest: "DYNAMIC_SERVER_USAGE" });
        });
        vi.stubGlobal("fetch", fetchMock);

        await expect(semantic(config, "post", QUERY, 4)).resolves.toEqual([]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
    });

    it("reads Retry-After from a read made as a signed-in viewer too, and keeps the read uncached", async () => {
        const secure = defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl: "https://cms.example" });
        const fetchMock = sequence({ status: 429, retryAfter: "2" }, { status: 200, body: hits });
        vi.stubGlobal("fetch", fetchMock);

        const pending = withViewerToken("viewer-token", () => semantic(secure, "post", QUERY, 4));
        await flush();
        await vi.advanceTimersByTimeAsync(1999);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);

        await expect(pending).resolves.toEqual([hit]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        // The viewer read, not the shared one: the token rides along and nothing is cached.
        for (const [, init] of fetchMock.mock.calls) {
            expect((init?.headers as Record<string, string>)["X-Viewer-Token"]).toBe("viewer-token");
            expect(init?.cache).toBe("no-store");
        }
    });
});

describe("redeemShareLink", () => {
    const servers: Server[] = [];
    afterEach(async () => {
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "");
        vi.restoreAllMocks();
        await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
    });

    async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
        const server = createServer(handler);
        servers.push(server);
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    it("does not follow a redirect, so the key is never sent on to another server", async () => {
        const received: string[] = [];
        const elsewhere = await listen((req, res) => {
            let body = "";
            req.on("data", (chunk) => (body += chunk));
            req.on("end", () => {
                received.push(body);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ expiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
            });
        });
        const cms = await listen((req, res) => {
            req.resume();
            res.writeHead(307, { location: `${elsewhere}/redeem` });
            res.end();
        });

        const config = { ...defineConfig({ site: { name: "T", url: "https://t.example" }, cmsUrl: cms }), tenant: "t" };
        const answer = await redeemShareLink(config, "share-key-for-tests-0123456789");

        expect(answer).toEqual({ kind: "failed" });
        expect(received).toEqual([]);
    });

    /*
     * #51: redemption used a fixed five seconds while every other CMS call used cmsTimeoutMs, so an
     * operator who lowered the timeout for a slow network still waited five seconds on a share link.
     */
    it("bounds the redemption by the config's cmsTimeoutMs, like every other CMS call", async () => {
        const timeout = vi.spyOn(AbortSignal, "timeout");
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "cms.test");
        vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));

        const config = { ...defineConfig({ site: { name: "T", url: "https://t.example" }, cmsUrl: "http://cms.test", cmsTimeoutMs: 50 }), tenant: "t" };
        expect(await redeemShareLink(config, "share-key-for-tests-0123456789")).toEqual({ kind: "invalid" });

        expect(timeout).toHaveBeenCalledTimes(1);
        expect(timeout).toHaveBeenCalledWith(50);
    });

    it("gives up on a CMS that never answers after cmsTimeoutMs, not after five seconds", async () => {
        const cms = await listen((req) => {
            // Never answers. The abort is what ends this, and how long it takes is the test.
            req.resume();
        });

        const config = { ...defineConfig({ site: { name: "T", url: "https://t.example" }, cmsUrl: cms, cmsTimeoutMs: 50 }), tenant: "t" };
        const started = Date.now();
        expect(await redeemShareLink(config, "share-key-for-tests-0123456789")).toEqual({ kind: "failed" });

        expect(Date.now() - started).toBeLessThan(2_000);
    }, 4_000);

    it("gives up on a CMS that stalls, and counts that as a failed redemption", async () => {
        const stall = new AbortController();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(stall.signal);
        const fetchMock = vi.fn(
            (_input: string | URL | Request, init?: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
                }),
        );
        vi.stubGlobal("fetch", fetchMock);
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "cms.test");

        const config = { ...defineConfig({ site: { name: "T", url: "https://t.example" }, cmsUrl: "http://cms.test" }), tenant: "t" };
        const pending = redeemShareLink(config, "share-key-for-tests-0123456789");
        stall.abort(new DOMException("timed out", "TimeoutError"));

        expect(await pending).toEqual({ kind: "failed" });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][1]?.signal).toBe(stall.signal);
        expect(timeout).toHaveBeenCalledTimes(1);
        expect(timeout.mock.calls[0][0]).toBeGreaterThan(0);
        expect(timeout.mock.calls[0][0]).toBeLessThanOrEqual(10_000);
    });
});

/*
 * #106: `headers()` now puts the renderer key on every delivery read, cached and preview alike, so
 * the redirect refusal `redeemShareLink` already had is needed here too. A mocked `fetch` cannot
 * prove this: it never follows a redirect on its own, since the mock is the whole answer. A real
 * server issuing one is the only thing that tests what the `redirect` option actually does.
 */
describe("a delivery read does not follow a redirect", () => {
    const servers: Server[] = [];
    afterEach(async () => {
        forgetCachedReads();
        vi.restoreAllMocks();
        await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
    });

    async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
        const server = createServer(handler);
        servers.push(server);
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    it("does not send the renderer key on to another server for a cached read", async () => {
        const received: string[] = [];
        const elsewhere = await listen((req, res) => {
            received.push(String(req.headers["x-barako-renderer-key"]));
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ items: [], page: 1, pageSize: 20, totalItems: 0, totalPages: 0, hasNextPage: false }));
        });
        const cms = await listen((req, res) => {
            req.resume();
            res.writeHead(307, { location: `${elsewhere}/api/public/post` });
            res.end();
        });

        vi.stubEnv("CMS_RENDERER_KEY", "a-renderer-key-for-tests-0123456789");
        const cfg = { ...defineConfig({ sites: {}, cmsUrl: cms }), tenant: "t" };
        await expect(list(cfg, "post")).rejects.toThrow();

        expect(received).toEqual([]);
        vi.unstubAllEnvs();
    });

    it("does not send the renderer key on to another server for a preview read", async () => {
        const received: string[] = [];
        const elsewhere = await listen((req, res) => {
            received.push(String(req.headers["x-barako-renderer-key"]));
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "p", data: {} }));
        });
        const cms = await listen((req, res) => {
            req.resume();
            res.writeHead(307, { location: `${elsewhere}/api/public/post/x` });
            res.end();
        });

        vi.stubEnv("CMS_RENDERER_KEY", "a-renderer-key-for-tests-0123456789");
        const cfg = defineConfig({ site: { name: "T", url: "https://t.example" }, cmsUrl: cms });
        await expect(bySlugPreview(cfg, "post", "x", "preview-token")).rejects.toThrow();

        expect(received).toEqual([]);
        vi.unstubAllEnvs();
    });
});

describe("reading from a CMS that stops answering", () => {
    const tenantConfig = { ...defineConfig({ sites: {}, cmsUrl: "http://cms.test", cmsTimeoutMs: 50 }), tenant: "baryo" };
    const posts = { items: [{ id: "p", data: { Title: "Kept" } }], page: 1, pageSize: 20, totalItems: 1, totalPages: 1, hasNextPage: false };

    afterEach(() => {
        forgetCachedReads();
        vi.restoreAllMocks();
    });

    /** A fetch that never answers, and gives up only when its signal aborts. */
    const hanging = () =>
        vi.fn(
            (_input: string | URL | Request, init?: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
                }),
        );

    it("answers from the last good copy once the timeout passes, rather than waiting on the CMS", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.stubGlobal("fetch", answer(200, posts));
        await list(tenantConfig, "post");

        vi.stubGlobal("fetch", hanging());
        const started = Date.now();
        const read = await list(tenantConfig, "post");

        expect(read.items[0].data.Title).toBe("Kept");
        expect(Date.now() - started).toBeLessThan(1_000);
    }, 2_000);

    it("does not ask the CMS again for a read that just failed, until the marker expires", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.stubGlobal("fetch", answer(200, posts));
        await list(tenantConfig, "post");

        const down = vi.fn(async () => {
            throw new Error("ECONNREFUSED");
        });
        vi.stubGlobal("fetch", down);
        const first = await list(tenantConfig, "post");
        const second = await list(tenantConfig, "post");

        expect(first.items[0].data.Title).toBe("Kept");
        expect(second.items[0].data.Title).toBe("Kept");
        expect(down).toHaveBeenCalledTimes(1);

        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
        await list(tenantConfig, "post");
        expect(down).toHaveBeenCalledTimes(2);
    });

    it("sends one visitor to a CMS that still hangs after the marker expires, and answers the rest from the copy", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.stubGlobal("fetch", answer(200, posts));
        await list(tenantConfig, "post");
        vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
        await list(tenantConfig, "post");

        const later = Date.now() + 60_000;
        vi.spyOn(Date, "now").mockReturnValue(later);
        const hang = hanging();
        vi.stubGlobal("fetch", hang);
        const reads = await Promise.all(Array.from({ length: 5 }, () => list(tenantConfig, "post")));

        expect(reads.map((r) => r.items[0].data.Title)).toEqual(["Kept", "Kept", "Kept", "Kept", "Kept"]);
        expect(hang).toHaveBeenCalledTimes(1);
    }, 2_000);

    it("falls back to the default timeout for a value AbortSignal.timeout would refuse", () => {
        for (const cmsTimeoutMs of [Infinity, 2.5, 1e10, -1, 0, Number.NaN]) {
            expect(defineConfig({ site: { name: "T", url: "https://t.example" }, cmsTimeoutMs }).cmsTimeoutMs).toBe(5_000);
        }
        expect(defineConfig({ site: { name: "T", url: "https://t.example" }, cmsTimeoutMs: 1_500 }).cmsTimeoutMs).toBe(1_500);
    });

    it("gives up on a host lookup that never answers", async () => {
        vi.stubGlobal("fetch", hanging());
        await expect(tenantForHost(tenantConfig, "stalls.example")).rejects.toThrow();
    }, 2_000);
});

describe("speaksPagesContract", () => {
    it("reads Pages contracts 1 to 3, and nothing else", () => {
        expect(speaksPagesContract(1)).toBe(true);
        expect(speaksPagesContract(2)).toBe(true);
        expect(speaksPagesContract(3)).toBe(true);
        for (const other of [0, 4, 1.5, "2", null, undefined, Number.NaN]) expect(speaksPagesContract(other)).toBe(false);
    });
});

describe("pageAtPath", () => {
    it("reads a resolve body whose entry has no data as no page, rather than failing the render", async () => {
        vi.stubGlobal("fetch", answer(200, { contract: 2, path: "/x", entry: { contentType: "page" } }));
        await expect(pageAtPath(config, "/x")).resolves.toBeNull();
    });
});

/*
 * The renderer key is a shared secret, so a read only carries it over a channel that protects it.
 *
 * Refusing redirects does not cover this: that is about where a later hop goes, not how the first
 * one travels. A plain http CMS on anything but loopback puts the key on the wire in the clear.
 * Loopback is allowed because a container talking to a sibling over the host's own network never
 * leaves the machine, and requiring TLS there would mean no local stack could send it at all.
 */
describe("the renderer key only rides on a channel that protects it", () => {
    afterEach(() => vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", ""));
    const withKey = (cmsUrl: string) =>
        defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl });

    async function keyOn(cmsUrl: string, trusted?: string): Promise<string | null> {
        const fetcher = answer(200, { items: [], total: 0 });
        vi.stubGlobal("fetch", fetcher);
        vi.stubEnv("CMS_RENDERER_KEY", "a-shared-secret");
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", trusted ?? "");
        forgetCachedReads();
        await list(withKey(cmsUrl), "post", {});
        expect(fetcher.mock.calls.length).toBeGreaterThan(0);
        const init = fetcher.mock.calls[0][1] as RequestInit;
        return new Headers(init.headers).get("X-Barako-Renderer-Key");
    }

    it("sends it to an https CMS", async () => {
        expect(await keyOn("https://cms.example")).toBe("a-shared-secret");
    });

    it("sends it to http on loopback, where it never leaves the machine", async () => {
        expect(await keyOn("http://127.0.0.1:5000")).toBe("a-shared-secret");
        expect(await keyOn("http://localhost:5000")).toBe("a-shared-secret");
    });

    it("withholds it from plain http anywhere else", async () => {
        expect(await keyOn("http://cms.example")).toBeNull();
        expect(await keyOn("http://10.0.0.5:5000")).toBeNull();
    });

    it("withholds it when the CMS URL cannot be parsed", async () => {
        expect(await keyOn("not a url")).toBeNull();
    });

    it("withholds it from a container name while CMS_TRUSTED_HTTP_HOSTS is unset or empty", async () => {
        expect(await keyOn("http://api:8080")).toBeNull();
        expect(await keyOn("http://api:8080", " , ")).toBeNull();
    });

    it("sends it to plain http on a host CMS_TRUSTED_HTTP_HOSTS lists, whatever the port or case", async () => {
        expect(await keyOn("http://api:8080", "api")).toBe("a-shared-secret");
        expect(await keyOn("http://api", "api")).toBe("a-shared-secret");
        expect(await keyOn("http://API:9000", "other, Api")).toBe("a-shared-secret");
        expect(await keyOn("http://api:8080", "other api")).toBe("a-shared-secret");
    });

    it("withholds it from a host that is not on the list, or only ends with a listed name", async () => {
        expect(await keyOn("http://cms:8080", "api")).toBeNull();
        expect(await keyOn("http://api.example.com", "api")).toBeNull();
        expect(await keyOn("http://myapi:8080", "api")).toBeNull();
        expect(await keyOn("http://10.0.0.5:5000", "10.0.0.0/8 *")).toBeNull();
    });

    it("still sends it to loopback with a user name in the URL, with the list unset and with it set", async () => {
        expect(await keyOn("http://user:pw@127.0.0.1:5005")).toBe("a-shared-secret");
        expect(await keyOn("http://user:pw@127.0.0.1:5005", "api")).toBe("a-shared-secret");
    });

    it("says once that a list entry with a scheme, port, path or user name never matches", async () => {
        forgetTrustedHostWarnings();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const entries = "http://api, api:8080, api/x, me@api, [fd00::5], api";
        expect(await keyOn("http://api:8080", entries)).toBe("a-shared-secret");
        expect(await keyOn("http://api:8080", entries)).toBe("a-shared-secret");
        const said = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("CMS_TRUSTED_HTTP_HOSTS"));
        expect(said).toHaveLength(4);
        expect(said.filter((m) => m.includes('"http://api"'))).toHaveLength(1);
        expect(said.some((m) => m.includes("[fd00::5]"))).toBe(false);
        warn.mockRestore();
    });

    it("matches an IPv6 host written in brackets", async () => {
        expect(await keyOn("http://[fd00::5]:8080", "[fd00::5]")).toBe("a-shared-secret");
        expect(await keyOn("http://[fd00::6]:8080", "[fd00::5]")).toBeNull();
    });

    it("compares an entry as the URL parser writes the host, so an expanded IPv6 address or a Unicode name matches", async () => {
        expect(await keyOn("http://[fd00:0:0:0:0:0:0:5]:8080", "[fd00:0:0:0:0:0:0:5]")).toBe("a-shared-secret");
        expect(await keyOn("http://[fd00::5]:8080", "[FD00:0:0:0:0:0:0:5]")).toBe("a-shared-secret");
        expect(await keyOn("http://b\u00fccher.internal:8080", "b\u00fccher.internal")).toBe("a-shared-secret");
    });

    it("never matches an entry the parser reads as more than a host", async () => {
        expect(await keyOn("http://api:8080", "api?x")).toBeNull();
        expect(await keyOn("http://api:8080", "api#x")).toBeNull();
    });

    it("withholds it from a listed host when the URL carries a user name, and keeps https as it was", async () => {
        expect(await keyOn("http://user:pw@api:8080", "api")).toBeNull();
        expect(await keyOn("https://cms.example", "api")).toBe("a-shared-secret");
        expect(await keyOn("ftp://api", "api")).toBeNull();
    });
});

/*
 * Redemption keeps the same rule. The share route hands the environment's key to `redeemShareLink`
 * as the caller's, so a check that lived only in `headers` would be undone there, and a CMS reached
 * by container name over plain http would get the key in the clear.
 */
describe("a redemption sends the renderer key only on a channel that protects it", () => {
    afterEach(() => vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", ""));
    async function keyOn(cmsUrl: string, trusted?: string): Promise<string | null> {
        const fetcher = answer(200, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
        vi.stubGlobal("fetch", fetcher);
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", trusted ?? "");
        const config = defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl });
        await redeemShareLink(config, "share-key-for-tests-0123456789", Date.now(), { rendererKey: "a-shared-secret" });
        // An unsafe channel gets no request at all, so no key went anywhere.
        if (fetcher.mock.calls.length === 0) return null;
        expect(fetcher.mock.calls).toHaveLength(1);
        const init = fetcher.mock.calls[0][1] as RequestInit;
        return new Headers(init.headers).get("X-Barako-Renderer-Key");
    }

    it("sends it to an https CMS", async () => {
        expect(await keyOn("https://cms.example")).toBe("a-shared-secret");
    });

    it("sends it to http on loopback", async () => {
        expect(await keyOn("http://127.0.0.1:5000")).toBe("a-shared-secret");
        expect(await keyOn("http://localhost:5000")).toBe("a-shared-secret");
    });

    it("withholds it from plain http anywhere else, a container name included", async () => {
        expect(await keyOn("http://barakocms-cms-api-1:8080")).toBeNull();
        expect(await keyOn("http://10.0.0.5:5000")).toBeNull();
    });

    it("sends no request at all to a plain http host that is neither loopback nor listed, and answers as for an unreachable CMS", async () => {
        const fetcher = answer(200, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
        vi.stubGlobal("fetch", fetcher);
        for (const trusted of ["", "other", "api.example.com"]) {
            vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", trusted);
            const config = defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl: "http://api.example.com:8080" });
            expect(await redeemShareLink(config, "share-key-for-tests-0123456789")).toEqual(trusted === "api.example.com" ? { kind: "valid", expiresAt: expect.any(Number) } : { kind: "failed" });
            expect(await openShareLink(config, "share-key-for-tests-0123456789")).toEqual({ kind: "failed" });
        }
        // Only the listed host was asked, and only by redeem: open answered with a body that is not an open answer.
        expect(fetcher.mock.calls.map((c) => String(c[0]))).toEqual([
            "http://api.example.com:8080/api/public/site/share-links/redeem",
            "http://api.example.com:8080/api/public/site/share-links/open",
        ]);
    });

    it("sends the link key in the body to a listed host, for a redemption and for opening a link", async () => {
        vi.stubEnv("CMS_TRUSTED_HTTP_HOSTS", "api");
        const fetcher = answer(200, { scope: "site", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
        vi.stubGlobal("fetch", fetcher);
        const config = defineConfig({ site: { name: "Test", url: "https://test.example" }, cmsUrl: "http://api:8080" });
        expect(await redeemShareLink(config, "share-key-for-tests-0123456789")).toMatchObject({ kind: "valid" });
        expect(await openShareLink(config, "share-key-for-tests-0123456789")).toMatchObject({ kind: "site" });
        expect(fetcher.mock.calls).toHaveLength(2);
        for (const call of fetcher.mock.calls) expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ key: "share-key-for-tests-0123456789" });
    });

    it("sends it to a container name once CMS_TRUSTED_HTTP_HOSTS lists it, and to no other", async () => {
        expect(await keyOn("http://barakocms-cms-api-1:8080", "barakocms-cms-api-1")).toBe("a-shared-secret");
        expect(await keyOn("http://barakocms-cms-api-1:8080", "api")).toBeNull();
        expect(await keyOn("http://api.example.com", "api")).toBeNull();
    });
});

/*
 * A slug is one path segment. `.` and `..`, typed or percent-encoded, are the two a URL parser
 * resolves away, which would send the read to a different endpoint on the CMS. They name no entry.
 */
describe("a slug that is a dot segment", () => {
    const DOTS = [".", "..", "%2e", "%2E", "%2e%2e", "%2E%2E", ".%2e", "%2E."];

    afterEach(() => forgetCachedReads());

    it.each(DOTS)("reads %s as no entry, without asking the CMS", async (slug) => {
        const fetch = answer(200, { id: "not-an-entry", data: {} });
        vi.stubGlobal("fetch", fetch);

        await expect(bySlug(config, "post", slug)).resolves.toBeNull();
        await expect(bySlugPreview(config, "post", slug, "preview-token")).resolves.toBeNull();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("still reads a slug with dots in it, encoded as one segment", async () => {
        const fetch = answer(200, { id: "e1", data: {} });
        vi.stubGlobal("fetch", fetch);

        await expect(bySlug(config, "post", "v1.2")).resolves.toMatchObject({ id: "e1" });
        await bySlug(config, "post", "a/../b");

        expect(fetch).toHaveBeenCalledTimes(2);
        const urls = fetch.mock.calls.map(([url]) => String(url));
        expect(urls[0]).toMatch(/\/api\/public\/post\/v1\.2(\?|$)/);
        expect(urls[1]).toMatch(/\/api\/public\/post\/a%2F\.\.%2Fb(\?|$)/);
    });
});

/*
 * The delivery contract (barakoCMS #902). A page renders whatever the number says; a number outside
 * the range this build reads is said in the log, once, and an API that sends none is read as before.
 */
describe("the delivery contract", () => {
    const page = { items: [], page: 1, pageSize: 20, totalItems: 0, totalPages: 0, hasNextPage: false };

    function answering(headers: Record<string, string>) {
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(page), { status: 200, headers })));
    }

    afterEach(() => {
        forgetCachedReads();
        vi.restoreAllMocks();
    });

    it("reads the delivery header, and the admin header from an API that predates the split", () => {
        expect(classifyDeliveryContract(new Headers({ "X-Delivery-Contract-Version": "10" }))).toEqual({ kind: "ok", version: 10 });
        expect(classifyDeliveryContract(new Headers({ "X-Delivery-Contract-Version": "9" }))).toEqual({ kind: "ok", version: 9 });
        expect(classifyDeliveryContract(new Headers({ "X-Delivery-Contract-Version": "8" }))).toEqual({ kind: "ok", version: 8 });
        expect(classifyDeliveryContract(new Headers({ "X-Delivery-Contract-Version": "7" }))).toEqual({ kind: "ok", version: 7 });
        expect(classifyDeliveryContract(new Headers({ "X-Delivery-Contract-Version": "6" }))).toEqual({ kind: "ok", version: 6 });
        expect(classifyDeliveryContract(new Headers({ "X-Api-Contract-Version": "5" }))).toEqual({ kind: "ok", version: 5 });
        expect(classifyDeliveryContract(new Headers({ "X-Api-Contract-Version": "9", "X-Delivery-Contract-Version": "11" }))).toEqual({
            kind: "api-newer",
            version: 11,
        });
    });

    it("counts a missing or unreadable header as absent", () => {
        expect(classifyDeliveryContract(new Headers())).toEqual({ kind: "absent" });
        expect(classifyDeliveryContract(new Headers({ "X-Delivery-Contract-Version": "six" }))).toEqual({ kind: "absent" });
    });

    it("says once, plainly, that the API is newer, and still answers the read", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        answering({ "X-Delivery-Contract-Version": "11" });

        await expect(list(config, "post")).resolves.toMatchObject({ items: [] });
        await list(config, "post", { page: 2 });

        const said = warn.mock.calls.filter(([m]) => String(m).includes("delivery contract 11"));
        expect(said).toHaveLength(1);
        expect(String(said[0][0])).toContain("upgrade barakoPress");
    });

    it("says nothing for a number in range, or for an API that sends none", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        answering({ "X-Delivery-Contract-Version": "8" });
        await list(config, "post");
        answering({ "X-Delivery-Contract-Version": "7" });
        await list(config, "post", { page: 2 });
        answering({});
        await list(config, "post", { page: 3 });

        expect(warn.mock.calls.filter(([m]) => String(m).includes("delivery contract"))).toEqual([]);
    });
});
