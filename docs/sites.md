# Sites and the header

## One build, many sites

barakoCMS D22 reverses "identity is build time" for the shared renderer: every site runs the same
image, and what makes a site that site is its tenant's `site` settings entry, edited in barakoBrew.

```ts
export const config = defineConfig({ sites: {} });
```

A request-time site puts its page routes under one tenant segment and adds a `proxy.ts` beside
`app/`:

```
proxy.ts                              export default createPressProxy(config)
app/
  %5Fpress/[site]/                    the tenant segment. %5F is `_`, which Next reads as a
    layout.tsx                        private folder when it is written plainly
    page.tsx
    [...path]/page.tsx
    blog/[slug]/page.tsx
    %5Flink/[[...path]]/page.tsx      what a link to one entry or one page opens; never kept
  feed.xml/route.ts                   these resolve their own tenant and stay where they are
  robots.ts
  sitemap.ts
  api/...
  %5Fshare/route.ts
```

```ts
// proxy.ts
import { createPressProxy } from "barakopress";
import { config } from "@/press.config";

export default createPressProxy(config);
```

The proxy resolves the tenant and the share session once and rewrites to
`/_press/<tenant>~<gate>~<host>/<path>`. The pages read all three out of that segment, so nothing in
a page reads a header or a cookie, and Next can keep the render. Why the tenant has to be in the
path, and what is cached and what is not, is [The render cache](caching.md#the-render-cache). A build-time
site needs none of this and keeps its routes where they are.

On each request the engine resolves the tenant, reads that tenant's settings, and renders with them:

1. `CMS_TENANT` (or `tenant`) set: every host is that tenant, with no lookup.
2. `sites.tenantHeader` set and the request carries a valid handle in it: that tenant. Off by default.
3. The host, from `sites.hostHeader` (default `host`), looked up with `GET /api/tenants/by-host/{host}`.
4. `sites.defaultTenant`, or `CMS_DEFAULT_TENANT`, read at request time.
5. None of those: a 404. Never another tenant's site.

A tenant barakoCMS refuses to serve is no site either. On a CMS in `Tenancy:Mode` Multi, a request
for a tenant with no record, or one that is not `Active` (`Suspended` or `Archived`, barakoCMS 5.0),
answers 404 with the plain text body `This deployment serves registered tenants only.`. When the
settings read gets that answer, every page, the feed, the sitemap and `robots.txt` answer 404. Any
other 404 on the settings read is a tenant with no settings type yet, and it renders with the
configured identity as before. A CMS in Single mode answers a paused tenant with an empty 404, which
says nothing about why, so there a paused tenant still renders with the configured identity and 404s
inside it. A 404 also drops the last good answer kept for that read and the tenant a host last
resolved to, so an outage after the tenant was paused cannot bring its pages back. A paused tenant's
domain is an unknown host to the lookup, so it falls to `sites.defaultTenant` when one is set, the
same as any host the CMS does not know.

A tenant named by steps 1, 2 or 4 is checked before anything renders: the proxy reads one row of the
settings type for it, and when the CMS refuses it the proxy answers 404 itself. A 404 the page
rendered would be kept by the render cache and served after the tenant exists; the proxy's 404 is
not kept. The answer is remembered for a minute when the tenant is served, 5 seconds when it is
refused and 10 seconds when the CMS could not be asked or answered with another error, in which case
the page answers for itself. A tenant paused inside that minute can still render a 404 that is kept
until the route revalidates, the same minute a host lookup is kept.
So a site that went up before its tenant serves its pages within about 5 seconds of the tenant being
created, with no restart. A tenant found by its host is not checked again: the lookup answers only
for tenants the CMS serves.

A handle is only ever read from the request through a header the operator named. `X-Tenant` and
`X-Forwarded-Host` sent by a caller are ignored unless you configure them, and you should configure
them only behind a proxy that sets the header and strips a caller's value.

The settings are the singleton `site` type from barakoCMS `docs/site-settings.md`
(`POST /api/content-types/blueprints/site`, then publish its one entry). The engine reads `Name`,
`Tagline`, `Url`, `Locale`, `Logo`, `LogoAlt`, `FooterLogo`, `Favicon`, `ShareImage`, `Copyright`,
`Colors` (the theme slots), `Fonts` (a family name per role, and the stylesheet that loads it),
`Radii`, `Layout`, `Space` and `Text` (the spacing and type scales), `Tokens` and `Tones` (see [Tokens and tones](look.md#tokens-and-tones)), `StyleRecipes` (see [Style recipes](look.md#style-recipes)), `TopBar`, `HeaderLinks`, `MenuLinks`, `HeaderActions`, `FooterColumns`, `SocialLinks`, `HeaderPath`,
`HeaderTone`, `FooterPath`, `FooterTone`, `AssetsAsSupplied`, `LogoAsSupplied`, `LogoClearSpace`,
`PageSizes`, `ReservedSlugs`, `Labels`, `HomePath`, `HomeCollection`, `Currency`, `TimeZone`, `Robots`, `EmbedHosts`,
`AnalyticsScript` and `AnalyticsWebsiteId` (see Analytics below),
`Presets`, `Plugins` (see [Plugin packages](blocks.md#plugin-packages)), and `Mode`, `HoldingPath` and
`HoldingMessage` (see Holding mode below). `Collections`, `OptionStyles` and `OptionColors` are read as [Collections](collections.md)
describes. `Variants` and `DarkVariant` are read as [Theme variants](look.md#theme-variants) describes. Every value is checked for shape; one that fails, and any the
entry leaves out, keeps the configured value, so a half-filled theme renders. A link is a path on the
site or an absolute http or https URL. Set `Url`: without it the feed and sitemap fall back to the
host the tenant was found by. A link in `HeaderLinks`, `TopBar` or `FooterColumns` may also carry
`badge`, a marker of up to 12 characters drawn beside the label, and `external: true`, which the
built-in header does not need (every header link is already a plain anchor) and a theme can read.

`TimeZone` (or `timeZone` in the config) is an IANA name such as `Asia/Manila`. Dates, from the byline to a
`date` binding, show in that zone. Without it a timestamp follows the server's zone, so a host in UTC can put an
evening event on the day before. A bare `YYYY-MM-DD` names a calendar day, so it formats in UTC either
way and keeps its day. A name the runtime does not know is ignored.
`Robots` (or `robots` in the config) is `{ "disallow": ["/api/"] }`. Each path is added as a `Disallow` line next to
`Allow: /` in the generated robots.txt. An entry that is not a string starting with `/` is dropped, which includes
anything with a newline or other control character, and the list is capped at 100 entries. Dropped entries are said
once in the server log. An empty `disallow` in the site setting clears the config list; a list whose entries were all dropped falls back to it. A holding site keeps `Disallow: /` whatever is set, and a site with no `Robots` gets the same
file as before.
A link in `HeaderLinks` or `MenuLinks` may also carry `activeOn` and `children`; see
[The built-in header](#the-built-in-header).

`createSiteLayout` and `createSiteMetadata` render the root layout from all of this: `lang`, the
faces, the palette, the top bar, header links, footer columns, social links and the copyright line.

**What the site serves at `/`.** Every site used to be a blog at the root, because the root route
mounted the post index and nothing else could be named:

| Field | Type | What |
| --- | --- | --- |
| `HomePath` | string | A site path such as `/home`. The page the Pages module serves there is the home page. Nothing served there falls back to the index, so naming a page before writing it is safe |
| `HomeCollection` | string | The key of a collection. Its index is the home page. `HomePath` wins when both are set |

Neither set, `/` is the post index, which is what it was. The blog's own `post`, `author` and
`category` are ordinary `Collections` entries now, so a school whose news lives in `article` with a
`Headline` replaces `post` in its settings and gets both its list and its item pages from that entry.
The RSS link in the built-in header, and the feed alternate in the page metadata, appear only when
some collection has `feed` on, so a clinic with no posts stops advertising an empty feed.

**The words a visitor reads.** `Labels` is the visitor-facing copy, key by key. A school setting
`Locale` to `fil-PH` used to get Filipino dates beside English "min read" and "Related":

```json
{ "Labels": { "minRead": "minutong pagbasa", "by": "ni", "related": "Kaugnay" } }
```

| Key | English |
| --- | --- |
| `minRead` | `min read` |
| `by` | `by` |
| `related` | `Related` |
| `relatedNote` | `cosine similarity, computed on load, not curated` |
| `featured` | `Featured` |
| `back` | `Back` |
| `home` | `Home` |
| `preview` | The banner over a draft being previewed |
| `untitled` | `Untitled` |
| `feed` | `RSS` |
| `empty`, `emptyNote` | The notice on an index with nothing published |
| `failed`, `failedNote` | The notice on an index whose read failed |
| `shareInvalid` | `This link is not valid or has expired.` |
| `shareTitle` | `Opening a share link`: the title of the page a share link lands on |
| `shareNoScript` | What that page says to a browser that runs no script |
| `shareOpening` | `Opening the site.`: what it shows while the link is redeemed |
| `search` | `Search`: the label and placeholder on the search box |
| `searchEmpty` | `Nothing matches that.`: a search that matched nothing. A tree's search box puts what was typed in place of `{query}` |
| `searchCount` | `{count} found`: the live count a grouped `search` block announces. `{count}` is how many pages matched |
| `dialogClose` | `Close`: the close button of a `dialog` block |
| `searchGroupEmpty` | `No match here`: a product group of a grouped `search` block with nothing left in it |
| `filterInput` | `Filter`: the label and placeholder of a `filterInput` block |
| `filterCount` | `{count} shown`: the live count a `filterInput` announces. `{count}` is the rows showing, `{total}` all of them |
| `filterEmpty` | `Nothing matches that.`: what a `filterInput` says when no row matched. `{query}` is what was typed |
| `previous`, `next` | `Previous`, `Next`: a tree page's links along the reading order |
| `editPage` | `Edit this page`: the link to where a tree page is written |
| `contents` | `Contents`: the collapsed tree sidebar on a phone |
| `products` | `Products`: the label on a tree's product switcher |
| `openMenu`, `closeMenu` | `Open menu`, `Close menu`: the header's phone menu button |
| `menu` | `Menu`: the name of the phone menu's links |
| `submenu` | `{label} links`: the button beside a header link with children, `{label}` its label |
| `onThisPage` | `On this page`: the heading over a tree page's rail |
| `closeContents` | `Close`: the closed phone disclosure's control while it is open |

A key left out, or saved as anything but a word, keeps the English, so a half-filled map reads. A
build-time site passes `labels` to `defineConfig`. Nothing about a site's own content is here: a
collection's heading is its `label` and how its count reads is its `noun`.

**The colour slots, by role.** `Colors` sets any slot of the palette, one at a time. The slots are
`pageBg`, `surface`, `ink`, `proseInk`, `secondaryInk`, `muted`, `hairline`, `accent`, `accentHover`,
`accentInk`, `accentTint`, `accentTintBorder`, `accentBorderStrong`, `inverse`, `inverseChrome`,
`inverseInk`, `inverseAccent`, `code` and `success`. A role says where a colour goes rather than what
it looks like: `inverse` is the band that reverses the page, the footer and a code panel and an
inverse block, so a bakery with a cream footer sets `inverse` to cream and reads right doing it.

```json
{ "Colors": { "accent": "#17458F", "inverse": "#F4E3C1", "inverseInk": "#3B2A17" } }
```

Six slots shipped in 0.3.0 under barakocms.com's own names, and those still work: `darkPanel`,
`darkPanelChrome`, `darkPanelInk`, `darkPanelAccent`, `codeGreen` and `accentTintBorderStrong` are
read into `inverse`, `inverseChrome`, `inverseInk`, `inverseAccent`, `code` and `accentBorderStrong`.
Setting either name sets both, so a tenant saved before the rename keeps its site and a consumer's
own component reading `theme.colors.darkPanel` keeps compiling. The old names are deprecated and go
in 2.0.0. An `OptionStyles` or `OptionColors` entry naming an old slot resolves too.

Sizes work the same way. `Text` is the type scale by role, `meta`, `small`, `body`, `lead`,
`subheading`, `heading`, `title`, `display` and `pageTitle`, and `Space` is the spacing scale. The
blocks and the screens read those names, so a tenant that wants bigger headings sets `title` once
instead of asking for a release.

**How many items, per tenant.** `PageSizes` sets the four counts for this site, each on its own:

```json
{ "PageSizes": { "index": 50 } }
```

A bakery listing 50 products and an agency listing 9 case studies run the same image. A key the
entry leaves out keeps the configured count, and a collection's own `pageSize` still wins over the
site's. barakoCMS clamps a public list at 100 whatever is asked for, so a larger number is not an
error and does not buy more rows.

**Paths this site does not serve.** `ReservedSlugs` adds to the configured reserved list:

```json
{ "ReservedSlugs": ["shop", "status"] }
```

A first segment on it is left out of the menu and the sitemap, and a page there is never asked for.
The sitemap lists every published page, not only the menu: the pages in the menu, the internal targets
of `HeaderLinks`, and each page of the page type that answers at `/slug`. Region pages, a collection's
`indexPage` and `noIndex` pages are left out. On a build with `PRESS_TRAILING_SLASH=true` the sitemap
and the feed write the trailing slash.
It is what a proxy in front of this domain answers instead of the renderer, which is a fact about
one tenant rather than about the image. It only ever adds: a tenant cannot free a segment the app's
own routes already hold, because a page there would sit behind a route file and render nowhere. A
tenant's collection routes need no entry, since those are read off its settings already.

**Fonts, from an allow list.** A family name on its own is loaded from Google Fonts, which is what it
has always meant:

```json
{ "Fonts": { "heading": "Zilla Slab" } }
```

A site that cannot use Google Fonts, a school with a licensed face on its own host or a tenant that
must not send visitor addresses to a third party, names the stylesheet instead:

```json
{ "Fonts": { "heading": { "family": "Zilla Slab", "url": "https://type.school.example/zilla.css" } } }
```

A serif face needs a serif stack behind it while it loads. Add `"fallback": "serif"` and the family is
followed by `Georgia, 'Times New Roman', serif` instead of the sans stack:

```json
{ "Fonts": { "heading": { "family": "Source Serif 4", "fallback": "serif" } } }
```

Leave it out, or set `"sans-serif"`, for the configured stack. Any other value is ignored.

That URL is a tenant's setting on its way into a `<link>` in every visitor's page, so which origins a
page may reach is the deployment's decision and not the tenant's. `PRESS_FONT_ORIGINS` is the list:
origins separated by commas or spaces, each `https://host`, a bare host read as https.

| `PRESS_FONT_ORIGINS` | What a page may link |
| --- | --- |
| unset or blank | Google Fonts, and nothing else. This is what every site rendered before the list existed |
| `https://type.school.example` | That origin only. Nothing goes to Google Fonts, the built-in link and its preconnects included |
| `fonts.googleapis.com, type.school.example` | Both |

A URL on any other origin is refused: no link to it is rendered, the role falls back to its family
name, and the server log says so once rather than once a page view. The list replaces the default
rather than adding to it, which is what gives a tenant that must not reach Google Fonts a deployment
where nothing can. `createSiteLayout(config, { loadFonts: false })` still turns off every font link
for the whole image.

Only an absolute https URL is kept, for the whole chain: http is blocked as mixed content on every
site this serves, so allowing it would mean rendering a link that never loads. A role the tenant names
is the tenant's, family and stylesheet together, so a family set with no url clears a configured
stylesheet rather than leaving the page loading a face it no longer uses. A build-time site sets the
same thing in `theme.fontSources`, and it is held to the same list.

**Analytics, from an allow list.** A site counted by Umami names the tracking script and its website
id, and every page of the site gets `<script defer src="..." data-website-id="...">` in its head:

| Setting | What |
| --- | --- |
| `AnalyticsScript` | The Umami script, an absolute https URL |
| `AnalyticsWebsiteId` | The site's Umami website id, a UUID |

Both are a tenant's settings on their way into a script tag in every visitor's page, so which origins
a page may run a script from is the deployment's decision and not the tenant's. `PRESS_SCRIPT_ORIGINS`
is the list, written the way `PRESS_FONT_ORIGINS` is: origins separated by commas or spaces, each
`https://host`, a bare host read as https. Unset or blank, it allows nothing, so a deployment that sets
nothing renders the head it rendered before, whatever its tenants have saved.

The tag renders only when the URL is https with no credentials, its origin is on the list, and the id
is a UUID. Anything else renders no tag, and a refused origin is said once in the server log. Only
the site's own pages carry the tag: the holding page and the document a request with no tenant gets
do not. A build-time site sets `site.analyticsScript` and `site.analyticsWebsiteId` in its config,
held to the same list, and a tenant's settings win over them. On a request-time site that means a tenant that
sets neither field reports to the config's website id, so leave them out of a config that serves
more than one tenant. This is Umami's script and nothing
else; there is no setting that puts other markup in the head.

The tag is part of the cached page, like every other identity field, so a change to either setting
reaches visitors on the next revalidation: the webhook that follows publishing the settings entry, or
the backstop.

`PRESS_SCRIPT_ORIGINS` is read when a page renders, not when it is served. A page already cached keeps
the tag it was rendered with, so removing an origin, or clearing the settings, reaches a cached page
only when that page renders again: on a purge from the webhook, or the backstop. To stop a script at
once, deploy with the new list and purge the site's cache tag, or rebuild a build-time site whose
pages were prerendered. Content routes stay cacheable on purpose; this is the price.

barakocms.com, as the worked example:

1. Register the site in Umami, through the console's Analytics page or
   `POST /api/analytics/websites` on the barakoCMS API. The answer's snippet holds the script URL and
   the website id.
2. Allow the script's origin on the renderer: `PRESS_SCRIPT_ORIGINS=https://playground.baryo.dev`.
3. Set both in the tenant's `site` entry and publish it:

```json
{
  "AnalyticsScript": "https://playground.baryo.dev/analytics/script.js",
  "AnalyticsWebsiteId": "0f6a1c2e-3b4d-4e5f-8a9b-1c2d3e4f5a6b"
}
```

The id above is a placeholder; use the one Umami gave.

A site that draws its own root layout instead of `createSiteLayout`'s (barakocms.com's theme does)
gets no tag from the engine's head. Put `<SiteAnalytics site={cfg.site} />` in that layout's
`<head>`. It applies the same checks and the same allow list, and renders nothing when they fail. A look check that captures a page carrying the
tag should refuse the script with a `block` glob such as `**/analytics/script.js`, so a capture never
depends on the tracker answering.

**The page's own Content-Security-Policy.** Each page of a site carries a
`<meta http-equiv="Content-Security-Policy">` built for that site, so the site is held to what it may
load behind any proxy and not only behind the bundled Caddyfile. It is made of:

| Directive | Allows |
| --- | --- |
| `script-src` | `'self'`, `'unsafe-inline'` (the renderer writes inline scripts), and the analytics script's origin when the page renders the tag |
| `connect-src` | `'self'` and the same analytics origin |
| `style-src` | `'self'`, `'unsafe-inline'`, and the origins in `PRESS_FONT_ORIGINS` |
| `font-src` | `'self'`, `data:`, the same origins, and `fonts.gstatic.com` when Google Fonts is one |
| `img-src` | `'self'`, `data:`, `https:`, and the http origins on localhost, 127.0.0.1 or `*.localhost` named by the CMS address or `PRESS_MEDIA_ORIGINS` (local development) |
| `media-src` | `'self'`, `https:`, and the same local origins |
| `frame-src` | An `https://` origin for each of the site's embed hosts: `embedHosts` in the config, or the tenant's `EmbedHosts` setting. `'none'` when it has none |

Media from an http host other than localhost is blocked, so serve it over https. In a compose stack `CMS_URL` is an internal name a browser cannot reach, so set `PRESS_MEDIA_ORIGINS` to the origins the browser uses, such as `http://admin.localhost:8080 http://api.localhost:8080`, separated by commas or spaces. Only `localhost`, `127.0.0.1` and `*.localhost` are read, each cut to its origin. The bundled Caddyfile sends a header policy of its own that allows only https media, and a browser holds a page to both, so behind it these origins stay blocked. An https CMS needs
no entry, since `https:` covers it. The embed block frames only a URL on the default https port,
because `frame-src` names each host without a port.

Analytics: `connect-src` names only the script's own origin. A tracker that sends its data to an
origin other than the one its script loads from is blocked. A self-hosted Umami, whose script and
endpoint share one origin, works.

The directives that never depend on a site (`object-src 'none'`, `base-uri 'self'`,
`frame-ancestors 'self'`, `form-action 'self'`) go in a header from `next.config.ts` instead, because
a browser ignores `frame-ancestors` in a meta tag and the header is fixed at build time.

Every value that goes into the policy has to be a scheme, a host and an optional port. A setting that
holds a space, a semicolon, a quote or a star is dropped, so no setting can add a directive or a
keyword. A page carries the policy of its own site: one tenant's embed host is not in another's. The
holding page gets it too, without an analytics origin.

A meta policy applies to what comes after it. Under Next the policy lands after a few tags Next
writes itself (the charset and viewport meta, its same-origin script and stylesheet tags, and the
preloads for the font stylesheets), and before every font link, inline style and script the layout
writes. Those earlier tags are from the page's own origin or an origin the policy allows.

`PRESS_CSP=off` stops the meta tag, for a deployment that sends a policy of its own. The tag is also
left out when `NODE_ENV` is not `production`, because Next's development server needs eval.
`PRESS_CSP`, `PRESS_SCRIPT_ORIGINS`, `PRESS_FONT_ORIGINS` and `PRESS_MEDIA_ORIGINS` are read when a page renders. A
build-time site's static pages have the meta baked in when `next build` runs, so a changed value
reaches them only when the page renders again (a rebuild, or a purge for a revalidated page), and
`PRESS_CSP=off` has to be set in the environment of the build for such a site. The reference
`Dockerfile` does not pass `PRESS_CSP` to its build stage (it sets only `PRESS_TRAILING_SLASH` and
`BASE_PATH` there), so a build argument alone does not reach it. The reference image builds no pages
from a CMS, so for it the value is read at request time.

The bundled Caddyfile sends its own policy as well, and a response that carries both is held to
both. So behind that Caddyfile a tenant's embed host has to be in `CSP_FRAME_ORIGINS` too, and the
analytics origin in `CSP_SCRIPT_ORIGINS` (which the Caddyfile also allows in `connect-src`): the same
origins as `PRESS_SCRIPT_ORIGINS`, written as `https://host` separated by spaces. A plugin block that
loads a script, frame or stylesheet from another origin is blocked by the page's policy, so a
deployment that installs one sets `PRESS_CSP=off`. Behind the bundled Caddyfile, `CSP_SCRIPT_ORIGINS`,
`CSP_FRAME_ORIGINS` and `CSP_FONT_ORIGINS` must also name what the plugin loads.

A site that draws its own root layout puts `<SitePolicyMeta config={cfg} site={cfg.site} />` first in
its `<head>`, ahead of `SiteAnalytics`, so it applies before the layout's own links and scripts.
`sitePolicy` is exported too, for a site that builds the string itself.

**Header and footer as block regions.** The built-in header and footer take links and text and
nothing else, so a clinic that wants a light footer with opening hours and a map cannot have one, and
a school that wants an enrolment banner with a button cannot either. Point a region at a page and its
blocks are drawn there instead, resolved and bound exactly as the page route resolves and binds them.

| Field | Type | What |
| --- | --- | --- |
| `HeaderPath` | string | A site path such as `/site/header`. The page served there is drawn in place of the top bar and the header band |
| `HeaderTone` | string | `page`, `surface`, `accent`, `inverse`, `gradient`, `wash`, or a name from `Tones`: the tone behind the header region. `page` when unset or not one of those |
| `FooterPath` | string | A site path such as `/site/footer`. The page served there is drawn in place of the footer |
| `FooterTone` | string | The same names, behind the footer region |

Set neither and nothing changes: `TopBar`, `HeaderLinks`, `FooterColumns`, `SocialLinks` and
`Copyright` draw the built-in chrome with the markup they always had, which is what keeps a site
whose own CSS keys off that markup rendering. A path with nothing served at it does the same, so
naming a page before writing it is safe, and so is a typo.

## The built-in header

With no `HeaderPath`, the header is the logo, the page menu, `HeaderLinks` and the feed link. Four
more settings shape it:

| Setting | What |
| --- | --- |
| `activeOn` on a link | Space separated site paths the link is current on. `/` is the home page alone; any other path covers itself and everything below it, so `/docs` is current on `/docs/intro`. A trailing slash is ignored. The current link gets `aria-current="page"` and the class `bp-current`. It can name a path the link does not point to: a chat server's link can be current on `/community` |
| `children` on a link | Links under this one, one level deep, each with its own `label`, `href`, `badge`, `external` and `activeOn`. Drawn as a dropdown that opens on hover and on keyboard focus and closes on Escape and when focus leaves, beside a button with `aria-expanded` that opens it too. A child's `activeOn` marks its parent current as well. The parent keeps its own `href` |
| `MenuLinks` | The rows of the phone menu, in the shape of `HeaderLinks`. Children are drawn as an indented group. Unset or empty, the phone menu shows `HeaderLinks` |
| `HeaderActions` | Up to four call to action links after the header links, each `{ label, href, variant }` with `badge` and `external` as on any link. `variant` is `primary` (filled with the accent), `secondary` (outlined) or `plain`; unset or unknown is `primary` |

Below 48rem, a site that uses any of these gets a menu button in place of the header links and the
actions, opening a sheet with the `MenuLinks` rows, the feed link and the actions. The button is a
`details` element and every link is in the server's HTML, so the menu and the dropdowns work
without JavaScript; the script adds Escape and keeps `aria-expanded` true to what is shown. The
words on the controls are `openMenu`, `closeMenu`, `menu` and `submenu` in `Labels` (`submenu` is
`{label} links`, with the parent's label in place of `{label}`).

A site that sets none of them gets the header it had before, byte for byte.

**Recipes on the header's parts.** `HeaderRecipes` names a style recipe from `StyleRecipes` for each
part of the built-in header, the way a block names one with `recipe`. A part's recipe replaces that
part's own look, its declarations and its classes; a part with none, or a name the theme has no
recipe for, draws as it did.

```json
{ "links": "nav-track", "link": "nav-pill", "current": "nav-pill-on", "badge": "nav-badge", "action": "cta", "brand": "brand" }
```

| Part | What it reaches |
| --- | --- |
| `links` | The row `HeaderLinks` sit in. It keeps the class `bp-header-links`, so the phone breakpoint still hides it |
| `link` | Each top level header link |
| `current` | The top level link that is current by its `activeOn`, in place of `link`. It keeps `aria-current` and `bp-current`. Unset, the current link wears `link` |
| `badge` | Every badge in the header and the phone menu |
| `action` | Every `HeaderActions` link, whatever its variant, in the header and the phone menu. `data-variant` stays on the element |
| `brand` | The logo or name that links home |

The dropdown's rows and the phone menu's rows keep their own look. A hover or focus style is a class
in the recipe, written in the site's own stylesheet, as on any recipe.

**An icon sprite.** `IconSprite` puts symbols on every page, so a tree's `icons` (`#ic-search`,
`#ic-chevron`) can name the site's own glyphs without an overlay. It is keyed by the symbol's id, each
entry a box and its paths:

```json
{
  "ic-search": { "viewBox": "0 0 24 24", "paths": ["M10 4a6 6 0 1 0 0 12a6 6 0 1 0 0-12z", "M15 15l5 5"], "fill": "none", "stroke": "currentColor", "strokeWidth": 2 },
  "ic-chevron": { "viewBox": "0 0 12 12", "paths": ["M2 4l4 4 4-4"] }
}
```

`fill` and `stroke` are `currentColor` or `none` (`fill` is `currentColor` and `stroke` is `none` when
unset), so a glyph takes the colour of the text around it. The sprite is drawn as elements, never as
SVG markup a tenant wrote: an id is a name, `viewBox` is four numbers and a path is path data, so
nothing in it can run or load anything. A symbol with anything else in it is left out whole. Up to
64 symbols of up to 16 paths each.

A symbol's id starts with `ic-`, and one without the prefix is left out. The sprite is the first thing
on the page and a browser takes the first element with a given id, so a symbol called `search` would
take `#search` from a `## Search` heading. Keep the rest of the id clear of the site's headings and
block anchors too: a `## IC chips` heading is `ic-chips`. A build-time site sets `site.iconSprite`.

**Reveal on scroll.** `RevealOnScroll` set to `rise` or `fade` makes every section band of a page
lift or fade in as it scrolls into view, the way a `reveal` block does with what it holds, without
wrapping each band in one. Unset, nothing moves; `off` turns off a reveal the config set. It is CSS
(`animation-timeline: view()`), with no script: a band is drawn where it ends up and the animation
only takes it away and puts it back, so a visitor who asked for reduced motion, and a browser
without view timelines, sees every band in place. Header and footer regions are left alone. A
build-time site sets `site.revealOnScroll`.

A region page is chrome rather than somewhere to go, so it is left out of the menu and the sitemap,
and it answers 404 at its own route: what it holds is already on every page. A collection's
`indexPage` is treated the same way.

A header region replaces the whole band, the site name, the menu and the RSS link along with the top
bar. Two blocks put the built-in header's parts back in it, drawn from the same settings:

| Block | What |
| --- | --- |
| `siteNavigation` | `HeaderLinks`, in a `nav` named by `label` (`menu` in `Labels` when unset). A link's `activeOn` marks it current and its `children` open as the header's dropdown, with the same markup and the same behaviour. `gap` is a spacing step. `recipe`, `linkRecipe`, `currentRecipe` and `badgeRecipe` name style recipes for the row, a link, the current link and a badge; each unset one takes the part named in `HeaderRecipes`. Draws nothing on the holding page |
| `siteLogo` | The logo, linking home, named by `LogoAlt`. `show` is `logo`, `name` or `both`; unset, the logo when the site has one and the name when it does not. With both, the image is decoration so the name is read once. `recipe` names a style recipe, and unset takes `brand` from `HeaderRecipes` |

There is no phone menu in a region: `siteNavigation` wraps its links onto more lines on a narrow
screen instead.

A build-time site sets the same thing in its config, and a tenant's settings win over it:

```ts
export const config = defineConfig({
    site: { name: "Mabini Clinic", url: "https://clinic.example" },
    pages: "",
    regions: { footer: { path: "/site/footer", tone: "surface" } },
});
```

The registry the regions render with is the one passed to `createSiteLayout(config, { blocks })`, and
the built-in blocks when none was passed.

**Caching per tenant.** Every read carries the tenant in `X-Tenant` and in its cache tag,
`<cacheTag>:<tenant>`, and a narrower tag beside it: `<tenant tag>:entry:<type>:<slug>` on a read of
one entry, `<tenant tag>:type:<type>` on a list, a search, the settings and the page tree. The webhook
purges the tags of the tenant its host resolves to, so point each tenant's webhook at
`https://<that tenant's domain>/api/revalidate`, signed with that tenant's own key (see
[One key per tenant](caching.md#one-key-per-tenant)). A publish on one tenant leaves every other tenant's cached
reads in place.

**When the CMS is down.** Each successful read is also kept in the store, keyed by CMS, tenant and path.
A read that fails with a network error, a 5xx, or no answer within `cmsTimeoutMs` answers from the
last good copy and logs a warning; the next successful read replaces it. For ten seconds after such a
failure that read answers from the copy without asking the CMS, so an outage costs one request per
read every ten seconds rather than one per visitor. The same holds after a purge: a publish that lands
within those ten seconds shows once the ten seconds are up. Known hosts keep resolving the same way. A page that was cached
for a tenant keeps answering 200 with that tenant's identity and theme. A tenant never gets another
tenant's kept answer.

**Holding mode.** A tenant can show a holding page on every route in place of its site, for a launch,
maintenance or a seasonal break, and share the real site with a few people through site share links.
Three fields on the `site` entry control it:

| Field | Type | What |
| --- | --- | --- |
| `Mode` | string | `Live` or `Holding`. Unset, or anything else, is `Live` |
| `HoldingPath` | string | A site path such as `/coming-soon`. The page the Pages module serves there is the holding page. Empty, or nothing served there, renders the default holding page: the name, the tagline and `HoldingMessage`, in the theme |
| `HoldingMessage` | string | The line the default holding page shows under the name and tagline, as text, for example `Closed until 6 January.` Unset or blank shows no line. Read only while holding. For more than a sentence, use `HoldingPath` |

Holding is presentation, not access control: the API still delivers every published entry. Content
that must stay hidden before launch stays unpublished with a scheduled publish.

While a tenant is holding, for that tenant only:

- every page answers the holding page with `noindex` and `Cache-Control: private, no-store`. A page
  stops in `siteConfig` with a not-found before it reads anything, so its content and its title never
  reach the response. Next has already sent the status by then, so it is 200, the same for a path
  that exists and one that does not;
- the holding page is read with `GET /api/public/pages/resolve?path=<HoldingPath>` and rendered with
  the page renderer and the registry passed to `createSiteLayout(config, { blocks })`;
- a link to `HoldingPath` is left out of the header, top bar and footer. `feed.xml` and `sitemap.xml`
  are 404 for everyone, session or not, and `robots.txt` answers `Disallow: /` with no sitemap line;
- route handlers (revalidate, blocks, `/_share`, `/api/share/redeem`) and `/_next/static` are served
  as usual.

Switching `Mode` is a publish: the webhook drops the tag the settings read carries and the next
request reads the new settings. No deploy.

**Site share links.** barakoCMS creates, lists and revokes them; anyone who may update the `site` type
can. A client is given `{site Url}/_share#{key}`. The key is in the fragment, so no server log, proxy
or referrer sees it:

1. `/_share` is a tiny page. Its script reads the fragment, removes it from the address and history,
   and posts the key in a form to `/api/share/redeem`. Without JavaScript it says the link needs
   JavaScript. No key is ever accepted in a query string.
2. `/api/share/redeem` asks barakoCMS once, `POST /api/public/site/share-links/redeem` with the key in
   the body and the tenant header. On 200 it sets `__Host-press-share` (HttpOnly, Secure,
   SameSite=Lax, Path=/, no Domain, so only that host gets it) and answers a `no-store` 303 to `/`.
   On 404, 429 or any failure it sets nothing and sends the visitor to `/#share-invalid`, the holding
   page with "This link is not valid or has expired." A post whose `Origin` or `Sec-Fetch-Site` names
   another site is refused the same way. The key is never logged. It goes only over https, to
   loopback, or to a host named in `CMS_TRUSTED_HTTP_HOSTS`. On any other plain http `CMS_URL` nothing
   is sent and the visitor gets the same answer as for a failure.
3. With a valid cookie that visitor sees the real site for that tenant. A forged, expired or
   other-tenant cookie is ignored.

The cookie holds no key. It is an expiry and an HMAC-SHA256 over the tenant and that expiry, so each
later request is checked in process without asking the CMS, and a cookie made for one tenant opens no
other. It needs one setting:

| Variable | What |
| --- | --- |
| `PRESS_SECRET` | The HMAC key, at least 32 characters, for example `openssl rand -base64 48`. Read per request. Unset or shorter, no session is issued or accepted and everyone gets the holding page. Every instance behind one domain needs the same value. `PRESS_PREVIEW_SECRET` is read in its place when `PRESS_SECRET` is unset. See [One secret](caching.md#one-secret) |
| `CMS_TRUSTED_HTTP_HOSTS` | Optional. Host names, separated by commas or spaces, whose plain http `CMS_URL` may carry the renderer key, viewer sign-in, viewer token reads and share link keys. Each has to equal the host of `CMS_URL` exactly (no wildcard or suffix, port ignored). Off by default. Set it only for a host on a private network you control. The shipped `compose.yml` uses `api` unless `.env` sets it, and an empty value turns it off. A URL with a user name or password is refused on a listed host, and an IPv6 entry is written in brackets, such as `[fd00::5]`. Read per request |
| `CMS_RENDERER_KEY` | Optional. Sent to barakoCMS as `X-Barako-Renderer-Key` when a link is redeemed, and on every delivery read when the CMS URL is https, loopback or a host named in `CMS_TRUSTED_HTTP_HOSTS`, and must match the renderer key barakoCMS is configured with. Read per request and never logged. Unset, no key header is sent |

**Redemption is rate limited per tenant and visitor.** Every redemption leaves this container from the
same address, so barakoCMS needs the visitor's address to tell visitors apart. Name the header a
proxy in front sets it in, `sites: { visitorIpHeader: "x-real-ip" }`, and it is sent on as
`X-Barako-Visitor-IP`. Name it only behind a proxy that sets that header and strips a caller's value,
the same rule as `hostHeader` and `tenantHeader`. A value that is not exactly one IPv4 or IPv6
address, a comma separated list included, is not sent. barakoCMS trusts the address only when
`CMS_RENDERER_KEY` matches, so both are needed for a per visitor limit. With no header named nothing
is sent: a Next route handler never sees the socket's address, and the `X-Forwarded-For` Next adds
keeps whatever a caller put there.

**Viewer sign-in forwards the visitor.** With `CMS_RENDERER_KEY` set, the viewer sign-in calls (password
login, the second step, and the social exchange) send the visitor's address, user agent, and a device
id when the browser request carries one, so the CMS can count each viewer on their own and judge the
visitor's device and not this server's. Without the key none of the three is sent. Press makes up no
device id and logs none of the three. A form post or a provider callback carries no custom
`X-Device-Id`, so with the stock `viewerSignIn` form the address and user agent are what reach the CMS.
Whether that stops repeat device approval is the CMS device gate's call, which Press cannot see.

The address needs `sites.visitorIpHeader`, the same setting as above: with the key and no header named,
no address is sent and the CMS records no device. A header the proxy in front does not strip lets a
visitor choose the address the CMS counts and records for device trust, so name it only behind a proxy
that sets it and strips a caller's value. The user agent is cut at 512 characters, and a device id must
be 1 to 128 visible ASCII characters or it is not sent.

**A session lasts until the link expires or for 24 hours, whichever is sooner.** Opening the link
again starts a new one while the link is valid. **A revoked link can keep working for up to 24
hours** for someone who already opened it, because the session is checked here, not in barakoCMS. To
end every session now, change `PRESS_SECRET`, which does it for every tenant on that
deployment, and changes every tenant's webhook key with it.

**Links to one entry or one page.** barakoCMS 4.6 also makes links that open one entry, whatever its
status, or one page (barakoCMS #1089), in the same `{site Url}/_share#{key}` form. `/api/share/redeem`
asks `POST /api/public/site/share-links/open` what the key opens, and an API older than 4.6, which
has no such route, is asked `redeem` as before:

- a link to the site starts the session above, on a holding tenant;
- a link to an entry or a page sets `__Host-press-link` and answers a `no-store` 303 to where it
  opens: the item page of the collection that renders the entry's type, or the path the page link
  was made for. The cookie holds the key sealed with AES-256-GCM under a key derived from
  `PRESS_SECRET`, with the tenant and that path, so the browser cannot read it and it opens nothing
  on another tenant or another path. It lasts until the link expires or 24 hours, whichever is
  sooner, and opening another such link replaces it.

The proxy sends a request for that path, from a visitor holding that cookie, to
`/_press/<tenant>~link~<host>/_link/<path>`, with `X-Robots-Tag: noindex, nofollow` and
`Referrer-Policy: no-referrer`. That route is `createSharedLinkPage(config, blocks)`, mounted at
`app/%5Fpress/[site]/%5Flink/[[...path]]/page.tsx` with `export const metadata = sharedLinkMetadata`
and no `generateStaticParams`. It asks barakoCMS again on every request and draws the entry with
the collection's item view, or the page with its blocks; a holding tenant shows it too. A revoked
or expired link is a 404 on the next request, unlike a site session. An entry of a type no
collection with a route renders opens nothing. The key is never logged and is in no URL the
renderer writes. A build-time site has no proxy and opens none of these.

Whether a request gets the holding page is decided by the proxy, from the cookie, once per request,
and the answer is a segment of the path the render is kept under. A render made for a visitor with a
session is never served to one without, or the reverse, because the two are different paths. A page
you write by hand must call `siteConfig(config, params)` before it reads or renders anything, which
is what keeps it behind the holding page and what gives it its tenant. A build-time site has no
settings entry and no holding mode.

`generateStaticParams` factories return nothing on a request-time site, since there is no tenant at
build. `scripts/two-hosts.sh` runs the built reference app against a stand-in CMS with two tenants
and checks all of the above; CI runs it on every push.
