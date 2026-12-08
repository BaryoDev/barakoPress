/*
 * What a reader sees when a theme names a dark variant, measured in a browser.
 *
 * The claim is that the first paint is right with no script: a dark system gets the dark variant
 * from the media block alone, a stored choice wins over the system once the head script has run,
 * and the base theme picked on a dark system stays the base theme. A string match on the CSS cannot
 * say which rule wins, so this reads the computed background of the page in each state.
 *
 * The CSS and the script under test are what the compiled package emits (`dist`, built by
 * `npm run build:package`), not a copy. `npm run look:components` runs this file with the others.
 */

import { expect, test, type Browser, type Page } from "@playwright/test";

import { variantScript, VARIANT_BASE, VARIANT_STORAGE_KEY } from "../dist/screens/theme-variants.js";
import { resolveTheme, themeVariablesCss } from "../dist/theme.js";

const theme = resolveTheme({
    darkVariant: "dark",
    variants: { dark: { pageBg: "#101010" }, sepia: { pageBg: "#f4ecd8" } },
});
const SCRIPT = variantScript(theme) ?? "";

const BASE = "rgb(250, 250, 252)";
const DARK = "rgb(16, 16, 16)";
const SEPIA = "rgb(244, 236, 216)";

const PAGE = `<!doctype html><html><head><style>${themeVariablesCss(theme)}body{margin:0;background:var(--background)}
:root[data-theme-variant="_base"]{--is-base:yes}@media not (prefers-color-scheme: dark){:root:not([data-theme-variant]){--is-base:yes}}</style>
<script>${SCRIPT}</script></head><body>
<button type="button" data-theme-variant-set="">Light</button>
<button type="button" data-theme-variant-set="dark">Dark</button>
<button type="button" data-theme-variant-set="sepia">Sepia</button>
</body></html>`;

/** A page at a real origin, so localStorage exists, with a stored choice in place before any script runs. */
async function visit(
    browser: Browser,
    options: { colorScheme: "light" | "dark"; javaScriptEnabled?: boolean; stored?: string },
): Promise<Page> {
    const context = await browser.newContext({
        colorScheme: options.colorScheme,
        javaScriptEnabled: options.javaScriptEnabled ?? true,
    });
    if (options.stored !== undefined) {
        await context.addInitScript(
            ([key, value]) => {
                if (!localStorage.getItem(key)) localStorage.setItem(key, value);
            },
            [VARIANT_STORAGE_KEY, options.stored],
        );
    }
    const page = await context.newPage();
    await page.route("http://press.test/", (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
    await page.goto("http://press.test/");
    return page;
}

const background = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
/** Whether a rule under the selectors the docs give for "the base theme" applies. */
const isBase = (page: Page) =>
    page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--is-base").trim() === "yes");
const attribute = (page: Page) => page.evaluate(() => document.documentElement.getAttribute("data-theme-variant"));

test("nothing stored on a light system is the base theme", async ({ browser }) => {
    const page = await visit(browser, { colorScheme: "light" });

    expect(await background(page)).toBe(BASE);
    expect(await attribute(page)).toBeNull();
    expect(await isBase(page)).toBe(true);
});

test("nothing stored on a dark system is the dark variant, with JavaScript off", async ({ browser }) => {
    const page = await visit(browser, { colorScheme: "dark", javaScriptEnabled: false });

    expect(await background(page)).toBe(DARK);
    expect(await isBase(page)).toBe(false);
});

test("nothing stored on a dark system is the dark variant with the script run, and follows the system", async ({ browser }) => {
    const page = await visit(browser, { colorScheme: "dark" });

    expect(await background(page)).toBe(DARK);
    expect(await attribute(page)).toBeNull();
    expect(await isBase(page)).toBe(false);
    await page.emulateMedia({ colorScheme: "light" });
    expect(await background(page)).toBe(BASE);
    expect(await isBase(page)).toBe(true);
});

test("a stored variant wins over the system, on either", async ({ browser }) => {
    for (const colorScheme of ["dark", "light"] as const) {
        const page = await visit(browser, { colorScheme, stored: "sepia" });

        expect(await background(page)).toBe(SEPIA);
        expect(await attribute(page)).toBe("sepia");
        expect(await isBase(page)).toBe(false);
    }
});

test("the base theme stored on a dark system stays the base theme", async ({ browser }) => {
    const page = await visit(browser, { colorScheme: "dark", stored: VARIANT_BASE });

    expect(await background(page)).toBe(BASE);
    expect(await attribute(page)).toBe(VARIANT_BASE);
    expect(await isBase(page)).toBe(true);
});

test("picking the base theme on a dark system sticks across a reload", async ({ browser }) => {
    const page = await visit(browser, { colorScheme: "dark" });
    expect(await background(page)).toBe(DARK);

    await page.getByRole("button", { name: "Light" }).click();
    expect(await background(page)).toBe(BASE);
    expect(await isBase(page)).toBe(true);

    await page.reload();
    expect(await background(page)).toBe(BASE);
    expect(await isBase(page)).toBe(true);

    await page.getByRole("button", { name: "Dark" }).click();
    await page.reload();
    expect(await background(page)).toBe(DARK);
    expect(await attribute(page)).toBe("dark");
});
