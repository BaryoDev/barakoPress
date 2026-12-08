#!/usr/bin/env node
// Renders a post whose body places two blocks between its paragraphs, through the real compiled
// package (dist, built by npm run build:package first) and the real detail route, and writes it as
// one HTML file for body-blocks.component.pw.ts to load with page.setContent. Run as plain Node
// under the next stub loader, the same way the other fixture builders are.
//
// The entry has two blocks the body places and two it does not, which are drawn after the view as
// a list, so the browser can measure the gap a block gets in a list and the gap a placed one gets.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { prerender } from "react-dom/static";

import { defineConfig } from "../dist/config.js";
import { createCollectionDetail } from "../dist/screens/collection.js";

const here = dirname(fileURLToPath(import.meta.url));

const STORY = [
    "First paragraph of the story.",
    "{{block:one}}",
    "Second paragraph of the story.",
    "{{block:two}}",
    "Third paragraph of the story.",
].join("\n\n");

const text = (value, id) => ({ ...(id ? { id } : {}), type: "text", props: { value } });
const BLOCKS = [text("Placed one", "one"), text("Placed two", "two"), text("Listed A"), text("Listed B")];

const config = defineConfig({
    site: { name: "Body blocks", url: "https://body.example" },
    cmsUrl: "http://cms.test",
    collections: {
        pieces: {
            type: "piece",
            route: "/pieces",
            layout: "article",
            blocksField: "Blocks",
            fields: { title: "Headline", slug: "Permalink", body: "Story" },
        },
    },
});

globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/public/piece/piece") {
        return Response.json({ id: "p1", slug: "piece", data: { Headline: "A piece", Permalink: "piece", Story: STORY, Blocks: BLOCKS } });
    }
    return new Response("", { status: 404 });
};

const errors = [];
const Detail = createCollectionDetail(config, "pieces");
const { prelude } = await prerender(await Detail({ params: Promise.resolve({ slug: "piece" }) }), { onError: (e) => void errors.push(e) });
if (errors.length > 0) throw errors[0];
const body = await new Response(prelude).text();

writeFileSync(
    join(here, "body-blocks.generated.html"),
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0">${body}</body></html>`,
);
