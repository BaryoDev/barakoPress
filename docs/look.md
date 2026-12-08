# The look

## The look is configuration too

The post screen styles itself from `config.theme`, inline, so it renders correctly whether or not you
import `barakopress/styles.css`. That import is optional and a screen that needs it renders unstyled
for anyone who skips it, which is exactly what happened: barakocms.com never imported it, got an
article at x=0 on a blank page, and stopped using the screen at all.

```ts
export const config = defineConfig({
  site:  { name: "Client Three", url: "https://clientthree.example" },
  theme: { colors: { accent: "#008060" }, layout: { prose: "68ch" } },
});
```

Each group merges over the defaults on its own, so setting one colour keeps the other eighteen. The
groups are `colors` (19 role slots, plus six older names kept in step with them until 2.0.0), `fonts`
(`heading`, `body`, `mono`), `radii` (`panel`, `control`, `pill`), `layout` (`prose`, `wide`,
`gutter`, `columnMin`), `space` and `text`. The theme also carries `fontSources`, `asSupplied`,
`tokens`, `tones` and `recipes`, covered below. `DEFAULT_THEME` is exported if you want to read the
values or build a palette from them.

Loading the faces is the site's job, not the engine's. The default theme names Sora, Manrope and
JetBrains Mono with real fallback stacks, and a `<link>` in your root layout is what makes them
arrive. `createSiteLayout` writes that link for you: a family name from Google Fonts, or the
stylesheet named in `theme.fontSources` when the face is not loaded from there, held to
`PRESS_FONT_ORIGINS` either way.

**Three slots**, for what belongs to the site rather than the engine:

```tsx
// headerBackdrop: decoration behind the header band
// beforeBody: a wide band under the header
// afterBody: the foot of the reading column
<PostView
  config={config}
  post={post}
  headerBackdrop={<Bean />}
  beforeBody={<RoleStrip />}
  afterBody={<Newsletter />}
/>
```

They are not a way to compose a post out of arbitrary sections. Anything that has to sit between two
paragraphs belongs in blocks (see [Pages built from blocks](pages.md#pages-built-from-blocks)), because only
the body knows where it goes. `PostView` is `@deprecated` since 0.7.0. `ArticleView`, what `ItemView`
draws for a collection with `layout: "article"`, takes the same three slots.

**A theme that draws the page itself.** A deployment that ports an existing design registers its own
blocks under the built-in type names and ships its own stylesheet. Two things would still be the
engine's, and neither can be undone from a stylesheet because both are inline: the page frame
(`main`, its padding, the title and the breadcrumbs) and the gap between blocks. So:

```tsx
export default createPage(config, blocks, { bare: true });   // only the blocks
```

```css
body { --bp-gap: 0; }   /* every block list, at every level */
```

`bare` is also taken by `createHome` and `createViewerPage`. `--bp-gap` falls back to
`theme.space.lg`, so a site that sets neither renders as it did.

## The faces as custom properties

`createSiteLayout` writes the theme's three faces on the root, inline in the head (through
`themeVariablesCss`), and `barakopress/styles.css` reads them:

| Property | From |
| --- | --- |
| `--bp-font-sans` | `theme.fonts.body` |
| `--bp-font-display` | `theme.fonts.heading` |
| `--bp-font-mono` | `theme.fonts.mono` |

A site's stylesheet reads the same names to follow the theme: `font-family: var(--bp-font-sans)`.

Until 0.11.0 these were `--font-sans`, `--font-display` and `--font-mono`. Those are names a
Tailwind `@theme` block defines, and the head style comes after the site's stylesheet, so the
engine's values replaced the site's own tokens. The engine no longer declares them.

The old names still resolve in 0.11.x, for a stylesheet that reads them and does not define them.
They are registered with `@property`, with the theme's face as the initial value, in the head style
and in `barakopress/styles.css`. An initial value applies only where no declaration sets the
property, so any definition the site has wins: a `:root` rule, a Tailwind `@theme` block, a layer of
its own, before the head style or after it. `look/font-variables.component.pw.ts` measures each of
those in Chromium.

What that means for a site:

- It defines `--font-sans` itself and reads it (a copy of the old `styles.css` does): its own value
  now applies, not the theme's. To keep following `theme.fonts` or the `Fonts` setting, read
  `--bp-font-sans`, `--bp-font-display` and `--bp-font-mono` instead.
- It reads the old names and defines nothing: nothing changes in 0.11.x when the theme's fonts are
  stacks of family names. Rename to `--bp-font-*` before 0.12.0, which drops the registrations.
- Its theme names a font through a variable or a function (`var(--font-inter), sans-serif`, the
  next/font pattern): that value is under `--bp-font-*` only. A registered initial value cannot hold
  a `var()`, so the old name for that role resolves to the default stack (Manrope, Sora or JetBrains
  Mono), not to the theme's font. Read `--bp-font-*` now.
- It set the old names to restyle `barakopress/styles.css` (`:root { --font-sans: "Inter" }`): the
  stylesheet's rules no longer read them, so they draw in the defaults or the theme's faces. Set
  `--bp-font-sans`, `--bp-font-display` and `--bp-font-mono` instead: on the root for a site that
  draws its own head, and on `body` or further in for a site that uses `createSiteLayout`, whose head
  style sets the root after the stylesheet. With `createSiteLayout`, `theme.fonts` is the usual way.
- A browser without `@property` (Firefox before 128, Safari before 16.4) gets no value for the old
  names. The `--bp-font-*` names are plain declarations and work everywhere.

One smaller difference: the old `--font-display` was `"Sora", var(--font-sans)`, so its fallback
followed whatever a site set `--font-sans` to. The registered value is a fixed stack, Sora and then
the default sans stack.

## Tokens and tones

The theme's slots are the engine's roles. A design has its own palette on top of them: a colour per
product, a tint for a badge, a length the design repeats. Those are `Tokens` and `Tones` in the site
settings, or `theme.tokens` and `theme.tones` in `defineConfig`. A tenant's entries merge over the
configured ones name by name.

```json
"Tokens": { "accent": "#E4572E", "cms-ink": "#1D3A8A", "cms-bg": "#E8EEFD", "gutter": "24px", "serif": "'Zilla Slab', Georgia, serif" },
"Tones":  { "cms": { "ink": "cms-ink", "bg": "cms-bg", "edge": "#B9C8F5" } }
```

A token is a name and one value: a colour (checked as `Colors` is), a length or a `clamp()` of three
(checked as `Text` is), or a font stack of plain or quoted family names. A name is a letter, then
letters, digits and hyphens, up to 40. Each token is emitted on the root as `--t-<name>` by
`createSiteLayout` (through `themeVariablesCss`), so a site's stylesheet and its blocks write
`var(--t-accent)` instead of a hex value. A name or a value that fails its check is dropped and the
rest are kept. Up to 200.

A tone is a name and three colours: `ink`, `bg` and `edge` (hairlines and borders). Each is a token
name, a `Colors` slot name, or a colour written out, looked up in that order when the tone is drawn,
so changing a token changes every tone that names it. Text of every kind on the tone is the `ink`,
and a filled accent is the `ink` with the `bg` as its text. A name is lower case letters, digits and
hyphens; a built-in name is refused, since those follow `Colors`. A tone with a colour that resolves
to nothing is dropped. Up to 40.

Every block field that picks a tone offers the site's tones after the built-in six, and a block
stores `"tone": "cms"` the way it stores `"tone": "accent"`. `HeaderTone` and `FooterTone` take them
too. `/api/blocks` lists them on every tone field: a build-time site's own, and on a request-time
site the requesting tenant's, when the route is mounted as `createBlockSchemaRoute(config, blocks)`.

A site that sets neither gets no `--t-` property and no new option anywhere, and renders byte for
byte as it did.

Read time is derived from the body at 200 words a minute, with fenced code blocks excluded, so there
is no field to fill in and nothing to keep in sync.

## Theme variants

A variant is a name and what it changes: colour slots, and tokens. `Variants` in the site settings,
or `theme.variants` in `defineConfig`. A tenant's entry replaces a configured one of the same name,
and a theme holds up to twelve.

```json
"Variants": {
  "dark": { "pageBg": "#101010", "ink": "#F5F5F5", "tokens": { "accent": "#FF8A65", "gutter": "20px" } },
  "sepia": { "pageBg": "#F4ECD8" }
},
"DarkVariant": "dark"
```

A name is lower case letters, digits and hyphens, starting with a letter. A slot is any of the
`Colors` slots, checked as `Colors` is. `tokens` is a map of `--t-<name>` values and is checked exactly
as `Tokens` is, so a name or a value that fails is dropped and the rest are kept. A variant may name
only tokens. A token a variant leaves out keeps the theme's own value.

What follows a variant and what does not. Colour slots follow in the body, the built-in header and
footer, and the header and footer regions, which are drawn from the slots as variables. In those, a
tone or a recipe follows when it names a colour slot: a tone's `ink`, `bg` or `edge` set to `ink`, or
a recipe value written `{colors.accent}`. It does not follow when it names a token. A tone value is
looked up as a token first and as a slot second, so a token named `accent` hides the slot `accent`
for every tone that says `accent`, and `{accent}` in a recipe reads the token. Both are resolved on
the server to the token's written value, so overriding a slot of the same name in the variant
changes neither. To have a tone or a recipe follow a variant, name a colour slot that no token
shares. Blocks in a page's own content are drawn from the theme as written, so their tones and
recipes keep the base values under a variant, whichever they name. A token follows only where markup
writes `var(--t-<name>)` itself, in a site's stylesheet or its own markup. A token nothing reads
changes nothing.

A name written in a variant, as `DarkVariant` or in `data-theme-variant-set`, has to match the
variant's own name exactly. Variant names are lower case and are not lower cased on read, so
`"Dark"` names nothing and is dropped.

Each variant is written into the stylesheet as `:root[data-theme-variant="<name>"]`, once, so the
page stays in the shared render cache. The dark variant is written a second time, in the media block
below. A small script in the head sets that attribute from the reader's stored choice before the
page paints. A control is any element with `data-theme-variant-set="<name>"` (empty for the base
theme), or `ThemeVariantSwitch`. The attribute and the storage key, `press-theme-variant`, are the
same as before.

### Following the system

`DarkVariant` (`darkVariant` in `defineConfig`) names the one variant used when the reader's system
prefers a dark scheme. The base theme is the light one. A name that is not one of the theme's
variants is dropped and said once in the log, and the configured name stands. Blank leaves it as
configured. A tenant's `DarkVariant` replaces the configured one.

The stylesheet carries it, so a dark system gets the dark variant in the first paint without the
script (`look/theme-variants.component.pw.ts` reads the computed background in a browser with
JavaScript off):

```css
@media (prefers-color-scheme:dark){:root:not([data-theme-variant]){ /* the dark variant */ }}
```

What the reader sees, by state:

| The reader | The system | Attribute | The page |
| --- | --- | --- | --- |
| picked nothing | light | none | the base theme |
| picked nothing | dark | none | the dark variant, from the media block |
| picked a variant | either | the variant's name | that variant |
| picked the base theme | either | `_base` | the base theme |

Picking a variant always beats the system, because the media block applies only while the attribute
is absent. Picking the base theme on a theme with a dark variant stores `_base` under the same key
and sets it on the same attribute, since removing the key would hand a dark system back to the
dark variant. A variant name cannot start with an underscore, so `_base` is never a variant. A theme
with no dark variant writes no media block and no marker, and behaves as it did: the base theme
clears the stored choice and removes the attribute.

`ThemeVariantSwitch` draws the same buttons either way and marks none as selected. On a theme with a
dark variant, pass `baseLabel` (for example `"Light"`), since the base button now means the light
theme even on a dark system.

A reader with no stored choice follows the system as soon as a site adds a dark variant. After a
reader has picked something, the way back to following the system is to clear the site's storage
(`press-theme-variant`); there is no "follow system" control.

The base marker is part of what a derived site sees. On a theme with a dark variant, a reader who
picked the base theme has `data-theme-variant="_base"` on the root, so `[data-theme-variant]` matches
the base too. And `:root:not([data-theme-variant])` no longer means "base": it also matches a reader
who picked nothing on a dark system, where the dark variant is what shows. Write the two kinds of
base apart:

```css
/* the base theme, picked by the reader */
:root[data-theme-variant="_base"] { }
/* the base theme, by default: nothing picked and the system is not dark */
@media not (prefers-color-scheme: dark) { :root:not([data-theme-variant]) { } }
```

The media query is the exact complement of the dark variant's, so a reader is in one or the other.
`not (...)` is the media queries level 4 form, which the browsers Next 16 supports all read. On a
theme with no dark variant none of this applies: the marker is never set, and
`:root:not([data-theme-variant])` still means the base theme. The marker value is exported as
`VARIANT_BASE`, so a site's own switch does not need to hardcode it.

`color-scheme` is not set by a variant, so form controls, scrollbars and the default canvas stay
light under a dark variant. A site can set it in its own CSS, under the variant's attribute and
inside the same media query:

```css
:root[data-theme-variant="dark"] { color-scheme: dark; }
@media (prefers-color-scheme: dark) { :root:not([data-theme-variant]) { color-scheme: dark; } }
```

## Style recipes

A primitive draws itself from tokens, which keeps every page one design and also means a designed
section cannot be built from primitives: a card with its own padding, border, corner and shadow is
not something any token names. A recipe is that card, said once in the site settings as
`StyleRecipes` (or `theme.recipes` in `defineConfig`), and a block wears it with `recipe`.

```json
"StyleRecipes": {
  "card": {
    "class": "lift",
    "style": {
      "padding": "22px 24px",
      "background": "{colors.surface}",
      "border": "1px solid {colors.hairline}",
      "border-radius": "16px",
      "box-shadow": "0 1px 2px rgba(16,18,35,.04)",
      "display": "flex",
      "flex-direction": "column",
      "gap": "{space.sm}"
    }
  },
  "eyebrow": {
    "style": {
      "font-family": "{fonts.mono}",
      "font-size": "11px",
      "letter-spacing": ".16em",
      "text-transform": "uppercase",
      "color": "{colors.muted}"
    }
  }
}
```

```json
{ "type": "panel", "props": { "recipe": "card", "content": [[
  { "type": "text", "props": { "value": "01 Products", "recipe": "eyebrow" } }
]] } }
```

A recipe is a name and two keys, both optional but not both empty:

- `class`: class names, space separated, put on the element beside the style. A style attribute
  cannot say `:hover`, a focus ring or a media query, so those go in the site's own stylesheet under
  this class. Up to 8, each a letter or underscore, then letters, digits, `_` and `-`.
- `style`: CSS property names, written as a stylesheet writes them, to values. Up to 40.

A value is CSS text, and `{name}` in it stands for a theme value: `{accent}` is the token of that
name from `Tokens`, and `{colors.<slot>}`, `{space.<step>}`, `{radii.<name>}`, `{text.<role>}`,
`{fonts.<role>}` and `{layout.<name>}` are the theme's own. References are resolved when the block
draws, against the requesting tenant's theme, so changing a token changes every recipe that names
it. A declaration whose reference does not resolve is left out and the rest of the recipe draws.

The properties a recipe may set:

| Group | Properties |
| --- | --- |
| box | `display`, `position` (`static` or `relative` only), `box-sizing`, `width`, `min-width`, `max-width`, `height`, `min-height`, `max-height`, `aspect-ratio`, `overflow`, `overflow-x`, `overflow-y`, `vertical-align`, `opacity`, `object-fit` (`fill`, `contain`, `cover`, `none` or `scale-down` only) |
| spacing | `margin`, `padding` and their four sides, `margin-block`, `margin-inline`, `padding-block`, `padding-inline`, `gap`, `row-gap`, `column-gap` |
| typography | `font-family`, `font-size`, `font-weight`, `font-style`, `font-variant-numeric`, `line-height`, `letter-spacing`, `text-align`, `text-transform`, `text-decoration`, `text-underline-offset`, `text-wrap`, `text-overflow`, `white-space`, `overflow-wrap`, `word-break`, `line-clamp`, `-webkit-line-clamp` (a whole number 1 to 12, or `none`), `-webkit-box-orient` (`vertical` only) |
| scroll | `scroll-snap-type` (`none`, or `x`, `y`, `both`, `inline` or `block` with an optional `mandatory` or `proximity`), `scroll-snap-align` (`none`, or one or two of `start`, `end`, `center`), `scroll-padding`, `scroll-padding-inline`, `overscroll-behavior-x` (`auto`, `contain` or `none`), `scroll-behavior` (`auto` or `smooth`) |
| colour | `color`, `background`, `background-color` |
| border | `border`, `border-top`, `border-right`, `border-bottom`, `border-left`, `border-color`, `border-style`, `border-width` |
| radius | `border-radius` |
| shadow | `box-shadow`, `text-shadow` |
| grid | `grid-template-columns`, `grid-template-rows`, `grid-auto-flow`, `grid-auto-rows`, `grid-column`, `grid-row`, `justify-items`, `place-items`, `place-content` |
| flex | `flex`, `flex-direction`, `flex-wrap`, `flex-grow`, `flex-shrink`, `flex-basis`, `align-items`, `align-content`, `align-self`, `justify-content`, `justify-self`, `order` |
| engine | `--bp-ink`, `--bp-ink-soft`, `--bp-muted`, `--bp-hairline`, `--bp-accent`, `--bp-on-accent` (the tone the blocks inside read), `--bp-gap`, `--bp-list` (a block list's gap and display), `--bp-code-ink`, `--bp-code-bg`, `--bp-code-size`, `--bp-code-pad`, `--bp-code-radius` (inline code in a text block) |

The list is also exported as `RECIPE_PROPERTY_GROUPS`, for an editor.

A horizontal row of post cards, one snap stop per card, is two recipes: the row scrolls and snaps, and
each card holds its width and snaps to the start.

```json
"StyleRecipes": {
  "card-row": { "style": {
    "display": "flex", "gap": "{space.md}", "overflow-x": "auto",
    "scroll-snap-type": "x mandatory", "scroll-padding-inline": "16px",
    "overscroll-behavior-x": "contain"
  } },
  "card-row-item": { "style": {
    "flex": "0 0 clamp(240px, 78%, 300px)", "scroll-snap-align": "start"
  } }
}
```

A block of text cut to four lines is one recipe. `-webkit-line-clamp` only works on a
`-webkit-box` with a `vertical` orient, and `overflow: hidden` hides the rest.

```json
"clamp-4": { "style": {
  "display": "-webkit-box", "-webkit-box-orient": "vertical",
  "-webkit-line-clamp": "4", "line-clamp": "4", "overflow": "hidden"
} }
```

The values reach a style attribute, which React writes by joining `name:value;` with no CSS
escaping, so a value is held to a narrow shape rather than cleaned. It is letters, digits, spaces
and `# % . , ( ) / + * -`, up to 240 characters, with quotes only around a plain family name
(`'JetBrains Mono'`). Parentheses balance, and a function is one of `calc`, `min`, `max`, `clamp`,
`minmax`, `repeat`, `fit-content`, `var` (naming a custom property and nothing else), the colour
functions (`rgb`, `rgba`, `hsl`, `hsla`, `hwb`, `lab`, `lch`, `oklab`, `oklch`, `color-mix`) and the
gradients. So `;`, `:`, braces, angle brackets, a backslash, `!important`, `@`, a comment, `url()`,
`expression()`, `image-set()` and `attr()` are all refused: a recipe cannot load anything and
cannot leave its own declaration. A property off the list, or a value that fails, is dropped and
the rest of the recipe kept, the way `Colors` drops one bad colour. The check runs again when the
block draws, on the resolved value, so a theme built by hand gets it too. A name is lower case
letters, digits and hyphens, up to 40. Up to 400 recipes, merged over the configured ones name by
name: barakocms.com's pages are about three hundred looks, one per element its design styles.

What wearing one does to a block:

- The block is its own cell. Every block in a list sits in a wrapper, and under a recipe the wrapper
  is `display: contents`, as a transparent block's is, so the recipe's element is what its parent
  lays out: a lede that takes `flex: 1 1 420px` beside a claim, a card that is the grid's item. A
  name the site has no recipe for keeps the wrapper along with the block's own look.
  That holds for an inline element too. A `link` or a `span` text wearing `display: inline-block`
  in a list, which is a column, is that column's flex item and is stretched to its width like any
  other; without a recipe it sits inside a block wrapper at its own width. A recipe that wants its
  own width says so: `align-self: flex-start`, or `width: fit-content`.
- The recipe replaces the block's own inline look on its outer element outright. It is not merged
  over it: the card's own padding under a recipe that only set the corner is a look nobody drew.
  The block's token props for that element (`padding`, `radius`, `border` and so on) are not
  applied.
- What makes the block work stays: a `stickyBar` keeps `position: sticky`, a `flow` keeps its cells
  (`--bp-list: contents`), a `row` and a `tabGroup` stay wrapping rows, a `list` keeps its marker, a
  `comparisonTable` keeps its own horizontal scroll, an `embed` keeps its width, shape and no
  border, a `figure` keeps no margin, and a `rotatingText` keeps the box its words stack in.
- So does the layout the block's own props ask for: a `grid` or `flow` with `columns` keeps its
  grid and track list, and `align` and `justify` on a `stack`, `row` or `flow` are kept. A prop left
  unset leaves the recipe to say it, so a `flow` with no `columns` takes its grid from the recipe.
- A `tone` named beside a recipe still sets the tone the blocks inside read. Without one, a recipe
  that changes the background sets `--bp-ink` and its neighbours itself.
- A `tabPanel`'s recipe is its tab in the strip, and the open tab keeps its colours over it.
- `recipe` is a text field, so a preset passes its own prop through, and a bound name picks a look
  per row: `"recipe": "card-{{item.Product}}"`.
- A name the site has no recipe for draws the block's own look. A block that names none renders
  byte for byte as it did.

## Inline marks in a text block

`text` takes `format`, `plain` (the default) or `inline`. Inline, its value is one line with marks
in it: `` `code` ``, `*emphasis*`, `**strong**`, `[links](/docs)` and `==an accent==`, which is drawn
as `<span class="bp-accent">`. Accents do not nest: `==` inside one ends it. Nothing that makes a
block of its own is read, so a heading stays one element: `# x`, a list or a quote is the text it
is, and an image keeps only its alt text. A value longer than 2000 characters is read as plain text,
since emphasis parsing is quadratic at worst and the value may be bound from content.

It goes through the same safe renderer as a body (`renderInlineMarkdown` in `barakopress/markdown`):
raw HTML is escaped, a link must be a path, an anchor, http, https or mailto or it keeps its words
and loses the link, and every attribute is escaped. A path starting `//` or `/\` is another site
to a browser, so it is refused here and in a body alike.

The marks are styled under `:where(.bp-inline)`, so each rule weighs no more than the element it
names and a site's own `.lede code` wins. The accent and a link take the band's accent. Code is the
mono face, and reads `--bp-code-ink`, `--bp-code-bg`, `--bp-code-size`, `--bp-code-pad` and
`--bp-code-radius` first, so a recipe gives the code in one block a tint and a corner:

```json
"StyleRecipes": {
  "grabs-body": { "style": { "font-size": "14px", "--bp-code-bg": "#EEEBFD", "--bp-code-ink": "#4034A8", "--bp-code-pad": "1px 5px", "--bp-code-radius": "5px" } }
}
```

## Assets used exactly as supplied

Some marks come with an identity manual: never recoloured, never outlined, never put in a box, never
crowded. A renderer that rounds a corner or drops a logo into a tinted panel breaks that rule, and on
screen it looks like a nice touch. Mark the asset and it is drawn from the file, with a minimum clear
space held around it, everywhere the engine draws an image.

```ts
export const config = defineConfig({
  site:  { name: "The club", url: "https://club.example", logo: "/mark.svg" },
  theme: { asSupplied: [{ url: "/mark.svg", clearSpace: "lg" }] },
});
```

A tenant says the same thing in its site settings:

| Field | Type | What |
| --- | --- | --- |
| `AssetsAsSupplied` | list | URLs, or `{ "url": "...", "clearSpace": "lg" }` for one that needs more room. A list saved empty clears the configured one |
| `LogoAsSupplied` | boolean | Marks `Logo` and `FooterLogo`, so replacing the logo file does not mean editing a second setting that names the old one |
| `LogoClearSpace` | string | The clear space around those two |

The clear space is a name from the theme's spacing scale (`none`, `xs`, `sm`, `md`, `lg`, `xl`,
`xxl`), `md` when unset, and it is a minimum: a block asking for more gets more, a block asking for
less gets the site's. A URL is matched without its query, so a mark the CMS resized with `?w=480` is
still that mark.

What a marked asset gets is the file: no tint, no border, no corner, no shadow, no filter, no crop,
and the clear space around it at every width. A block that asked for a frame draws the mark alone
instead, which is what the `image` block's own `asSupplied` and `clearSpace` props are for when the
site has not listed the file. It holds in the header, the footer, the holding page, a header or
footer region, a page block, a preset, a post's cover image, a collection item's image and an image
inside markdown, and `src/assets.test.tsx` walks all of those and fails if a new way to draw an image
skips the rule.

One thing it cannot do: it does not know what is behind the mark. A tenant that puts a marked asset
on an `inverse` band gets the supplied file on that band, drawn plainly. Choosing the band is the
tenant's, and a white box behind the mark would itself be the boxing the rule forbids.
