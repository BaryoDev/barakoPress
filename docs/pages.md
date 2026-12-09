# Pages

## Pages and navigation from the Pages module

With `BarakoCMS.Pages` installed, the CMS owns the page tree: which pages are in the menu, their
order, their nesting and each page's path. Mount it with `pages`:

```ts
export const config = defineConfig({ sites: {}, pages: "" });
```

`""` is the site root. `"/docs"` serves the CMS page at `/about` on `/docs/about`. Leaving `pages` out
means the site has no page tree, and nothing below asks for one. Then one catch-all route,
`app/[[...path]]/page.tsx`, or `app/[...path]/page.tsx` when `app/page.tsx` keeps `/`:

```tsx
import { createPage, createPageMetadata } from "barakopress";
import { blocks, config } from "@/press.config";

export default createPage(config, blocks);
export const generateMetadata = createPageMetadata(config);
export const revalidate = 300;
```

- `createPage` reads `GET /api/public/pages/resolve?path=` and renders the page's blocks, or its
  body, with breadcrumbs above the title when the page has a parent. Mounted on a `[slug]` route
  instead, it reads the page type by slug as before.
- `createSiteLayout` draws `GET /api/public/pages/navigation` in the header. `Navigation` draws the
  items in the order it received them and links to the paths it was given, under the mount. It does
  not sort, nest, filter or derive a path. A menu that cannot be read is no menu, not a broken page,
  and while holding the holding page is left out of it.
- A miss asks `GET /api/public/redirects/resolve?path=` before it is a 404, because a catch-all is
  where a rebuilt site's old URLs land. A 301 answers as a permanent redirect and anything else as a
  temporary one. A destination that is not a site path or an http or https URL is ignored.
- **Reserved slugs.** Next answers a static route before a catch-all, so a root page slugged `blog`
  or `feed.xml` would silently never render. At the root mount, a path whose first segment is
  reserved is a 404 and is never asked for, and it is left out of the sitemap and static params with
  a warning. The list is `api`, `feed.xml`, `sitemap.xml`, `robots.txt`, `_next`, `_press`,
  `_share`, `%5fshare` and `favicon.ico`, plus each configured route that is one segment long;
  `reservedSlugs` adds to it. A deeper route reserves itself and what is below it, matched segment
  by segment, not its first segment. A one-segment route whose collections all have `index: false`
  is freed at exactly that path unless something else holds the slug: the engine's own names above,
  a `reservedSlugs` entry or a tenant's `ReservedSlugs`, or the blog's author and category routes.
  The resolved config lists those as `heldSlugs`. Give barakoCMS the same list as
  `Modules:Pages:ReservedSlugs` and an editor is refused the slug on save.
- **Contract.** Both bodies carry `contract`, and this renderer reads the range in `PAGES_CONTRACT`
  (1 to 3). A body outside it logs a warning and reads as absent: no menu, no page. A public site does
  not stop rendering because a menu shape moved.
- The sitemap lists the pages in the menu, and `createPageStaticParams` returns their path segments on
  a build-time site, because the module publishes no other public list of paths. A page outside the
  menu renders on request.

`Navigation`, `Breadcrumbs`, `getNavigation(config)`, `getPageByPath(config, path)`,
`getRedirect(config, path)` and `pageHref(config, path)` are exported for a site that draws its own
layout. Every read goes through the same tagged, cached, per tenant read as the rest of the site.

## Pages built from blocks

A page can hold an ordered list of blocks in a json field, each `{ "type": ..., "props": { ... } }`.
The blueprint's `page` type has no such field, so add one:

```bash
curl -X POST "$CMS_URL/api/content-types/page/fields" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"fieldName":"Blocks","displayName":"Blocks","type":"json"}'
```

A page with a non-empty list renders its blocks. A page without one renders its `Body` as before.
Field names come from `pageFields` in the config, and the type from `types.page`.

`PageView` draws the page's `Title` above its blocks. A page whose blocks open with their own
heading sets a boolean `HideTitle` field to stop it drawing twice: `Title` still names the page for
a tab and for search either way.

```json
[
  { "type": "richText", "props": { "markdown": "## Hello" } },
  { "type": "columns", "props": { "columns": [
      [{ "type": "image", "props": { "src": "https://example.com/a.png", "alt": "A" } }],
      [{ "type": "callToAction", "props": { "heading": "Talk to us", "label": "Contact", "href": "/contact" } }]
  ] } },
  { "type": "collection", "props": { "collection": "post", "limit": 3, "heading": "Latest" } }
]
```

Blocks come in four layers.

**Layout primitives** hold blocks and no content: `section` (a tone, a width and a padding step),
`stack`, `row` (side by side, wrapping on a phone), `grid`, `flow`, `panel` (a card with a tone and
a frame), `stickyBar` (a band that stays put while the page moves under it, at the top or the
bottom), `spacer`, `divider`, and `tabGroup` with `tabPanel` (tabs that need no script: each
`tabPanel` in a `tabGroup` is a `label` in the strip and the panel it opens, the panels that share
a `group` open one at a time, and `open` picks the one shown first).

A `stack` or a `panel` given an `href` is a link, the whole of it: a card whose face goes somewhere.
A site path is drawn with Next's `Link`, anything with a scheme as a plain anchor, and the address is
held to the same check as any link field. What is inside is the link's name, so nothing inside should
be a link of its own: one that holds a link, a button, a linked container, a control or a text with
a markdown link in it is drawn without its `href`, and the server log says so once, since a link
inside a link is markup a browser rewrites. A `section`, `stack` or `panel` given an `anchor` carries
it as its `id`, for a link to `#start` elsewhere; one that is not a plain name is left off.

`row` and `grid` take one list per cell, which suits a designer placing each one. `flow` takes a
single list and lays out whatever is in it, which is what a `repeat` and a preset's `slot` produce:
a card per row that came back, however many that is. Its column count is a choice and not a number,
because only a string field takes a binding, and a preset has to pass its own `columns` through.

**Content primitives** hold content and no layout: `text` (a variant from the theme's type scale,
and `format: "inline"` for code, emphasis, strong, links and an accent in the line; see
[Inline marks](look.md#inline-marks-in-a-text-block); `tag` draws it as `p`, `span`, `code`, `strong`,
`em` or `h1` to `h4` rather than the variant's element, `decorative` hides it from a screen reader,
for an arrow after a link's words, unless its inline marks hold a link, and `title` is shown on hover),
`richText` (markdown), `image`, `video`, `embed` (an iframe, only for a host in `embedHosts`),
`icon`, `button`, `link`, `list`, `disclosure` (a labelled section that opens; give several the
same `group` and only one is open at a time), `comparisonTable` (rows typed as lines with `|`
between the cells, drawn as a real table with a heading on every column and every row) and
`progressBar` (how far along one thing is, as `role="progressbar"` so it is read and not only seen,
from a `value` already worked out, or from a `count` with either a `total` or what is `remaining`).

**Dialog.** A `dialog` is a button that opens a modal holding its `content`, closes on Escape, on its
close button and on a click on the backdrop, and gives focus back to the button. Put it in a `repeat`
and each row gets its own, with `{{item.X}}` in the button and the content bound to that row.

```json
{ "type": "repeat", "props": { "content": [[
  { "type": "dialog", "props": {
      "trigger": "Details for {{item.Title}}",
      "content": [[ { "type": "text", "props": { "value": "{{item.Summary}}" } } ]]
  } }
]] } }
```

| Prop | What it does |
|---|---|
| `trigger` | The button's words. Required, and it binds |
| `label` | The dialog's name for a screen reader. Default is the button's words |
| `closeLabel` | The close button. Default is the site's `dialogClose` label (`Close`) |
| `recipe`, `triggerRecipe`, `closeRecipe` | A style recipe for the panel, the button and the close control, each replacing its default look outright |

It is a native `<dialog>` opened with `showModal()`, so the page behind it is inert and Escape closes it
without script. The script adds the click on the backdrop (a press and a release both on it, so a drag
that ends there closes nothing), Tab kept inside the dialog in both directions, and focus returned to
the button on any close. If the button is gone or cannot take focus (a row a filter hid), focus goes
to the nearest ancestor still drawn, never the body.

The button is a link to the dialog's own id, drawn by the server, and the close control is a link back
to it. With no script, or a script that never ran, following the link shows that row's content in the
page (`:target`), and the close link puts it away. Nothing is hidden or revealed when the script
arrives, so hydration shifts no layout; the script only stops the link from navigating and opens the
modal, and gives the close link `role="button"` and the Space key. The id comes from `useId`, so many
rows and two sources on one page never repeat one. A click with a modifier key, or a middle click,
keeps the link's own meaning.

The look comes from the theme and recipes. Colours are read as theme variables with the theme's own
value as the fallback, so a theme variant reaches the panel and the backdrop. The panel uses the
theme's surface, hairline and panel radius, the button and close control its spaces, and the room and
width come from the theme's space and prose width. The backdrop is the ink at 55 percent. A recipe
replaces the panel, the button or the close control. The fade and rise run only under
`prefers-reduced-motion: no-preference`.

A comparison's first line is the column headings and the first cell of every line after it is that
row's heading. What goes in a cell is whatever the tenant types, ticks and dashes included: a mark
chosen inside the engine would be one more piece of English in the markup.

**Motion primitives** are drawn finished and animate only away from that: `reveal` (a wrapper whose
content lifts and fades in as it scrolls into view), `rotatingText` (a list of words in
`words`, one shown at a time; the older comma separated `items` still reads), `typingTerminal` (lines typed in sequence, held, then started again) and
`codeSample` (a snippet with its language and one click to select the whole of it; once a script has loaded and the browser has a clipboard, `selectLabel` becomes a button that copies it, saying `copiedLabel` once it has, and selecting the snippet if the copy is refused). `text` takes a
`motion` of `countUp`, which counts a plain number up to the figure already written in the markup,
and `flow` takes a `hueRotate` of `subtle` or `wide`, which turns each cell's hue through the
theme's own colours in a cycle of three.

All of it is CSS. There is no script, so a page with JavaScript off renders the terminal typed out,
the figure at its number and the first word of the rotation standing, and every animation sits inside
`prefers-reduced-motion: no-preference`, so a visitor who asked for less motion gets exactly the same
finished page. "When it comes into view" is `animation-timeline: view()`, and a browser without it
shows the finished state too. `src/blocks/motion.test.tsx` strips the guards out of every stylesheet
these emit and fails if anything left animates or hides anything.

Every primitive takes theme tokens and never a colour or a pixel value. Tones are `page`, `surface`,
`accent`, `inverse`, `gradient` (the inverse band with the theme's three dark roles spread across
it) and `wash`, plus any the site names in `Tones` (see [Tokens and tones](look.md#tokens-and-tones)); spacing is `none` to `xxl` from `theme.space`; type is a role from
`theme.text`; corners are `none`, `control`, `panel` or `pill`. A tenant that changes the scale
changes every page built from primitives, and nobody can put one client's blue into a block.

The one way past the tokens is a [style recipe](look.md#style-recipes): every primitive takes `recipe`, the
name of a look the site defines in its settings, and draws with it in place of its own.

A tone belongs to the band and everything in it: a `section` or a `panel` publishes its ink, its
accent and its hairline, and the blocks inside read those rather than the page's. That is what makes
an inverse band readable, and it is why a block dropped anywhere still looks like it belongs.

**Presets** are named arrangements of primitives, stored as data: the shipped library in [the block library](blocks.md#the-block-library), plus
whatever a tenant saves of its own.

**Data blocks** load and choose rather than draw: `source`, `repeat`, `showIf`, `pager`, `filterBar`,
`filterInput` and `slot`, and `dataTable`, which draws a page of a collection as a table.
See [Bindings](bindings.md).

Also built in, from before the layers: `columns` (up to four lists of blocks), `callToAction` and
`collection` (the newest posts, or authors or categories when the site has those routes). Pages
already hold these and they render unchanged.

A site adds its own blocks, or replaces a built-in, by registering a definition. The fields are the
only description of the props: the renderer reads props through them, and `app/api/blocks` publishes
them for an editor, so the two cannot drift.

```tsx
import { createBlockRegistry, defineBlock } from "barakopress";

const pricing = defineBlock<{ plan: string; price?: number }>({
  type: "pricing",
  label: "Pricing",
  fields: [
    { name: "plan", kind: "text", required: true },
    { name: "price", kind: "number", min: 0 },
  ],
  component: ({ props, theme }) => <p style={{ color: theme.colors.ink }}>{props.plan}: {props.price}</p>,
});

export const blocks = createBlockRegistry(config, [pricing]);
```

**Reading the schema from barakoBrew.** The console usually runs on another origin than the site, so
a browser only lets its block editor read `app/api/blocks` when the site names that origin. Set
`PRESS_CONSOLE_ORIGINS` to a comma separated list, for example
`PRESS_CONSOLE_ORIGINS=https://brew.example.com`. It is read per request. Unset, no origin is
allowed. A listed origin gets `Access-Control-Allow-Origin` echoed back on `GET` and on the `OPTIONS`
preflight, never `*` and never credentials, and every answer carries `Vary: Origin`. Pass
`{ consoleOrigins: [...] }` to both factories to set the list in code instead.

**Which tenant's schema.** Given the config, `createBlockSchemaRoute(config, blocks)` answers a
request-time site with the schema of the tenant the request belongs to: its own presets, and its own
tones on every tone field. The tenant is found as a page finds it, from `CMS_TENANT`, the header the
operator named, the host through the CMS, or `CMS_DEFAULT_TENANT`, so barakoBrew reads a tenant's
schema at that tenant's domain. Nothing else a caller sends picks the tenant. A host with no tenant
gets 404 `{ "error": "no site" }`, and a lookup that fails gets 503. The settings behind it are the
cached read every page makes, under the tenant's cache tag, so a settings change shows after the
delivery that purges it. A build-time site with no plugins gets the same answer as
`createBlockSchemaRoute(blocks)`, which still works and still ignores the request. Given only the
registry, the route cannot tell which plugins the site enabled, so it offers no plugin's blocks and
lists every plugin as off; a site with plugins passes the config.

**Limits and theme names in the schema.** The answer also carries `limits`, the block budget and
depth below (`{ "maxBlocks": 400, "maxDepth": 10 }`), and `theme`: `colorSlots`, the `Colors` names
the renderer draws with, `colorAliases`, the older names it still accepts mapped to their slot
(`darkPanel` to `inverse`), and `fontRoles`, the `Fonts` names. An editor reads these instead of
keeping its own copy. An older press leaves both out, so a reader keeps a fallback.

`maxBlocks` is not a count of stored entries. The budget is spent on the tree after bands expand
and the binder walks it (a repeat's rows have a budget of their own), so one stored library band can
cost eight or ten. A page of forty stored bands runs out around the thirtieth. An editor comparing
its stored count with `maxBlocks` has a lower bound only, and should warn as a page approaches the
budget, not only once the stored count passes it.

Field kinds are `text`, `markdown`, `url`, `number`, `boolean`, `select` (with `options`), `slots`
(lists of nested blocks, handed to the component already rendered), `list` and `group` (below). The list is editor input, so a
block renders only when its type is registered and every prop passes its field. A present but wrong
value fails the whole block, a `url` must pass the same check markdown links do, and a component
never receives a prop its fields did not declare. A page reads at most 400 blocks in total, nested
ones included, and ten levels deep. The count is spent on every block the binder walks through as
well as every one that comes out, so a band from the library costs eight or ten of it. A page that
goes over renders what fits, drops the rest, and says so once in the server log (`blocks: a page
storing N blocks held more than 400 ...`). What a `repeat` draws for its rows is counted
against a budget of its own; see `mode: "all"` in [Bindings](bindings.md).

**Lists and groups.** A block that needs several of one thing declares a `list`, and a thing made
of parts declares a `group`, rather than numbered fields or text split in the component:

```ts
fields: [
  { name: "stages", kind: "list", min: 2, max: 6, item: { kind: "group", label: "Stage", fields: [
      { name: "label", kind: "text", required: true },
      { name: "body", kind: "markdown" },
  ] } },
  { name: "tags", kind: "list", max: 8, item: { kind: "text" } },
  { name: "cta", kind: "group", fields: [{ name: "label", kind: "text" }, { name: "href", kind: "url" }] },
]
```

A list's `item` is `text`, `url`, `number` (with its own `min` and `max`) or `group`, and the list's
own `min` and `max` count its entries. A list with no `max` holds at most 100. A group's `fields`
are any field kind except `slots`, and lists and groups nest three deep. A stored list checks every
entry, and one wrong entry, a list too short or too long, or a group missing a required part fails
the block like any wrong value. An empty list reads as absent. A group hands its component only the
keys its fields declare.

The schema at `app/api/blocks` stays version 2 and publishes `item` and `fields` for these, with
`bindable` resolved at every level. They only add a kind and two keys, and a console that does not
know a kind edits that one field as JSON, so a block with no list or group publishes exactly what it
did before.

`defineBlock<Props, SlotNames>` checks the fields against the props at compile time: every field
names a prop, its kind suits the prop's type, and a prop that is not optional must be `required`.

A component gets `props`, `slots` and `theme`, not the config, because a client component's props
are serialised into the page and the config holds the CMS address. A server block that needs the
config closes over it.

A block that shows something depending on who is looking sets `perViewer: true`. `createPage` leaves
such blocks out, because its output is cached and shared. `createViewerPage` renders them and calls
`connection()` first, so that route is always dynamic.

### Signing a viewer in

Set `viewerSessions: true` in the config. It is off by default, and off, the routes below answer
404 and no cookie is read.

```ts
// app/api/viewer/login/route.ts
export const POST = createViewerLoginRoute(config);
// app/api/viewer/logout/route.ts
export const POST = createViewerLogoutRoute(config);
// app/api/viewer/transition/route.ts, for the transitionButton block
export const POST = createViewerTransitionRoute(config);
```

Login takes a JSON body, `{ "username": "...", "password": "..." }`, and signs in with a barakoCMS
account of the tenant. The CMS token is kept in `__Host-press-viewer`, which is `HttpOnly`, `Secure`
and `SameSite=Lax`. It is read on the server only: it is not in the response, a rendered page or any
prop. A wrong password answers 401, an account whose device is not approved yet answers 403, and a
CMS that cannot be reached answers 502. A request from another site is refused with 403. Logout clears
the cookie. `signIn`, `signOut` and `getViewer` are exported for a route of your own.

On a `createViewerPage` route, a block's props can bind the viewer:

- `{{viewer.Username}}`, `{{viewer.Id}}`, `{{viewer.Tenant}}`
- `{{viewer.Roles}}` and `{{viewer.Capabilities}}`, the role names and the capabilities the CMS
  grants the account in this tenant

A signed-out visitor, or a route that is cached, has no `viewer` values, so the placeholder renders
its fallback: `{{viewer.Username ?? Guest}}`.

To gate a route, pass `gate` to `createViewerPage`:

```ts
export default createViewerPage(config, blocks, { gate: { roles: ["Member"], signIn: "/login" } });
```

A viewer holding any listed role sees the route. An empty `roles` list admits any signed-in viewer.
A signed-out visitor goes to `signIn`, or gets the not-found page without it, and a signed-in viewer
without the role gets the not-found page. Sessions off means nobody gets in. This refuses to render
the route; it does not hide the data. An entry the CMS serves anonymously is still served
anonymously by the API, so a page that has to stay private is a `Members` entry in barakoCMS 5.1.0
(see its delivery API), read with a viewer token as described next.

### Page audience

A page can name who may see it. The field is opt-in, so a site whose pages already have an
`Audience` field meaning something else is unchanged. A site that is not set to read the field warns
once per slug when a page carries an `Audience` value, since that page is public. It cannot warn when
the field is not Public, because delivery leaves it out, which is why a staff page belongs in
`audiencePaths`. Set `pageFields: { audience: "Audience" }`, then
give the page entry that field holding role names, as a list or one comma separated string:

```json
{ "Title": "Catering desk", "Audience": ["Front of house", "Owner"], "Blocks": [] }
```

`createViewerPage` draws it only for a signed-in viewer of this tenant holding one of the roles. A
visitor with no session, and a viewer with none of the roles, get the same not-found page a missing
page gets, with no redirect, so the page's existence is not shown. `createPage`, the home route and
page metadata treat such a page as missing too, so mount it under `createViewerPage`. The roles come
from `getViewer`, on the server. The field must be one the content type marks Public, since the
delivery API leaves out the rest and a page with no readable audience is public. Press cannot tell
a missing field from a hidden one, so check the type. A field that is there but not a list of
names (a number, an object, only blanks) closes the page to everyone and logs one warning. Missing,
empty and `[]` stay public. The shared site menu, the sitemap, the share image, the header and footer
regions, the holding page and a collection's index page leave out or ignore a page that names an
audience. The menu reads each page to find out, so it costs one cached page read per item.

#### Gating by path

The page field works only when the pages type marks it Public, and Press cannot detect when it does
not. A page whose field is hidden is served as a public page. `audiencePaths` in the Press config
does not depend on delivery. It is a map of page path to role names:

```ts
export default defineConfig({
    viewerSessions: true,
    audiencePaths: { "/staff/catering": ["Front of house", "Owner"] },
});
```

For a listed path the config roles are the audience and they win over the page field. A page with
no session, no matching role, or a viewer of another tenant is a 404, whatever delivery returns.
The menu, sitemap, static params, metadata, home route and `createPage` treat it like any page with
an audience. Paths are the Pages module paths, below the mount. The match is exact, after trailing
slashes, repeated slashes and `.` or `..` segments are folded and case is ignored (folding case can
only match more than the router does). A page under a listed path is not covered unless it is listed
too.

On the slug route (no `pages` mount) Press sees only `/slug`, so it gates a page by every entry
whose last segment is that slug and takes their roles. A public page that shares a slug with a gated
path is gated too, which is the safe side. When the page also names an audience, the slug's roles
narrow it and never replace it: a viewer needs a role in both, and with none in common nobody gets in.
The same holds on every route: a path entry narrows the page's own `Audience` and never replaces it.

An empty role list, a role that is not a non-empty string, a path not starting with `/`, or two
entries for one path throw when the config loads.

### Recipe: an operator desk at /staff/catering

A staff page where each person sees the requests their role may read, opens one, and approves or
declines it. It is built from blocks. The CMS decides who sees what, and who may approve.

**1. Gate the path.** Sessions on, and the roles that may open the page:

```ts
export default defineConfig({
    viewerSessions: true,
    collections: { requests: { type: "catering-request", fields: { title: "Name" } } },
    audiencePaths: { "/staff/catering": ["Front of house", "Owner"] },
});
```

Mount the page under `createViewerPage`, and add the sign-in and transition routes
(`createViewerTransitionRoute`, below). A viewer with no session or none of the roles gets a 404.

**2. Declare the collection and its lifecycle in the core.** `POST /api/content-types`:

```json
{
  "name": "catering-request",
  "displayName": "Catering request",
  "fields": [
    { "name": "Name",    "displayName": "Event",   "type": "string",  "isRequired": true },
    { "name": "Service", "displayName": "Service", "type": "string",  "isRequired": true },
    { "name": "Guests",  "displayName": "Guests",  "type": "decimal" },
    { "name": "Budget",  "displayName": "Budget",  "type": "string" },
    { "name": "Reason",  "displayName": "Reason",  "type": "string" }
  ],
  "lifecycle": {
    "states": ["Pending", "Approved", "Declined"],
    "initialState": "Pending",
    "transitions": [
      { "name": "Approve", "from": "Pending", "to": "Approved" },
      { "name": "Decline", "from": "Pending", "to": "Declined", "requiredFields": ["Reason"] }
    ]
  }
}
```

Give each role its rights on `catering-request`: `read` for both, and `"transitions": { "Approve":
{ "enabled": true }, "Decline": { "enabled": true } }` for whoever may decide. Put a field rule on
`Budget` so Front of house does not read it. Press sends the viewer's own token, so the rows, the
fields and the buttons that work are the account's own. The walkthrough is in the core's
`docs/approval-by-configuration.md`.

**3. Build the page.** Its blocks, in order:

```json
[
  { "type": "dataTable", "props": {
      "collection": "requests", "readAs": "viewer", "pageSize": 20, "empty": "No requests",
      "search": true, "searchLabel": "Search requests",
      "filters": [ { "field": "Service", "label": "Service", "param": "service", "values": ["Wedding", "Lunch", "Tasting"] } ],
      "rowLink": "?record={id}",
      "columns": [ { "field": "Title", "label": "Event" }, { "field": "Guests", "label": "Guests" } ]
  } },
  { "type": "recordPanel", "props": {
      "collection": "requests", "empty": "Pick a request",
      "fields": [ { "field": "Name", "label": "Event" }, { "field": "Guests", "label": "Guests" }, { "field": "Budget", "label": "Budget" } ]
  } },
  { "type": "transitionButton", "props": { "collection": "requests", "label": "Approve", "transition": "Approve", "next": "/staff/catering" } },
  { "type": "transitionButton", "props": { "collection": "requests", "label": "Decline", "transition": "Decline", "requireReason": true, "reasonLabel": "Reason", "reasonField": "Reason", "next": "/staff/catering" } },
  { "type": "howBuilt", "props": {} }
]
```

The row link `?record={id}` keeps the search and filter in the URL, so the list stays as it was when a
row is opened. The Decline button refuses an empty reason before it calls the core, and the core
requires `Reason` for that transition too. After either button the page comes back with the entry's
new status.

**4. Theme.** Set the accent to `#B4572E` in the site's theme (see [look](look.md)) so the links,
the active filter and the buttons use it. No block needs its own colour.

### Reading Members content

Set `CMS_VIEWER_MINT_TOKEN` to a barakoCMS bearer token whose account holds `manage_public_delivery`.
On a gated `createViewerPage` route, once the gate lets a viewer in, the server mints a viewer token
for that viewer with `POST /api/viewer-tokens` (subject is the viewer's id, 15 minutes) and sends it
as `X-Viewer-Token` on the route's reads of `/api/public/{type}` and `/api/public/{type}/{slug}`. So
`Members` entries and fields reach the page.

- The credential and the viewer token stay on the server. Neither is in a cookie, a prop, the HTML or
  a response this package sends.
- Those reads are `private, no-store` in the CMS and are plain uncached fetches here. They skip the
  render cache, the kept copy used during an outage and the tag purge, so a member's answer is never
  served to an anonymous visitor.
- The token's tenant must be the tenant the request is pinned to, the same check as the gate. Any
  other token is dropped and the route reads anonymously.
- Unset credential, a refused mint or a token for another tenant all mean an anonymous read, which is
  what the page got before. A route with no `gate` never mints.
- Menus and site settings are not entry reads, so they stay anonymous and cached. The Pages module's
  path lookup (`/api/public/pages/resolve`) does carry the token, uncached, the same way. Whether a
  `Members` page is served there is up to the Pages module in the CMS; a module that ignores the
  header answers the anonymous page.

### Gated widgets

A block definition can carry a `gate`:

```ts
defineBlock({
    type: "salesReport",
    label: "Sales report",
    fields: [],
    gate: { roles: ["Member"], fallback: <p>Members only.</p> },
    component: async () => { /* server calls here carry the viewer token */ },
});
```

On a `createViewerPage` route the block draws only for a signed-in viewer holding one of the roles
(any signed-in viewer for an empty list), whose tenant is the one the request is pinned to. The
server calls the component makes while it renders carry a minted viewer token, as above. Any other
visitor, including one whose cookie belongs to another tenant, gets `fallback`, or nothing. It is
never an error. A block the viewer may not see leaves no wrapper, attribute or id of its own in the page.
A `fallback` takes the block's place in the list inside `<div data-block="gateFallback">`, so site CSS keyed on the
block's own type no longer matches it. A fallback has to draw something: an empty fragment, or a component that
returns nothing, still leaves that wrapper. A page whose blocks are all refused draws no list, and no body in their
place. On a route with no page `gate`, a block with no `gate` never gets a token, even on a page a member is viewing. On a route with a page `gate` the whole render runs with the viewer's token, so every block's type and entry reads carry it. A
gated block is left out of `createPage` routes, which are shared and have no viewer.

Calls made inside the component function carry the token. An async child component the function
returns renders after it, outside that scope, so make the read in the block itself and pass the
result down.

### Sign-in block

The `viewerSignIn` block is a plain form that posts `username`, `password` and `next` to
`/api/viewer/login`. It needs no page script. The route sets the `HttpOnly` cookie and answers a form
with a redirect to `next` (a path on this site, `/` otherwise); a failed sign-in comes back with
`?signin=invalid` (or `approval`), and binding the block's `error` field to `{{query.signin}}` shows
why. An account that needs a code comes back with `?signin=code` and gets the code form (see
[A second sign-in step](#a-second-sign-in-step)). The block draws nothing for a viewer who is already signed in, and nothing when `viewerSessions`
is off. It is a `perViewer` block, so only a `createViewerPage` route shows it. The token is never in
its markup, props or the redirect.

### Signing in with Google, GitHub or Facebook

With `viewerSessions` on, the sign-in block can also offer "Continue with Google", "Continue with
GitHub" and "Continue with Facebook". A link shows for each provider that `GET /api/auth/providers`
lists for this tenant, under the password form. A CMS that cannot be asked, or lists none, leaves the
form as it was.

```ts
// app/api/viewer/social/route.ts
export const GET = createViewerSocialStartRoute(config);
// app/auth/social/route.ts, the path barakoCMS sends the browser back to
export const GET = createViewerSocialCallbackRoute(config);
```

What has to be true:

- `CMS_URL` is https, or http on `localhost`, `127.0.0.1` or `::1`, or http to a host named in
  `CMS_TRUSTED_HTTP_HOSTS`, the same rule the password sign-in and every read with a viewer's token
  keep. The code and the token go over plain http only to loopback or to a host you list, and a listed
  host gets no protection on the wire, so list only one on a network you control. The setting is
  off by default. It is a list of host names, separated by commas or spaces, and a name has to equal
  the host of `CMS_URL` exactly: no wildcard, no suffix, no address range, and the port is ignored.
  Set it only for a host on a private network you control. The shipped `compose.yml` sets it to
  `api`, so its `CMS_URL: "http://api:8080"` signs viewers in. Without it, that URL answers as
  unavailable, so reach the API over https from the site, list the name, or run both on one machine.
- barakoCMS 5.5.0 or later with `ExternalAuth:CodeHandoff` set to `true`. Left off, the CMS puts the
  tokens in a URL fragment that no server reads.
- Press and the API answer on one host. The CMS ties a sign-in to the browser with a cookie named
  `__Host-social_device` (`social_device` on a CMS release before it took the prefix) that has no
  `Domain`, so it reaches Press only when both are served from the same host name. Send `/api/auth/` to the API from the site's own host, and set the API's `App:BaseUrl`
  to the site's public URL, since the provider's callback and the return to `/auth/social` are both
  built from it. The shipped `Caddyfile` serves the API on its own name and needs this added to the
  site block:

  ```
  handle /api/auth/* {
      reverse_proxy api:8080
  }
  handle {
      reverse_proxy site:3000
  }
  ```

- Each provider's redirect URL is `{App:BaseUrl}/api/auth/{google,github,facebook}/callback`, as in
  the CMS's `docs/social-sign-in.md`.
- `PRESS_SECRET` (or `PRESS_PREVIEW_SECRET`) is set, 32 characters or more. It signs the cookie below.
  Without it the links do not show.
- Under `BASE_PATH=/kape-ana` the CMS is mounted under the same prefix, and `App:BaseUrl` is
  `https://host/kape-ana`. That is the one layout that works. The CMS sends the provider back to
  `/kape-ana/api/auth/{provider}/callback` and on to `/kape-ana/auth/social`, Press's state cookie is
  scoped to `/kape-ana` and would never reach `/auth/social`, and the start link is
  `/kape-ana/api/auth/{provider}/start`. The proxy hands `/kape-ana/api/auth/` to the API with the
  prefix taken off, and everything else under `/kape-ana/` to Press. The CMS's own cookies are
  `Path=/`, so they reach every hop. With `App:BaseUrl` at the root of the host and Press under a
  prefix, the sign-in cannot finish.

The flow, and which cookie goes where:

1. The visitor follows a link to `/api/viewer/social?provider=google&next=/where/they/were`. A
   request that the browser says came from a page on another site (`Sec-Fetch-Site`) is refused. A
   client that sends neither that header nor `Origin` is let through, as on the other routes. Press checks the provider against the CMS's list, sets
   `__Host-press-social` (signed, `HttpOnly`, `Secure`, `SameSite=Lax`, ten minutes) holding the
   return path and the tenant, and redirects to `/api/auth/google/start?club={tenant}` on the same
   host, under the base path if there is one. The location is built from the config, never from the
   request's host.
2. The CMS sets `__Host-social_device` (or `social_device`, on an older release) and sends the browser to the provider and back to its own callback,
   which redirects to `{App:BaseUrl}/auth/social?code=...`.
3. Press checks that its own cookie is present, signed and for this tenant. Then it posts the code
   to `POST /api/auth/social/exchange` with the tenant and only the device cookie, under the name the
   browser sent it. Press forwards either name: `__Host-social_device` when the request carries one,
   else `social_device`. When both are there the old one is ignored, since the CMS sets only one of
   them. No other cookie of the visitor's goes to the CMS. It does not retry: a code works once. A
   request that carries two cookies of the same device name or two state cookies is refused without
   asking. With `CMS_RENDERER_KEY` set, the visitor goes along too: the address as
   `X-Barako-Visitor-IP` when the site names `sites.visitorIpHeader`, so the CMS can limit the
   exchange per visitor and not per Press server, and the visitor's user agent and `X-Device-Id`, when
   the request has one. Without the key none of them is sent. Press has no limiter of its own.
4. A good answer becomes `__Host-press-viewer`, written the same way as a password sign-in, and
   only when its `club` (and the token's `tenant` claim, when it has one) is this site's tenant: a CMS
   may ignore the tenant header on the exchange, and a visitor can start a sign-in for another tenant at
   the CMS directly, so Press checks it and does not rely on the CMS to. The session lasts as long as the token, up to a day, like a password session:
   the CMS issues both for 15 minutes and Press has no refresh. The
   response is a redirect to the return path, which also clears both cookies and carries
   `Referrer-Policy: no-referrer`. Every other redirect the callback makes (no code, a refused
   code, a failed lookup) ends in a fragment, empty unless the return path has one, so a fragment the CMS left in the
   URL is not carried to the next page. A success has no code-less fragment to drop, so it lands on the plain path. A bad, used or expired code, a missing cookie, a timeout or a
   server error is the same redirect with `?signin=social` and no session.

One sign-in at a time per browser. The CMS takes no value from Press to hand back, so the state
cookie is one slot: a second sign-in started in another tab replaces the first one's return path.
The first tab still ends signed in as the account that finished, and lands on the page the second one
was started from.

Once the CMS sets `__Host-social_device`, a script on a sibling host cannot plant a device cookie for
this host, because a `__Host-` cookie cannot carry a `Domain` and so is only ever set for the host that
sent it. The limit remains against a CMS release that still sets `social_device`. There a sibling host
can set a cookie of that name for this host, and Press can only refuse the case where two arrive.

If a CMS is rolled back from the release that sets the prefixed name within ten minutes of a sign-in
starting, a leftover `__Host-social_device` cookie is forwarded and the older CMS does not know it. The
visitor is asked to sign in again once.

The code is in the callback URL because the CMS puts it there. It is good for sixty seconds, works
once and only for the browser that started the sign-in, so a copy from a log opens nothing, but do
not keep query strings of `/auth/social` in your proxy's access log anyway. Press never logs the URL
or the code, and the token is never in a URL, a page or a log line.

An account with a second factor gets `?signin=code` and no session yet, and finishes at the code
screen described in [A second sign-in step](#a-second-sign-in-step). The same account on a site with
no secret to hold the challenge with gets `?signin=mfa`.

A provider that the visitor cancels, or that the CMS refuses, sends the browser to `/login?fberror=...`
on the site. Press's own routes send a failure back with `?signin=...` to the page the visitor came
from, and that can be `/login` too. So on the page at `/login`, bind both fields of the sign-in block:
`error` to `{{query.signin}}` and `providerError` to `{{query.fberror}}`.

```json
{ "type": "viewerSignIn", "props": { "next": "/members", "error": "{{query.signin}}", "providerError": "{{query.fberror}}" } }
```

One line shows. `error` wins when both are set. A value that is not one of the block's own reasons
(`invalid`, `approval`, `social`, `mfa`) shows the generic "Could not sign in. Try again." and never
the CMS's text, and each of those four shows its own fixed line. `code` shows no line while the
visitor holds a challenge, because the code form is the answer, and the generic line when they do not.

The provider list is read like any other tenant read: it carries the tenant, is cached and tagged
under it, has the usual timeout, and a failure hides the links. A change to a tenant's providers
shows when its tag is next purged or the backstop runs out.

### A second sign-in step

An account with a second factor (a code from an authenticator app, or a recovery code) signs in in
two steps, on the password path and on the provider path alike. There is nothing more to mount: the
code goes to the same `POST /api/viewer/login` route as the password, so a site that mounted it
already has the second step. It answers 404 while `viewerSessions` is off.

What has to be true: the CMS is barakoCMS 4.0 or later, or 5.5.0 for a provider sign-in, the same
`CMS_URL` rule as above holds, and `PRESS_SECRET` (or `PRESS_PREVIEW_SECRET`) is set, 32 characters or
more. Without the secret an account that needs a code gets `?signin=mfa` and the line "That account
asks for a second step, which this site is not set up for", and the server log says once that the
step is off. A CMS that never asks for a second step changes nothing here.

The flow, and which cookie goes where:

1. The password is right, or the provider has vouched for the visitor, and the CMS answers
   `requiresMfa` with a challenge in place of a token. Press keeps the challenge in
   `__Host-press-mfa` (`__Secure-press-mfa`, scoped to the prefix, under a base path): `HttpOnly`,
   `Secure`, `SameSite=Lax`, five minutes, which is how long the CMS keeps a challenge. The value is
   encrypted with a key derived from `PRESS_SECRET` for this one purpose, and holds the challenge, the
   return path and the tenant. The challenge is never in a page, a prop, a URL, a response body or a
   log line. The visitor is redirected to the return path with `?signin=code`. A JSON caller of
   `/api/viewer/login` gets 202 `{ "signedIn": false, "step": "code" }` and the same cookie. A challenge
   that does not fit in a cookie (an account with many external role grants gets a long one) is
   refused with the plain line, and the log says once that it was too large, without the challenge.
2. While this browser holds a challenge for the site, the `viewerSignIn` block draws a code form in
   place of the password form and the provider links, with the same look. It posts `code` to
   `/api/viewer/login`, under the base path if there is one, so `/api/api/viewer/login` under
   `BASE_PATH=/api`. It carries `next` too, only so a visitor whose challenge has gone lands on the
   right page. A second button, "Use a different account", posts `cancel` and ends the attempt without
   asking the CMS.
3. A login request with a `code` field is the second step, whatever else it carries. Press opens the
   cookie, which must be exactly one cookie, sealed by this server for this tenant and not expired, and
   posts `{ "challengeToken", "code" }` to `POST /api/auth/mfa/verify` with the tenant. No cookie of the
   visitor's goes along. Press decides nothing about the code: it trims the ends and refuses one longer
   than 64 characters, and the CMS does the rest.
4. A good answer becomes `__Host-press-viewer`, written the same way as a password sign-in, and only
   when the token's `tenant` claim is this site's tenant (a token with no claim is refused on a site
   that has a tenant). The challenge names a person and not a tenant, and the CMS answers for the
   tenant of the request, so Press checks it and does not rely on the CMS to. The challenge cookie is
   cleared and the response is a redirect to the return path.
5. Anything else leaves the visitor on the code form. A wrong code, an expired challenge the CMS
   refuses, a locked account, the CMS's sign-in limit, a CMS with no second step route, a CMS that did
   not answer and a token for another tenant all end the same way: a redirect to the return path with
   `?signin=verify`, the code form again, the one line "Could not sign in. Try again.", and no viewer
   cookie. Nothing in the page says which step failed or why. The challenge cookie is kept, so the
   next code is one more call to the CMS, until it expires after five minutes. It is cleared only by a
   good code, by "Use a different account", and when it cannot be opened (it has expired, was sealed for
   another tenant, is one of two of that name, or is not a sealed value). A request that the browser
   says came from a page on another site is refused with 403 and touches nothing.

The CMS limits attempts, and Press keeps no counter of its own. A wrong code counts toward the account
lockout there (five wrong codes lock the account for 15 minutes). The cookie is kept after a wrong code
because a fresh password sign-in clears that count at the CMS. Core's sign-in limit is the `auth`
policy, 5 requests per 15 minutes per address, and it counts the address it sees, which for a request
from Press is Press's. Every viewer of a site shares it, and the password step and each code attempt
each use one of the five. A site with many viewers raises it on the CMS with
`RateLimiting:Auth:PermitLimit` (and `RateLimiting:Auth:WindowSeconds`), for example
`RateLimiting__Auth__PermitLimit=60` in the environment. The CMS logs a warning at startup when it is
set above its default of 5.

Not built yet: token refresh.
