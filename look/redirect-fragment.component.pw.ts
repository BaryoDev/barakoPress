/*
 * A redirect with an empty fragment in a real browser.
 *
 * The social sign-in callback answers a request that came back with no code, which is what a CMS with
 * its code handoff off sends, with `Location: /path?signin=social#`. That CMS puts the session tokens in
 * the URL fragment, and a browser carries a fragment over a redirect whose `Location` has none. The
 * empty one is meant to replace it. This checks that in the browser the harness runs, against a bare
 * server, with a plain redirect beside it to show the fragment would have followed.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

let server: Server;
let base = "";

test.beforeAll(async () => {
    server = createServer((req, res) => {
        const path = (req.url ?? "").split("?")[0];
        if (path === "/cb") {
            res.writeHead(303, { location: "/done?signin=social#" });
            res.end();
        } else if (path === "/own") {
            res.writeHead(303, { location: "/done?signin=social#profile" });
            res.end();
        } else if (path === "/plain") {
            res.writeHead(303, { location: "/done?signin=social" });
            res.end();
        } else {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end("<!doctype html><title>done</title><p>done</p>");
        }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

test("a redirect with no fragment carries the one it was asked with", async ({ page }) => {
    await page.goto(`${base}/plain#token=abc`);
    expect(await page.evaluate(() => location.pathname)).toBe("/done");
    expect(await page.evaluate(() => location.hash)).toBe("#token=abc");
});

test("a redirect with an empty fragment leaves none on the page it lands on", async ({ page }) => {
    await page.goto(`${base}/cb#token=abc&refresh=def`);
    expect(await page.evaluate(() => location.pathname)).toBe("/done");
    expect(await page.evaluate(() => location.search)).toBe("?signin=social");
    expect(await page.evaluate(() => location.hash)).toBe("");
    expect(page.url()).not.toContain("token");
    expect(page.url()).not.toContain("refresh");
});

test("a redirect that names its own fragment lands on that one, not the one it was asked with", async ({ page }) => {
    await page.goto(`${base}/own#token=abc&refresh=def`);
    expect(await page.evaluate(() => location.pathname)).toBe("/done");
    expect(await page.evaluate(() => location.hash)).toBe("#profile");
    expect(page.url()).not.toContain("token");
});
