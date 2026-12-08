import type { CSSProperties, ReactNode } from "react";
import { TONE_NAME, VARIANT_ATTRIBUTE, type PressTheme } from "../theme.js";

/*
 * The client-side switch for theme variants.
 *
 * Nothing here is per visitor on the server. The page is rendered once, with every variant's
 * colours in the stylesheet, so it stays in the shared render cache. A small script in the head
 * reads the visitor's choice from localStorage before the body paints and sets one attribute on the
 * root element; the stylesheet does the rest. A control is any element carrying
 * `data-theme-variant-set="<name>"`, and an empty name goes back to the base theme.
 *
 * A theme with a dark variant has the stylesheet follow the system when the attribute is absent, so
 * choosing the base theme has to leave a mark, or a visitor on a dark system could never keep it.
 * That mark is `VARIANT_BASE`, stored under the same key and set on the same attribute. It starts
 * with an underscore, which a variant name cannot, so it never names a variant. A theme with no dark
 * variant writes none of this and behaves as it always did.
 */

export const VARIANT_STORAGE_KEY = "press-theme-variant";
export const VARIANT_SET_ATTRIBUTE = `${VARIANT_ATTRIBUTE}-set`;
export const VARIANT_BASE = "_base";

/** The variant names a theme can write: plain words only, since they go into a selector and a script. */
function variantNames(theme: PressTheme): string[] {
    return Object.keys(theme.variants ?? {}).filter((name) => TONE_NAME.test(name));
}

/** The script for a theme, or null when the theme names no variants. Names are already plain words. */
export function variantScript(theme: PressTheme): string | null {
    const names = variantNames(theme);
    if (names.length === 0) return null;
    const dark = theme.darkVariant !== undefined && names.includes(theme.darkVariant);
    const list = JSON.stringify(names);
    const attr = JSON.stringify(VARIANT_ATTRIBUTE);
    const control = JSON.stringify(`[${VARIANT_SET_ATTRIBUTE}]`);
    const key = JSON.stringify(VARIANT_STORAGE_KEY);
    const mark = dark ? `,b=${JSON.stringify(VARIANT_BASE)}` : "";
    const known = dark ? "(n.indexOf(v)>-1||v===b)" : "n.indexOf(v)>-1";
    const base = dark ? "if(!v)v=b;" : "";
    return (
        `(function(){var n=${list},k=${key},a=${attr},d=document.documentElement${mark};` +
        `function s(v){if(v&&${known})d.setAttribute(a,v);else d.removeAttribute(a)}` +
        `try{s(localStorage.getItem(k))}catch(e){}` +
        `document.addEventListener("click",function(e){var t=e.target&&e.target.closest&&e.target.closest(${control});` +
        `if(!t)return;var v=t.getAttribute(${JSON.stringify(VARIANT_SET_ATTRIBUTE)})||"";${base}s(v);` +
        `try{if(v&&${known})localStorage.setItem(k,v);else localStorage.removeItem(k)}catch(x){}})})()`
    );
}

export function VariantScript({ theme }: { theme: PressTheme }) {
    const source = variantScript(theme);
    return source ? <script dangerouslySetInnerHTML={{ __html: source }} /> : null;
}

/**
 * One button per variant, and one for the base theme. Renders nothing when the theme has no
 * variants, so a site can place it in its layout before any tenant names one.
 */
export function ThemeVariantSwitch({
    theme,
    baseLabel = "Default",
    labels,
    style,
}: {
    theme: PressTheme;
    baseLabel?: string;
    labels?: Readonly<Record<string, string>>;
    style?: CSSProperties;
}): ReactNode {
    const names = variantNames(theme);
    if (names.length === 0) return null;
    return (
        <div role="group" aria-label="Theme" style={style}>
            {[["", baseLabel] as const, ...names.map((name) => [name, labels?.[name] ?? name] as const)].map(
                ([name, label]) => (
                    <button key={name} type="button" {...{ [VARIANT_SET_ATTRIBUTE]: name }}>
                        {label}
                    </button>
                ),
            )}
        </div>
    );
}
