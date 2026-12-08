/*
 * A block placed between two paragraphs of a post body, measured in a browser.
 *
 * The prose styles give a paragraph a top margin and nothing under it, and zero the first child, so
 * a block with no spacing of its own would touch the paragraph above and the paragraph below would
 * start flush against it. A markup assertion cannot say that: margins collapse, and only a layout
 * does the sum. This reads the boxes and compares the gap above and below a placed block with the
 * gap between two blocks drawn after the view, which is the spacing blocks already have.
 *
 * The page is the real detail route's output (`npm run look:components` builds it with
 * build-body-blocks-fixture.mjs from the compiled package).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));

test("a placed block has the gap above and below it that two listed blocks have between them", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1000, height: 1200 } });
    const page = await context.newPage();
    await page.setContent(readFileSync(join(here, "body-blocks.generated.html"), "utf8"));

    const boxes = await page.evaluate(() => {
        const rect = (el: Element | null) => {
            if (!el) throw new Error("missing element");
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom };
        };
        const holding = (selector: string, words: string) =>
            [...document.querySelectorAll(selector)].filter((el) => el.textContent?.includes(words)).pop() ?? null;
        const block = (words: string) => holding("[data-block]", words);
        return {
            first: rect(holding("p", "First paragraph")),
            one: rect(block("Placed one")),
            second: rect(holding("p", "Second paragraph")),
            two: rect(block("Placed two")),
            third: rect(holding("p", "Third paragraph")),
            a: rect(block("Listed A")),
            b: rect(block("Listed B")),
        };
    });

    const listed = boxes.b.top - boxes.a.bottom;
    const near = (value: number) => Math.abs(value - listed) < 0.5;

    expect(listed, "two listed blocks have a gap").toBeGreaterThan(0);
    expect(near(boxes.one.top - boxes.first.bottom), "gap above the first placed block").toBe(true);
    expect(near(boxes.second.top - boxes.one.bottom), "gap below the first placed block").toBe(true);
    expect(near(boxes.two.top - boxes.second.bottom), "gap above the second placed block").toBe(true);
    expect(near(boxes.third.top - boxes.two.bottom), "gap below the second placed block").toBe(true);

    await context.close();
});
