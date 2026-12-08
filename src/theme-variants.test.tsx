import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toneOf } from "./blocks/tokens.js";
import { resolveRecipeValue } from "./recipes.js";
import {
    ThemeVariantSwitch,
    VARIANT_BASE,
    VARIANT_STORAGE_KEY,
    variantScript,
    VariantScript,
} from "./screens/theme-variants.js";
import {
    darkVariantFrom,
    DEFAULT_THEME,
    forgetThemeWarnings,
    liveTheme,
    resolveTheme,
    themeVariablesCss,
    TONE_NAME,
    tokensFrom,
    variantsFrom,
    type PressTheme,
} from "./theme.js";

/*
 * Theme variants: named overrides of colour slots, switched in the browser (#80). The page is the
 * same for every visitor, so none of this may depend on a request.
 */

const DARK = { dark: { pageBg: "#101010", ink: "#f5f5f5", accent: "#66aaff" } };

describe("theme variants", () => {
    it("leaves a theme with no variants exactly as it was", () => {
        const theme = resolveTheme(undefined);

        expect(theme).toEqual(DEFAULT_THEME);
        expect(theme.variants).toBeUndefined();
        expect(themeVariablesCss(theme)).toBe(themeVariablesCss(DEFAULT_THEME));
        expect(themeVariablesCss(theme)).not.toContain("data-theme-variant");
        expect(variantScript(theme)).toBeNull();
        expect(renderToStaticMarkup(<VariantScript theme={theme} />)).toBe("");
        expect(renderToStaticMarkup(<ThemeVariantSwitch theme={theme} />)).toBe("");
    });

    it("writes each variant as a rule keyed on the root attribute, after the base rule", () => {
        const css = themeVariablesCss(resolveTheme({ variants: DARK }));

        const base = css.indexOf(":root{");
        const dark = css.indexOf(':root[data-theme-variant="dark"]{');
        expect(base).toBe(0);
        expect(dark).toBeGreaterThan(base);
        const rule = css.slice(dark, css.indexOf("}", dark));
        expect(rule).toContain("--background:#101010");
        expect(rule).toContain("--foreground:#f5f5f5");
        expect(rule).toContain("--primary:#66aaff");
        // A slot the variant does not name keeps the base colour.
        expect(rule).toContain(`--border:${DEFAULT_THEME.colors.hairline}`);
    });

    it("keeps the base theme's own colours when variants are named", () => {
        const theme = resolveTheme({ variants: DARK });

        expect(theme.colors).toEqual(DEFAULT_THEME.colors);
    });

    it("drops names, slots and colours it cannot trust", () => {
        const variants = variantsFrom(undefined, {
            "Bad Name": { accent: "#fff" },
            'x"]{}</style>': { accent: "#fff" },
            ok: { accent: "red;}</style>", nonsense: "#fff", ink: "#000" },
            empty: { accent: "not a colour!" },
            notAnObject: "#fff",
        });

        expect(Object.keys(variants ?? {})).toEqual(["ok"]);
        expect(variants?.ok).toEqual({ ink: "#000" });
    });

    it("lets a tenant replace a configured variant by name and add others", () => {
        const base = resolveTheme({ variants: DARK }).variants;
        const merged = variantsFrom(base, { dark: { ink: "#fff" }, sepia: { pageBg: "#f4ecd8" } });

        expect(Object.keys(merged ?? {}).sort()).toEqual(["dark", "sepia"]);
        expect(merged?.dark).toEqual({ ink: "#fff" });
    });

    it("keeps the configured variants when the tenant names none", () => {
        const base = resolveTheme({ variants: DARK }).variants;

        expect(variantsFrom(base, undefined)).toEqual(base);
        expect(variantsFrom(base, { dark: { accent: "nope!" } })).toEqual(base);
    });

    it("caps how many a tenant can name", () => {
        const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`v${i}`, { accent: "#fff" }]));

        expect(Object.keys(variantsFrom(undefined, many) ?? {})).toHaveLength(12);
    });

    it("counts an inherited object name against the cap, not as an existing variant", () => {
        const full = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`v${i}`, { accent: "#fff" }]));
        const merged = variantsFrom(full, { constructor: { accent: "#000" } });

        expect(Object.keys(merged ?? {})).toHaveLength(12);
        expect(Object.hasOwn(merged ?? {}, "constructor")).toBe(false);
    });

    it("puts the switch in the head as a script that depends on nothing per request", () => {
        const theme = resolveTheme({ variants: DARK });
        const source = variantScript(theme);

        expect(source).not.toBeNull();
        expect(source).toContain('["dark"]');
        expect(source).toContain("localStorage");
        expect(source).toContain("press-theme-variant");
        expect(source).not.toContain("cookie");
        expect(renderToStaticMarkup(<VariantScript theme={theme} />)).toContain("<script>");
    });

    it("renders a control for the base theme and one per variant", () => {
        const html = renderToStaticMarkup(
            <ThemeVariantSwitch theme={resolveTheme({ variants: { ...DARK, sepia: { pageBg: "#f4ecd8" } } })} />,
        );

        expect(html).toContain('data-theme-variant-set=""');
        expect(html).toContain('data-theme-variant-set="dark"');
        expect(html).toContain('data-theme-variant-set="sepia"');
        expect(html.match(/<button/g)).toHaveLength(3);
    });
});

/*
 * A dark variant: the one variant used when the visitor's system prefers dark and the visitor has
 * picked nothing. The golden file holds what this code wrote before the setting existed, for a theme
 * with variants and for a theme with none; a theme with no dark variant has to keep writing it.
 */

type Written = { css: string; script: string | null };
const golden = JSON.parse(
    readFileSync(new URL("../test/theme-variants.golden.json", import.meta.url), "utf8"),
) as { none: Written; variants: Written; withDark: Written };

const WITH_TOKENS = {
    dark: { pageBg: "#101010", ink: "#f5f5f5", tokens: { accent: "#FF8A65" } },
    sepia: { pageBg: "#f4ecd8" },
};
const ATTRIBUTE_RULE = /:root\[data-theme-variant="dark"\]\{([^}]*)\}/;
const MEDIA = "@media (prefers-color-scheme:dark){:root:not([data-theme-variant]){";

function darkTheme(): PressTheme {
    return resolveTheme({ tokens: { accent: "#E4572E" }, darkVariant: "dark", variants: WITH_TOKENS });
}

/** The head script run against a fake page. It must never ask the system for its scheme: CSS does. */
function visit(source: string, stored: string | null) {
    const attributes = new Map<string, string>();
    const storage = new Map<string, string>();
    if (stored !== null) storage.set(VARIANT_STORAGE_KEY, stored);
    let click: ((event: unknown) => void) | undefined;
    const document = {
        documentElement: {
            setAttribute: (name: string, value: string) => void attributes.set(name, value),
            removeAttribute: (name: string) => void attributes.delete(name),
        },
        addEventListener: (type: string, listener: (event: unknown) => void) => {
            if (type === "click") click = listener;
        },
    };
    const localStorage = {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => void storage.set(key, value),
        removeItem: (key: string) => void storage.delete(key),
    };
    const matchMedia = () => {
        throw new Error("the script read the system scheme");
    };
    new Function("document", "localStorage", "matchMedia", source)(document, localStorage, matchMedia);
    return {
        attribute: () => attributes.get("data-theme-variant") ?? null,
        stored: () => storage.get(VARIANT_STORAGE_KEY) ?? null,
        press: (name: string) =>
            click?.({ target: { closest: () => ({ getAttribute: () => name }) } }),
    };
}

/**
 * Which `--background` the stylesheet gives the root: the base rule, the rule for the attribute when
 * it names a variant, or the media block when the system is dark and there is no attribute.
 */
function background(css: string, attribute: string | null, systemDark: boolean): string {
    const of = (rule: string | undefined) => /--background:([^;}]*)/.exec(rule ?? "")?.[1];
    const base = of(css.slice(0, css.indexOf("}")));
    const variant = attribute === null ? undefined : css.match(new RegExp(`:root\\[data-theme-variant="${attribute}"\\]\\{([^}]*)\\}`))?.[1];
    const media = css.includes(MEDIA) ? css.slice(css.indexOf(MEDIA) + MEDIA.length) : undefined;
    if (variant !== undefined) return of(variant) ?? "";
    if (systemDark && attribute === null && media !== undefined) return of(media) ?? "";
    return base ?? "";
}

describe("a dark variant", () => {
    beforeEach(() => {
        forgetThemeWarnings();
        vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it("keeps writing what it wrote before for a theme with variants and no dark variant", () => {
        const theme = resolveTheme({ tokens: { accent: "#E4572E" }, variants: { dark: { pageBg: "#101010", ink: "#f5f5f5" }, sepia: { pageBg: "#f4ecd8" } } });

        expect(theme.darkVariant).toBeUndefined();
        expect(themeVariablesCss(theme)).toBe(golden.variants.css);
        expect(variantScript(theme)).toBe(golden.variants.script);
    });

    it("keeps writing what it wrote before for a theme with no variants", () => {
        const theme = resolveTheme(undefined);

        expect(themeVariablesCss(theme)).toBe(golden.none.css);
        expect(variantScript(theme)).toBeNull();
    });

    it("writes the media block after the variant rules and before the registered properties", () => {
        const css = themeVariablesCss(darkTheme());
        const rule = ATTRIBUTE_RULE.exec(css)?.[1];

        expect(css).toBe(golden.withDark.css);
        expect(rule).toBeDefined();
        expect(css).toContain(`${MEDIA}${rule}}}`);
        expect(css.indexOf(MEDIA)).toBeGreaterThan(css.indexOf(':root[data-theme-variant="sepia"]'));
        expect(css.indexOf(MEDIA)).toBeLessThan(css.indexOf("@property"));
        expect(css.split("@media")).toHaveLength(2);
    });

    it("writes a variant's tokens in its own rule and in the media block, and not in the other variants", () => {
        const css = themeVariablesCss(darkTheme());
        const sepia = /:root\[data-theme-variant="sepia"\]\{([^}]*)\}/.exec(css)?.[1];

        expect(ATTRIBUTE_RULE.exec(css)?.[1]).toContain("--t-accent:#FF8A65");
        expect(css.slice(css.indexOf("@media"))).toContain("--t-accent:#FF8A65");
        expect(css.slice(0, css.indexOf(":root[data-theme-variant"))).toContain("--t-accent:#E4572E");
        expect(sepia).not.toContain("--t-");
    });

    it("writes the media block for a variant that only has tokens", () => {
        const theme = resolveTheme({ darkVariant: "night", variants: { night: { tokens: { gutter: "32px" } } } });
        const css = themeVariablesCss(theme);

        expect(theme.variants?.night).toEqual({ tokens: { gutter: "32px" } });
        expect(css).toContain(':root[data-theme-variant="night"]{');
        expect(css.slice(css.indexOf("@media"))).toContain("--t-gutter:32px");
    });

    it("drops a dark variant that names no variant, says so once, and writes no media block", () => {
        const theme = resolveTheme({ darkVariant: "night", variants: DARK });
        resolveTheme({ darkVariant: "night", variants: DARK });

        expect(theme.darkVariant).toBeUndefined();
        expect(themeVariablesCss(theme)).not.toContain("@media");
        expect(variantScript(theme)).not.toContain("_base");
        expect(console.warn).toHaveBeenCalledTimes(1);
        expect(console.warn).toHaveBeenCalledWith(
            'theme: darkVariant "night" is not one of the theme\'s variants, so it is ignored',
        );
    });

    it("drops a dark variant when the theme has no variants", () => {
        const theme = resolveTheme({ darkVariant: "dark" });

        expect(theme.darkVariant).toBeUndefined();
        expect(themeVariablesCss(theme)).toBe(golden.none.css);
        expect(console.warn).toHaveBeenCalledTimes(1);
    });

    it("drops a token a variant lists the way the theme's own tokens are dropped", () => {
        const listed = {
            "bad name": "#fff",
            "ok-1": "#abcdef",
            gradient: "url(http://x/y)",
            tall: "9999999px",
            "": "#fff",
            nested: { a: "#fff" },
        };
        const variants = variantsFrom(undefined, { dark: { pageBg: "#101010", tokens: listed } });

        expect(variants?.dark.tokens).toEqual({ "ok-1": "#abcdef" });
        expect(variants?.dark.tokens).toEqual(tokensFrom(undefined, listed));
        expect(variantsFrom(undefined, { dark: { tokens: { gradient: "url(http://x/y)" } } })).toBeUndefined();
    });

    it("never lets a name or a value from a setting out of the declaration or the style element", () => {
        const theme = resolveTheme({
            darkVariant: "dark",
            variants: {
                dark: {
                    pageBg: "#101010",
                    ink: "red;}</style><script>alert(1)</script>",
                    tokens: {
                        a: "red;}</style>",
                        b: "red /* x */",
                        c: "url(javascript:alert(1))",
                        d: "expression(alert(1))",
                        e: "@import 'x'",
                        "f}": "#fff",
                        "g;h": "#fff",
                        fine: "#00ff00",
                    },
                },
                'x"]{}</style>': { pageBg: "#fff" },
            },
        });
        const css = themeVariablesCss(theme);
        const script = variantScript(theme) ?? "";

        expect(Object.keys(theme.variants ?? {})).toEqual(["dark"]);
        expect(css).toContain("--t-fine:#00ff00");
        for (const text of [css, script]) {
            expect(text).not.toMatch(/<\/style|<\/script|<script|url\(|expression|@import|\/\*|x"\]/i);
        }
        for (const name of ["a", "b", "c", "d", "e", "f}", "g;h"]) expect(css).not.toContain(`--t-${name}:`);
    });

    it("leaves out of the stylesheet and the script what a hand built theme names unsafely", () => {
        const hostile = 'x"]{}</style><script>';
        const theme: PressTheme = {
            ...darkTheme(),
            darkVariant: hostile,
            variants: {
                dark: { pageBg: "#101010", tokens: { "a}": "#fff", "b;c": "#fff", fine: "red;}</style>" } },
                [hostile]: { pageBg: "#fff" },
            },
        };
        const css = themeVariablesCss(theme);
        const script = variantScript(theme) ?? "";

        expect(css).not.toContain("@media");
        expect(css).not.toMatch(/x"\]|<\/style|<script|--t-a\}|--t-b;c/);
        expect(css).not.toContain("--t-fine");
        expect(script).not.toMatch(/x"|<\/script|<script/);
        expect(script).toContain('["dark"]');
        // The hostile name is not a variant, so the script is the one a theme with no dark variant gets.
        expect(script).toBe(variantScript({ ...theme, darkVariant: undefined }));
        expect(script).not.toContain(VARIANT_BASE);
    });

    it("leaves a hand built theme's unsafe names out of the switch", () => {
        const hostile = 'x"]{}</style><script>';
        const theme: PressTheme = {
            ...darkTheme(),
            variants: { dark: { pageBg: "#101010" }, [hostile]: { pageBg: "#fff" } },
        };
        const html = renderToStaticMarkup(<ThemeVariantSwitch theme={theme} />);

        expect(html).not.toContain("script");
        expect(html).not.toContain("x&quot;");
        expect(html.match(/<button/g)).toHaveLength(2);
    });

    it("marks the base theme with a value no variant name can have", () => {
        expect(TONE_NAME.test(VARIANT_BASE)).toBe(false);
        expect(variantsFrom(undefined, { [VARIANT_BASE]: { pageBg: "#fff" } })).toBeUndefined();
    });

    it("follows the stylesheet and the script in the four states", () => {
        const css = themeVariablesCss(darkTheme());
        const source = variantScript(darkTheme()) ?? "";
        const state = (stored: string | null, systemDark: boolean) =>
            background(css, visit(source, stored).attribute(), systemDark);

        // Nothing picked: the base theme on a light system, the dark variant on a dark one.
        expect(state(null, false)).toBe(DEFAULT_THEME.colors.pageBg);
        expect(state(null, true)).toBe("#101010");
        // A variant picked wins, on either system.
        expect(state("sepia", true)).toBe("#f4ecd8");
        expect(state("sepia", false)).toBe("#f4ecd8");
        expect(state("dark", false)).toBe("#101010");
        // The base theme picked on a dark system stays the base theme.
        expect(state(VARIANT_BASE, true)).toBe(DEFAULT_THEME.colors.pageBg);
        expect(state(VARIANT_BASE, false)).toBe(DEFAULT_THEME.colors.pageBg);
    });

    it("sets no attribute for a visitor who picked nothing, so the system decides in the stylesheet", () => {
        const source = variantScript(darkTheme()) ?? "";

        expect(visit(source, null).attribute()).toBeNull();
        expect(visit(source, "gone").attribute()).toBeNull();
        expect(visit(source, VARIANT_BASE).attribute()).toBe(VARIANT_BASE);
        expect(visit(source, "sepia").attribute()).toBe("sepia");
    });

    it("stores the base theme as a choice when a control picks it, and any variant as itself", () => {
        const page = visit(variantScript(darkTheme()) ?? "", "sepia");

        page.press("");
        expect(page.attribute()).toBe(VARIANT_BASE);
        expect(page.stored()).toBe(VARIANT_BASE);
        page.press("dark");
        expect(page.attribute()).toBe("dark");
        expect(page.stored()).toBe("dark");
        page.press("");
        expect(visit(variantScript(darkTheme()) ?? "", page.stored()).attribute()).toBe(VARIANT_BASE);
    });

    it("clears the choice, as it always did, when a control picks the base theme and there is no dark variant", () => {
        const source = variantScript(resolveTheme({ variants: DARK })) ?? "";
        const page = visit(source, "dark");

        expect(page.attribute()).toBe("dark");
        page.press("");
        expect(page.attribute()).toBeNull();
        expect(page.stored()).toBeNull();
        expect(visit(source, VARIANT_BASE).attribute()).toBeNull();
    });

    it("drops a dark variant named like something an object inherits", () => {
        for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
            expect(darkVariantFrom(undefined, { dark: { pageBg: "#101010" } }, name)).toBeUndefined();
            expect(resolveTheme({ darkVariant: name, variants: DARK }).darkVariant).toBeUndefined();
        }
        expect(darkVariantFrom("toString", { dark: { pageBg: "#101010" } }, undefined)).toBeUndefined();
    });

    it("writes a long name to the log cut at forty characters", () => {
        resolveTheme({ darkVariant: "n".repeat(100), variants: DARK });

        expect(console.warn).toHaveBeenCalledWith(
            `theme: darkVariant "${"n".repeat(40)}" is not one of the theme's variants, so it is ignored`,
        );
    });

    it("bounds what it remembers of what it said, and says a message again once that is emptied", () => {
        const say = (name: string) => darkVariantFrom(undefined, { dark: { pageBg: "#101010" } }, name);

        say("first");
        say("first");
        expect(console.warn).toHaveBeenCalledTimes(1);
        // 199 more fill the set to its cap of 200, and the next one empties it before it is added.
        for (let i = 0; i < 200; i++) say(`other-${i}`);
        expect(console.warn).toHaveBeenCalledTimes(201);
        say("first");
        expect(console.warn).toHaveBeenCalledTimes(202);
    });

    it("has a tone or a recipe that names a colour slot follow a variant", () => {
        const theme = liveTheme(
            resolveTheme({
                tones: { band: { ink: "ink", bg: "pageBg", edge: "hairline" } },
                variants: { dark: { pageBg: "#101010", ink: "#f5f5f5" } },
            }),
        );

        expect(toneOf(theme, "band")).toMatchObject({
            ink: `var(--bp-c-ink,${DEFAULT_THEME.colors.ink})`,
            bg: `var(--bp-c-page-bg,${DEFAULT_THEME.colors.pageBg})`,
        });
        expect(resolveRecipeValue(theme, "{colors.accent}")).toBe(`var(--bp-c-accent,${DEFAULT_THEME.colors.accent})`);
    });

    it("keeps the written value for a tone or a recipe that names a token, even one named like a slot", () => {
        const theme = liveTheme(
            resolveTheme({
                tokens: { accent: "#E4572E", brand: "#123456" },
                tones: { band: { ink: "accent", bg: "brand", edge: "hairline" } },
                variants: { dark: { accent: "#ff0000", tokens: { accent: "#FF8A65", brand: "#abcdef" } } },
            }),
        );

        // The token is looked up before the slot, and both are the written value on the server.
        expect(toneOf(theme, "band")).toMatchObject({ ink: "#E4572E", bg: "#123456" });
        expect(resolveRecipeValue(theme, "{accent}")).toBe("#E4572E");
        expect(resolveRecipeValue(theme, "{brand}")).toBe("#123456");
    });
});
