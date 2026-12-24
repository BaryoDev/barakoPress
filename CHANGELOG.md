# Changelog

## Unreleased

- A related band survives one short 429 from the CMS. Before, a post page drawn while the CMS answered a semantic search with 429 got an empty band, with nothing in the log, and kept it until the page was rendered again. Now `semantic` (which `listRelated` and `listRelatedItems` use) asks once more after the `Retry-After` of a 429 when that is 2 seconds or less, and after 1 second when the header is missing or not a number of seconds, as long as the first attempt and the wait together stay under `cmsTimeoutMs`. A 429 that asks for longer (the CMS's per address limit asks for 60 seconds), a 503, a second refusal and any other error are not retried. A band left empty by a refusal or an error writes one warning with the type and, when the CMS answered, the status, and never the query. A 404 and an empty list from the CMS write nothing. A query over 500 characters, which the CMS answers with 400, is now cut to the CMS's limit of 500, never in the middle of a character such as an emoji. `CmsError` has a new `retryAfter` field holding the header of a 429 or 503 as sent. `search` is unchanged. On a deployment with `sites`, a 429 or 503 on a search that has a kept last good answer is still answered with it, as before: nothing is asked again, and the line written is the kept answer's own, which names the request path.
- `CMS_TRUSTED_HTTP_HOSTS` trusts a plain http `CMS_URL` to the host names it lists, separated by commas or spaces. Before, the renderer key, viewer sign-in (password, second step and social) and a viewer's token reads went only over https or loopback, so the Compose stack's `http://api:8080` sent no key and answered sign-in as unavailable. A name has to equal the URL's host exactly: no wildcard, suffix or address range, the port is ignored, and a URL with a user name or password is still refused. Unset or empty, nothing changes. The shipped `compose.yml` uses `api` unless `.env` sets the variable, and an empty value turns it off, so a stack brought up from it now sends the renderer key and signs viewers in. Set it only for a host on a private network you control. Share links now follow the same rule: a site on plain http to a host that is neither loopback nor listed no longer sends share link keys (`/api/share/redeem` treats it as a failed redemption and sends the visitor to `/#share-invalid`), so it needs the host on `CMS_TRUSTED_HTTP_HOSTS`. A listed IPv6 host is written in brackets, and a name with a scheme, port, path or user name never matches and is said once in the log.
- Viewer sign-in forwards the visitor to the CMS. Before, the password login sent the renderer key and nothing about who was signing in, and the social exchange sent the address but not the user agent or device id, so the CMS counted every viewer sign-in against Press's own address and, where device trust is enforced, judged the device by Press's request and not the visitor's. Now the password login, the second step (`/api/auth/mfa/verify`) and the social exchange send `X-Barako-Visitor-IP` (the header `sites.visitorIpHeader` names, kept only when it is exactly one IPv4 or IPv6 address, as for share links), the visitor's `User-Agent` and their `X-Device-Id` when the request carries one. Press makes up no device id, and a form post or a provider callback carries no custom one, so with the stock sign-in form the address and user agent are what reach the CMS. Whether that stops repeat device approval is the CMS device gate's call. The address needs `sites.visitorIpHeader`: with the key and no header named, none is sent. All three go only when `CMS_RENDERER_KEY` is sent, since the CMS ignores them without it, and none is logged. The social exchange no longer sends the address without the key. `signIn` takes the visitor headers as a fourth argument, `verifySecondStep` as a fourth and `exchangeCode` in place of its visitor address (the fourth), built with `visitorHeaders(config, request)`. barakoCMS 6.0 uses them to count each viewer on their own and to judge the visitor's device instead of Press's (see "A renderer serving many sites" in its deploy guide).
- A viewer whose account needs a second sign-in step can finish signing in, on the password path and on the Google, GitHub and Facebook path. Before, the password route answered unavailable when the CMS asked for a code and the social callback showed a line saying the site could not do it. Now the `viewerSignIn` block draws a code form in place of the password form while a challenge is held, and the code is posted to the existing `POST /api/viewer/login` route as `code`, so a site that mounted login mounts nothing new. Needs barakoCMS 4.0 or later, or 5.5.0 for the provider path, and `PRESS_SECRET`. A site with no secret still answers `?signin=mfa`, with the line "That account asks for a second step, which this site is not set up for." A JSON call to `/api/viewer/login` answers 202 `{ "signedIn": false, "step": "code" }` when the challenge is held, and 502 `{ "error": "unavailable" }` on a site with no secret.
- The second step's challenge is kept in `__Host-press-mfa` (`__Secure-press-mfa` under a base path), an `HttpOnly`, `Secure`, `SameSite=Lax` cookie that lives five minutes, is encrypted with a key derived from `PRESS_SECRET` and holds the challenge, the return path and the tenant. It is in no page, URL, response body or log line. A good code starts the viewer session the way the password path does, and on a site with a tenant set only for a token whose `tenant` claim is that tenant, and clears the cookie. A wrong code, a locked account, the CMS's own limit and a CMS that did not answer leave the code form up with `?signin=verify` and the one line "Could not sign in. Try again.", and keep the cookie, so a mistyped code is one call to the CMS. Starting over from the password would clear the CMS's wrong-code count, so the cookie is cleared only by a good code, by "Use a different account", and when it cannot be opened. A challenge too large for a cookie is refused with the plain line and one log line without its text.
- Press adds no attempt counter. The CMS counts wrong codes and limits sign-in per address, and it sees Press's address, so every viewer of a site shares its `auth` limit of 5 per 15 minutes, and each code attempt uses one. A site with many viewers raises `RateLimiting:Auth:PermitLimit` on the CMS (see the pages doc).
- `signIn` takes the return path as a third argument and `exchangeCode` as a fifth, and a `SignInResult` can now be `code` or `mfa`. Enrolling a second factor, passkeys and remembering a device are not part of this.
- A gated block the viewer may not see no longer leaves a wrapper in the page. Before, its content was left out but its wrapper stayed, so the HTML still showed that a gated block sat there and what type it was, at the top level, in a container, at a `{{block:ID}}` marker and inside a preset. Now there is no wrapper, attribute or id, and the blocks that are drawn keep the numbering and ids they would have without it. A marker naming it draws nothing, like a marker that names no block. A gate's `fallback` still draws in the block's place, inside `<div data-block="gateFallback">` and with no id, so site CSS keyed on the block's type no longer matches it, and it no longer sits at the marker. A page whose blocks are all refused draws no list, and a collection whose `detailBlocks` are all refused draws an empty layout, not the entry's own view. A shared page whose blocks all draw nothing no longer writes an empty list element.
- Under `BASE_PATH=/api`, the sign-in form, the `transitionButton` form and the default `/_share` redeem path now go under the prefix: `/api/api/viewer/login`, `/api/api/viewer/transition` and `/api/api/share/redeem`. They used the helper that leaves a path alone when it already starts with the prefix, so they posted to `/api/...` and missed the route. Any other prefix, and no prefix, gave the same addresses as before. A `redeemPath` option and links an author wrote keep the old rule.
- The social sign-in callback forwards the CMS's device cookie under either name: `__Host-social_device` when the request carries one, else `social_device`, which an older CMS still sets. With both present the old one is ignored, two of the prefixed name are refused as two of the old name were, and the callback clears both names. Nothing else of the visitor's cookies is forwarded. Release this before the CMS that sets only the prefixed name.
- Viewers can sign in with Google, GitHub or Facebook through barakoCMS. The `viewerSignIn` block draws a "Continue with" link for each provider `GET /api/auth/providers` lists for the tenant, and nothing more when the CMS cannot be asked. Two new routes, `createViewerSocialStartRoute` (`GET /api/viewer/social`) and `createViewerSocialCallbackRoute` (`GET /auth/social`), answer 404 unless `viewerSessions` is on. The start route checks the provider against the CMS's list, sets a signed `__Host-press-social` cookie holding the return path and the tenant, and redirects to the CMS start route on the site's own host. The callback refuses to exchange without that cookie, posts the one-time code to `POST /api/auth/social/exchange` with the tenant and only the device cookie, writes `__Host-press-viewer` with the same attributes as a password sign-in (all three writers now share one function), and redirects to the return path with `Referrer-Policy: no-referrer`. A bad, used or expired code, a missing cookie, a timeout or a server error ends at `?signin=social` with no session and no retry. An account with a second factor ends at `?signin=mfa`, since there is no second step here yet. The callback refuses a request that carries two cookies of either name, a token whose `club` or `tenant` claim is not the site's, and sends the visitor's address (`sites.visitorIpHeader`) as `X-Barako-Visitor-IP`. Under `BASE_PATH`, the CMS's `App:BaseUrl` has to carry the prefix. It needs `ExternalAuth:CodeHandoff` on in the CMS, `PRESS_SECRET` set, and Press and the API on one host name; see `docs/pages.md`. The proxy leaves `/auth/social` alone on a request-time site that has `viewerSessions` on. The return path goes through the new `returnPath` in `site-path.ts`, which is `sitePath` plus a check of the path once decoded: one that decodes to `//` or holds a backslash or control character falls back to `/`. The `viewerSignIn` block has a `providerError` field to bind to `{{query.fberror}}` beside `error`, so a page at `/login` shows both kinds of failure. Sign-in of either kind needs an https `CMS_URL` or one on localhost, so a Compose stack that does not set `CMS_TRUSTED_HTTP_HOSTS` answers as unavailable. Every callback redirect except a success ends in a fragment, empty unless the return path has its own. A return path is kept only when the written-out form is 512 characters or fewer, `underBase` adds the base path to the start link even under `BASE_PATH=/api`, and an exchange answer that is not an object ends as unavailable.
- A theme names the variant to use when the reader's system prefers a dark scheme: `darkVariant` in `defineConfig`, `DarkVariant` in a tenant's site settings. The stylesheet carries it in a `@media (prefers-color-scheme:dark)` block that applies only while the reader has picked nothing, so the first paint is right with no script. A variant the reader picked still wins. On a theme with a dark variant, picking the base theme is now stored as `_base` under the same `press-theme-variant` key, so a dark system does not hand it back to the dark variant. A name that is not one of the theme's variants is dropped and said once in the log. A theme with no dark variant writes the same CSS and script as before. On a theme with a dark variant the root carries `data-theme-variant="_base"` for a reader who picked the base theme (exported as `VARIANT_BASE`), so a derived site's `:root:not([data-theme-variant])` now means "picked nothing". Use `:root[data-theme-variant="_base"]` for the base theme by choice, and `@media not (prefers-color-scheme: dark) { :root:not([data-theme-variant]) {} }` for the base theme by default. A variant does not set `color-scheme`.
- A variant may override tokens as well as colour slots: `{ "pageBg": "#101010", "tokens": { "accent": "#FF8A65" } }`. The tokens are written as `--t-<name>` in the variant's rule and in the dark media block, and are checked exactly as `Tokens` is. A token follows a variant only where markup writes `var(--t-<name>)` itself. A tone or a recipe in the layout and the header and footer regions follows when it names a colour slot that no token shares, and keeps the token's value when it names a token (a token named like a slot hides the slot). Blocks in a page's own content keep the base values either way. Variant names and token names are checked again where they are written into the stylesheet and the head script, so a theme built by hand cannot put a quote or a brace in either.
- A post body can place one of the entry's blocks between its paragraphs. A paragraph line that is exactly `{{block:ID}}` draws the block whose own `id` is ID, and the blocks it places are not drawn again after the view. The id is a letter or digit then letters, digits, `_` and `-`, up to 64 characters, carried on `ResolvedBlock` as `id`. Anything else on the line stays text, and so does a marker the markdown reader does not read as a paragraph line: in a fenced or indented code block, a list, a quote, a table, an HTML block or a heading. A marker there does not end the list, quote or table it sits in. A marker for an id no block has, a block the reader may not see, a bad id or a repeat draws nothing, and the body logs one line for them; a body places at most 100. The parts are rendered one by one. A marker line inside a paragraph splits it in two. Link definitions are carried to every part, up to 200 and 32 KiB of them, and the log line says how many were left out. A placed block has the theme's `lg` space above and below it. This applies on a collection that sets `blocksField` and draws its body through `ArticleView`: `createBlogPost` and `createBlogPostPreview`, and the built-in view of a collection with `layout: "article"`. On those, a body line that is exactly `{{block:x}}` is no longer shown as text. No marker is read on a custom `view` without `bodyBlocks` or on a collection with no `blocksField`, and the built-in view reads none on list and tree layouts; a custom `view` with `bodyBlocks: true` places blocks whatever the layout. `ArticleView` takes `bodyPieces` (type `BodyPiece`), `ItemViewProps` hands them on, and `createCollectionDetail` takes `bodyBlocks`: a `view` that sets it has to draw `bodyPieces` in place of the body, or the placed block is lost. The console cannot set a block's `id` yet: set it through the API or an import.
- Security: the image base moves to `node:22.24.0-alpine` in all three stages and the derived-image example, and the final stage installs the fixed busybox (CVE-2026-124747), which that base does not carry yet.

## 0.20.0 (2026-12-08)

- The shipped `compose.yml` and `Caddyfile` serve a client's own domain with no edit. A catch-all block gets the certificate on the first visit, after the API's TLS check (`/api/tenants/tls-ask`) answers 200 for a verified domain of an active tenant, and any other name gets no certificate. The client block sends the blog's response headers. `docs/deploying.md` lists the DNS records a domain needs, and a `client-domain` CI job proves two tenants on their own domains over TLS with a real Caddy.
- `compose.seed.yml` gives the API a seed file (`SEED_FILE`, `./seed.json` by default), for an apex or `www.` client domain that cannot verify through DNS. The `client-domain` check loads its tenants through it.
- Caddy now answers 421 when a request's `Host` is not the name its TLS session was opened for (`strict_sni_host`), for the three fixed names as well as client domains. A client that reuses one connection for several of them is sent to a new connection.
- Security: the image base moves to `node:22.23.5-alpine` (Alpine 3.25) in all three stages and the derived-image example. The 22.23.4 base carries openssl (CVE-2026-107494, CVE-2026-124709) and busybox (CVE-2026-140044) versions with High findings that Alpine has fixed.

## 0.19.2 (2026-11-24)

- A site pinned to a tenant (`CMS_TENANT`), or one named by `sites.tenantHeader` or the default tenant, no longer keeps a 404 for its pages after its tenant is created. Before, the first request made before barakoCMS served the tenant rendered a not-found, and Next served that cached 404 for the route until it revalidated or the container restarted. Now the proxy asks the CMS first, with one settings read remembered for a minute (5 seconds while refused), and answers 404 itself while the tenant is refused, which nothing caches. The site serves its pages within about 5 seconds of the tenant being created. A tenant found by its host was already checked by the host lookup. `scripts/new-tenant.sh` proves it against a real server in CI. A pinned tenant that barakoCMS stops serving now answers 404 within a minute, where before its cached pages stayed up until they revalidated.

## 0.19.1 (2026-11-24)

- The image `HEALTHCHECK` asks for `/api/health`, a route that answers `ok` and reads nothing from the CMS. In 0.19.0 it fetched the home page. On a site pinned to one tenant, a check made before barakoCMS served that tenant rendered a not-found, and Next served that cached 404 for `/` to the visitors after it. `compose.yml`, `compose.site.yml` and the derived image recipe use the same path, and all of them pass on any status under 500 (`compose.site.yml` asked for a 2xx before), so an image older than this one, which answers 404 there, still counts as up. A site already on 0.19.0 can restart its container once barakoCMS serves the tenant. Until it upgrades, it can also set its own healthcheck on `/api/health` that passes on any status under 500: 0.19.0 has no such route and answers Next's prebuilt 404 there, which renders nothing from the CMS. A check that asks for a 2xx fails on 0.19.0.

## 0.19.0 (2026-11-24)

- `PRESS_MEDIA_ORIGINS` names the browser-facing http origins that `img-src` and `media-src` allow, for a stack whose `CMS_URL` is an internal service name. Only `localhost`, `127.0.0.1` and names ending in `.localhost` are kept, each as its origin alone, and `CMS_URL` follows the same rule, so `http://admin.localhost:8080` now works. Any other http host, other scheme or malformed value is dropped, and https origins need no entry.
- The image base is pinned by digest (`node:22.23.4-alpine@sha256:...`, the multi-arch index) in all three stages and Dependabot moves it. The image has its own `HEALTHCHECK`, the same node fetch the compose files use, so it reports health when run without compose. The final stage removes npm, corepack and yarn, which the server never runs, so they are not in the running container's filesystem (they stay in the base layer underneath). The derived image recipe ends in the same runtime stage, and a test keeps the two equal. CI scans the built image with Trivy on every change and every night, and the publish workflow scans each pushed runtime digest on its own architecture before any tag moves. Each fails on a High or Critical vulnerability that has a fix. The scan gate also fails on a report that found no operating system packages, and a self-test in CI proves the reports it must refuse. A job proves a CycloneDX SBOM generates for `package.json`.
- A page sends its own Content-Security-Policy, in a meta tag early in `<head>`, built per site from its embed hosts (`frame-src`), the analytics origin it renders (`script-src` and `connect-src`), `PRESS_FONT_ORIGINS` and a CMS media origin on localhost, so a site is held to it behind any proxy. Every value must be a scheme, host and port, so no setting can add a directive. `object-src 'none'`, `base-uri 'self'` and `form-action 'self'` join `frame-ancestors 'self'` in the `next.config.ts` header. `PRESS_CSP=off` turns the meta tag off, and it is not sent outside production. A build-time site has the tag baked in at `next build`, so `PRESS_CSP=off` has to be set at build for it; the reference Dockerfile does not pass it to its build stage. The embed block refuses a URL on a non-default port, since `frame-src` names hosts without one. A site with its own root layout puts `SitePolicyMeta` first in its head. The Caddyfile now also allows `CSP_SCRIPT_ORIGINS` in `connect-src`, so Umami's beacons are not blocked behind it. A plugin block that loads from another origin needs `PRESS_CSP=off`, and behind the Caddyfile its origins in `CSP_SCRIPT_ORIGINS`, `CSP_FRAME_ORIGINS` and `CSP_FONT_ORIGINS` too.
- The published images, `barako-press` and `barako-press-source`, are signed with cosign (keyless) and carry a build provenance attestation. The publish workflow signs and attests each digest, verifies both against its own identity, and only then copies `latest` or `dev` from that digest, so a failed check leaves the floating tags where they were. A manual run from a branch other than master no longer publishes. How to verify is in [Deploying](docs/deploying.md#verify-the-image). A prerelease does not move `latest`, and a release tag has to be on master. Images published before this are not signed.
- Security: the `next` peer range is `>=16.4.5`, up from `>=16.3.8`. Next 16.0.0 to 16.4.4 carry GHSA-7qx7-33qx-rqx2, GHSA-f3mh-rxg3-f5g2, GHSA-pc58-hwjq-p385 and GHSA-rhh4-g77r-r9qj, fixed in 16.4.5. The reference app and the image build on 16.4.6.
- `compose.yml` pins `postgres:16-alpine` and `caddy:2-alpine` by digest, and Dependabot moves the pins and the Dockerfile base to patched builds.
- The app sends `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `frame-ancestors 'self'` and a Permissions-Policy that denies camera, microphone and geolocation itself, so the image is safe behind any proxy. A test checks that theme values and prose cannot close a `<style>` or `<script>` block.
- `compose.yml` changed. Forwarded headers are now trusted from the Caddy container alone (a fixed address, 172.28.0.10, on a fixed `edge` subnet, both overridable with `EDGE_PROXY_IP` and `EDGE_SUBNET`), where before the API trusted `0.0.0.0/0`. The client address the API sees, and so its rate limits and audit log, changes for existing deploys: if you run your own proxy in front of the API, set `ForwardedHeaders__KnownProxies__0` to its address. `AllowedHosts` is now `API_DOMAIN;SITE_DOMAIN;api` instead of `*`, so add any other hostname you route to the API. The API image is `barako-cms` 5.9.0 and the console is `barako-brew` 1.13.0 (was `barako-admin` 1.0.0). Every service drops all capabilities and sets no-new-privileges, all but the console run with a read-only root filesystem, and the database is on an internal network that only the API joins. `compose.site.yml` gets the same container hardening. The console is given the site's address and the site allows the console's origin, so the page block editor works out of the box. Rendered pages are kept in memory only (`isrFlushToDisk: false`), since the root is read-only.
- A Performance budget job on every pull request builds the production image, boots it with a CMS address that nothing listens on and fails when image size (uncompressed and compressed), startup to a built static file or memory at rest passes the budget in `perf-budget.json`. It runs on amd64 and arm64 and keeps the measured numbers as an artifact (#853).
- A share image for each post (#263). Mount `createPostShareImage(config)` at
  `app/%5Fshare/post-image/[slug]/route.ts`. With `PRESS_SHARE_IMAGE_FONT` set, a post advertises
  `/_share/post-image/<slug>?v=<updated time>` in `og:image` and `twitter:image`, a 1200 by 630 card of its title and
  category. An image in the post's SEO fields wins, then the post's cover, and only a post with neither gets the
  drawn card. A post with no title keeps the site card, and a noIndex post advertises no card and its
  card route answers 404. A draft or unknown slug answers 404, and so does a font that cannot be read or drawn with. The `v` changes when the post is edited, and the image is
  cached for an hour with stale-while-revalidate, as the page card is.
- A `filterInput` in a grouped source takes `hideEmptyGroups` (#257). The binder numbers each group in
  `data-bp-filter-group`, and the script hides a group whose rows the typed words all missed and shows it
  when one returns. The count ignores hidden groups. It is the box's own prop and off by default.
- A `dataTable` that reads as the viewer takes `search`, `searchParam`, `searchLabel` and `filters` (#7). The
  search is a GET form and a filter is a link, so each is a URL. They go to the core's authenticated
  list as `search` and `filter[field][eq]`, cut to the core's limits (200 characters of search, five
  filters, 256 characters a value), and a change of either starts again at page one. A filter value
  that the page does not list is ignored. A public table that asks for them draws none and logs a
  warning. A row link of `?record={id}` now works, and keeps the search and filters.
- A `howBuilt` block shows the page's own block configuration as JSON in a closed `<details>` (#7). It lists
  the blocks as written, so it holds no session, URL or CMS value, no `state` a binder wrote, and no
  block a gate or `showIf` hides from that viewer. It draws only on `createViewerPage`.
- The operator desk recipe for `/staff/catering` is in [pages](docs/pages.md), with the lifecycle the core
  accepts (#7).
- A `recordPanel` block shows one entry of a collection as the signed-in viewer (#7). The id comes from a
  URL parameter (`recordParam`, default `record`), and the entry is read with the viewer's token on the
  server, never cached, with no public fallback. It shows the fields the response carries and the
  entry's status. With no viewer, a bad id, a refusal or another content type it draws its `empty` text.
  It only reads on `createViewerPage`.
- A `transitionButton` block posts a workflow transition for the selected entry (#7). It posts to the new
  `createViewerTransitionRoute`, which refuses a cross-site request, needs a viewer session, and calls the
  core's `PUT /api/contents/{id}/status` with the viewer's token. It redirects back with a result key
  from a fixed set, and the panel reads the entry again to show its new status. `requireReason` adds a
  reason field that the route checks before it calls the core. The reason is saved under `reasonField`, default `Reason`.

- `audiencePaths` in the config maps page paths to role names and gates them even when delivery drops the
  page's `Audience` field (#7). A bad entry throws when the config loads. On the slug route an entry
  gates every page with the same last segment.
- A page can name an audience (#7). Set `pageFields: { audience: "Audience" }` and the field lists role names.
  `createViewerPage` draws the page only for a signed-in viewer holding one of them. Anyone else gets
  the not-found page, not a redirect, and `createPage`, the home route and page metadata treat the page
  as missing. The site menu and sitemap leave such pages out.
- A `dataTable` with `readAs: "viewer"` reads the CMS's authenticated list with the signed-in viewer's
  own token, on the server, so it shows only the rows that account may read. It carries the tenant,
  is never cached, and never falls back to the public read. With no viewer, or on `createPage`, it
  draws its empty text and makes no read. The default, `readAs: "public"`, is unchanged.

## 0.18.1 (2026-11-11)

- A `filterInput` no longer matches the text inside a `dialog` block's panel in a row (#259). The panel
  is not drawn on the row, so a word that is only in it left every row showing. The trigger's text is
  drawn on the row and still matches.

## 0.18.0 (2026-11-11)

- A `dialog` block opens a modal from a button in its own place, once a row when it sits in a
  `repeat` (#254, part 2). It is a native `<dialog>` with `showModal()`, closes on Escape, a close
  button and a backdrop click, keeps Tab inside, and gives focus back to the button. It honours
  `prefers-reduced-motion` and takes its look, a theme variant included, from the theme and style
  recipes. The button is a link to the dialog's id, so with no script, or a script that never ran, the
  content is one click away and hydration shifts no layout. The close button's word is the new
  `dialogClose` label, and a `closeLabel` prop overrides it.

- A `filterInput` block filters the rows of a `source` by typed text (#254, part 1). It matches every
  word with the `search` block's `foldText`, combines with a `filterBar` in the same source (a row
  shows when both let it), keeps a polite live count and a no-match line, and takes `/` to focus and
  Escape to clear. It extends the bar's `data-bp-filter` marks with a row number and one more hide
  rule, so there is no second mechanism. With no script every row shows and the box is not drawn.
  Its words are the new `filterInput`, `filterCount` and `filterEmpty` labels, and a block prop
  overrides each. A source with a `filterBar` and no box renders as before.

## 0.17.0 (2026-11-10)

- The `search` block works on a collection's index page (#251). An index that reads its search params
  now binds `{{query.q}}` in its `indexPage` blocks. `groupBy: "product"` lists the tree's pages under
  the product labels and filters each group by the query, with a "No match here" line (the new
  `searchGroupEmpty` label) for an empty one: in the page as the reader types, or by a GET form with
  no script. `searchIndex: true` draws the tree's in-page index with no route or query. Both are
  off by default and an existing `search` block draws as before. A change from before: a `search: true`
  index whose index page already bound `{{query.q}}` now runs that search. A grouped block there is
  the answer, so the list below is not searched as well. The query is read to 200 characters.

- Two products of a collection can hold the same slug (#99). barakoCMS refuses a new duplicate slug
  in a tenant, so this covers duplicates that already exist. A by-slug read answers with one entry, so
  for a collection that declares products `getItem` reads by slug first and, only when that entry is
  another product's, asks the list for the product's entry (a product filter plus the slug field). A
  list the API refuses reads as not found. Preview of a twin slug stays single-slug. A collection
  without products reads as before, and the common case makes no extra request.

## 0.16.0 (2026-11-10)

- Reads barakoCMS 5.5. `PAGES_CONTRACT` is 1 to 3, so an API on Pages contract 3 (barakoCMS 5.2 and
  later) no longer reads as "Nothing published yet". `DELIVERY_CONTRACT` is 1 to 10, which only stops
  the contract warning for barakoCMS 5.5; delivery content rendered the same before. Pages 3 answers 401 to
  a page lookup carrying an invalid or other-tenant viewer token; the renderer reads that as no page
  for that viewer. Delivery 10 answers 403 when `X-Tenant` names a tenant other than the owner of a
  verified request host; the renderer's tenant for a host always comes from the CMS's own host lookup.

- Style recipes can draw a horizontal snap-scroll row and a clamped text block. The allowlist adds a
  `scroll` group (`scroll-snap-type`, `scroll-snap-align`, `scroll-padding`, `scroll-padding-inline`,
  `overscroll-behavior-x`, `scroll-behavior`), `object-fit`, and `line-clamp`, `-webkit-line-clamp` and
  `-webkit-box-orient`. Each is held to a small set of values: a line count is 1 to 12 or `none`,
  `-webkit-box-orient` is `vertical`, and snap type and align take only their keywords. `clamp()` was
  already allowed in lengths, so `flex: 0 0 clamp(240px, 78%, 300px)` passes unchanged.

- A selected theme variant now recolours the body, the built-in header and the footer (#218). When a
  theme names variants, every colour slot is also written as `--bp-c-<slot>` (`--bp-c-inverse`,
  `--bp-c-page-bg` and so on) in the base rule and in each variant rule, and those layout styles read
  the variable with the written colour as the fallback. A site with no variants renders the same markup
  as before, byte for byte.

- Viewer sessions (#7), page gating. `createViewerPage(config, blocks, { gate: { roles, signIn } })`
  shows the route only to a signed-in viewer holding one of the roles (any signed-in viewer for an
  empty list). A signed-out visitor is sent to `signIn` or gets not found, and a viewer without the
  role gets not found. It gates rendering, not the CMS data. Without `gate` the route renders as before.

- Viewer sessions (#7), Members content. With `CMS_VIEWER_MINT_TOKEN` set to a bearer token holding
  `manage_public_delivery`, a gated `createViewerPage` route mints a barakoCMS 5.1.0 viewer token for
  the signed-in viewer on the server and sends it as `X-Viewer-Token` on type and entry reads, so
  `Members` entries and fields reach the page. The credential and the token never reach a browser,
  those reads skip every cache, and a token for any tenant but the pinned one is dropped. Unset, the
  route reads anonymously as before.

- Viewer sessions (#7), gated widgets, the Pages module path and a sign-in block. A block definition
  takes `gate: { roles, fallback }`: on a `createViewerPage` route it draws for a signed-in viewer of
  the pinned tenant holding a role, and the server calls it makes carry a minted viewer token. Anyone
  else gets the fallback or nothing, never an error, and on a route with no page gate a block with no gate never gets a token (on a page-gated route the whole render carries it). The
  Pages module's `/api/public/pages/resolve` read carries the token too. The new `viewerSignIn` block is
  a plain form posting to the viewer login route, which now also takes a form body and answers it with
  a redirect to a path on the site. No token is in the markup, a prop or the redirect.

## 0.15.1 (2026-10-23)

- The image builds on `node:22.23.4-alpine` instead of the floating `node:22-alpine`. Node 22.23.4
  fixes the ten CVEs in the October 21 Node.js security release, the Brotli RCE (CVE-2026-111497)
  among them, and pinning the version means a rebuild no longer drifts to whatever the floating tag
  pointed at last.

## 0.15.0 (2026-10-20)

- Viewer sessions (#7), the first slice. `viewerSessions: true` turns on `createViewerLoginRoute` and
  `createViewerLogoutRoute`, which keep the barakoCMS token in an http-only, secure, `SameSite=Lax`
  cookie that page script cannot read, and `{{viewer.Username}}`, `{{viewer.Roles}}` and the rest
  resolve on a `createViewerPage` route. Off unless set: the routes answer 404 and no site changes.
  Page-level role gating, gated widgets, a sign-in block and token refresh are not in yet.

- A collection with `products` is served at `route/product/slug` (#99). The tree, the pager, the
  sitemap, the feed, share links, cards and search results link an item that has a product there, and
  the catch-all resolves the path and returns not found when the product in it is not the item's. An
  item's own `href` field still wins in a tree, and a collection without products is unchanged. Links
  to a products collection's items change from `/docs/slug` to `/docs/product/slug`; the old path still
  resolves.
  The product segment is written only for a product the collection declares. `createCollectionDetail`
  and `createCollectionMetadata` read an optional `product` route parameter, for a `[product]/[slug]` file.

- Each release publishes `ghcr.io/baryodev/barako-press-source:<version>` beside the engine image (#166).
  It is the engine's source with dependencies installed and nothing built, for both architectures, and
  a site with a plugin or an overlay builds its derived image `FROM` it with no checkout of this
  repository. `examples/derived-image/Dockerfile` is the recipe, and "Plugin packages" in
  docs/blocks.md describes it. The engine image, its tags and the existing git URL build are
  unchanged.

- A generated Open Graph image, with a font the consumer supplies (#81). Set `PRESS_SHARE_IMAGE_FONT`
  to the path of a font file (ttf, otf or woff) and mount `createShareImage(config)` at
  `app/share-image/route.ts`. A page with no SEO image of its own then advertises
  `/share-image?path=...`, a 1200 by 630 card drawn from the page's title and the site's name. The
  title is read from the page, never from the query. Nothing is embedded or fetched at render time.
  Unset, the route answers 404 and no tag changes, so a site that configures nothing serves what it
  served before. A page's own SEO image still wins.

- Theme variants (#80). A theme names variants, each a name and the colour slots it overrides
  (`variants` in the config, `Variants` in a tenant's site settings, a tenant's entry replacing a
  configured one of the same name, at most twelve). The page is rendered once with every variant in
  the stylesheet, as `:root[data-theme-variant="name"]` rules, and a small head script applies the
  visitor's choice from `localStorage` before the body paints, so a page stays in the shared render
  cache. A control is any element with `data-theme-variant-set="name"` (empty for the base theme),
  or `ThemeVariantSwitch`. A variant moves the variables `themeVariablesCss` writes (`--background`,
  `--foreground`, `--muted`, `--muted-foreground`, `--card`, `--border`, `--primary`,
  `--primary-foreground`); colours the engine writes inline from the theme do not change yet. A
  site with no variants renders exactly as before.

- A `dataTable` block draws one page of a public collection as a table (#26). Columns take a field,
  a heading and a format; the page number is a URL parameter, so paging is previous and next links
  and the browser never calls the API; `rowLink` links each row to a site path with `{slug}` or
  `{id}`. It is one of the page's reads and shows only the fields the content type marks Public.
  Sorting, search, filters, saved-query sources and viewer-gated tables come later. Nothing changes
  for a page that does not use it.

- A site can set a robots disallow list (#169). `Robots` on the site entry, or `robots` in the config, is
  `{ "disallow": ["/api/"] }` and adds a `Disallow` line per path to robots.txt. Entries that are not
  paths starting with `/` are dropped and said once, and the list is capped at 100. A holding site still
  disallows everything, and a site with no setting gets the same file as before.
- The sitemap lists every published page, and the feed links match the served URL (#168, #170). The
  sitemap adds the pages the menu does not list: the targets of `HeaderLinks` and each page of the
  page type (found at `/slug`, so a nested page outside the menu is still left out), less region
  pages, a collection's `indexPage`, `noIndex` pages and reserved routes. On a build with
  `PRESS_TRAILING_SLASH=true` the sitemap and the feed write the trailing slash, so a feed `<link>`
  no longer answers 308. Feed guids change only on such a build, where readers will show each item
  once as new; a build without the setting writes the same guids as before. The home page stays the
  bare origin. The file still stops at 50,000 URLs.

- A source past the page's eight reads, a count past them, a source over a collection the site does
  not have, and blocks nested past `MAX_DEPTH` now say so in the server log, once per message, the
  way `MAX_ALL_ROWS` does (#210). It is a warning, not an error: the page still renders and answers
  200, so a site already past a limit starts logging and nothing else changes. The limits are not
  raised.

- Reads barakoCMS 5.1.0 (#212). `DELIVERY_CONTRACT` is 1 to 9, so an API on delivery contract 9 no
  longer logs that it is newer. What 9 changed for a reader: `Members` entries and fields are served
  only to a request carrying `X-Viewer-Token`, and a junk viewer token answers 401. barakoPress sends
  no viewer token, so it reads exactly what it read from 5.0.

- Written down that the `PressStore` seam is the deliverable for running more than one container (#86).
  The engine ships no store backend and no Next `cacheHandler`; the consumer supplies the store, with
  the example in `docs/caching.md` as the contract. No code changes.

## 0.14.0 (2026-10-20)

- Dates print in the site's time zone (#207). A site sets `TimeZone` (`timeZone` in the config), an
  IANA name such as `Asia/Manila`, and `formatDate` and the `date`, `time` and `datetime` binding
  formats use it. A bare `YYYY-MM-DD` stays on its calendar day in any zone. An unknown name keeps
  the old output, and a site that sets nothing prints as before.

- A `Fonts` role takes `"fallback": "serif"`, so a serif heading face falls back to Georgia and
  serif instead of the sans stack (#207).

- A collection can set `detailBlocks`, blocks drawn on every entry's detail page in place of the
  built-in view with `item` bound to the entry, and `blocksField`, a field on the entry holding its
  own blocks, drawn after the view (#207). `{{item.Tags}}` hands a list prop the array. A route's own
  `view` still wins over `detailBlocks`, and when no detail block resolves the built-in view is drawn.

- Custom blocks render on a collection detail page, and a header link the page tree also lists is
  drawn once (#207).

## 0.13.0 (2026-10-13)

- Reads barakoCMS 5.0 (#201). `DELIVERY_CONTRACT` is 1 to 8, so an API on delivery contract 8 no
  longer logs that it is newer, and 4.x (7) reads as before. What 5.0 changed for a reader is
  additive: `changedSince` and one-query lists, the tenant's own site origin in the CMS feed and
  sitemap, `boundBlocks` on Pages resolve, image `width` and `height` on file metadata, and field
  schemas that only refuse writes. The Pages contract is still 2.

- A tenant barakoCMS refuses to serve is no site (#201). On a CMS in Multi mode, a tenant with no
  record or one that is not `Active` (barakoCMS 5.0 adds `Suspended` and `Archived`) answers every
  delivery read with a 404 whose body is `This deployment serves registered tenants only.`. A
  request-time site used to read that as a tenant with no settings type and render the configured
  identity over lists that then 404ed. Now that answer to the settings read makes every page, the
  feed, the sitemap and `robots.txt` answer 404. Any other 404 renders as before, which keeps a
  tenant with no settings type, and every tenant on a CMS in Single mode, exactly as 0.12.0 drew it.
  A 404 drops the last good answer kept for that read, and a 404 from the host lookup drops the
  tenant the host last resolved to, so an outage cannot bring a paused tenant back.

- `HeaderRecipes` puts style recipes on the built-in header's parts (#167): the link row, a link,
  the current link, a badge, an action and the brand, each by the name of a recipe in
  `StyleRecipes`. A part's recipe replaces that part's own look; a part with none draws as it did, so
  a site that sets nothing gets the same header. A build-time site sets `site.headerRecipes`. The
  `site` type needs a json field named `HeaderRecipes` for a tenant to save it. New exported types:
  `HeaderRecipes`, `HeaderRecipePart`.

- Two blocks for a header region (#167). `siteNavigation` draws the site's `HeaderLinks` with the
  built-in header's current marking and dropdowns, and `siteLogo` draws the logo or the name
  linking home. Each takes style recipes, falling back to the parts named in `HeaderRecipes`. The
  names carry `site` so a tenant preset called `logo` or `navigation` is not hidden by a code block.

- `IconSprite` puts a tenant's symbols on every page (#167), so a tree's `icons` can name the site's
  own glyphs. Each symbol is a `viewBox` and its path data, drawn as elements with paint held to
  `currentColor` or `none`; a symbol with anything else in it is left out. A symbol id starts with
  `ic-`, which keeps it off the engine's `bp-` ids and most heading anchors. A build-time site sets
  `site.iconSprite`. New exported type: `IconSymbol`. The `site` type needs a json field named
  `IconSprite` for a tenant to save it.

- `RevealOnScroll` (`rise` or `fade`) reveals every section band of a page as it scrolls into view
  (#167), in CSS and only where motion is wanted and view timelines exist, so no band is ever left
  hidden waiting for a script. Off when unset. A build-time site sets `site.revealOnScroll`. The
  `site` type needs a string field named `RevealOnScroll` for a tenant to save it.

- `codeSample` copies to the clipboard (#82). The server's markup is unchanged: `selectLabel` as text
  over a snippet one click selects. Once a script has hydrated and the browser has a clipboard API,
  the word becomes a button that copies the snippet, says `copiedLabel` (a new optional prop, also on
  `codeTabs` and `codeTab`) and announces it, and selects the snippet if the copy is refused. It is
  the fourth client component, and CLAUDE.md now says when a block may hold one.

- `/api/blocks` publishes the renderer's limits and theme vocabulary beside the blocks: `limits`
  (`maxBlocks` and `maxDepth`, today 400 and 10) and `theme` (`colorSlots`, `colorAliases` and
  `fontRoles`), so barakoBrew can warn at the real block budget and list the real colour slots
  instead of keeping copies (barakoBrew #166). Both are new members, the schema stays version 2,
  and a reader that does not know them ignores them. `maxBlocks` is spent on the expanded and bound
  tree, so a page's stored block count is only a lower bound against it; warn as a page nears it.

## 0.12.0 (2026-10-09)

- barakoCMS 4.7 (BaryoDev/barakoCMS 4.7.0). This build reads delivery contracts 1 to 7
  (`DELIVERY_CONTRACT`) and Pages contracts 1 to 2 (`PAGES_CONTRACT`). barakoCMS 4.7 answers with
  delivery contract 7 and Pages contract 2, and 0.11.0 reads that Pages body as absent: no menu and
  no page from the Pages module. Deploy this release before the API.

- A reference barakoCMS 4.7 leaves out of `data`, because its target is a draft, not Public,
  deleted or in another tenant, reads as no reference. A single one is undefined in `Item.refs`, a
  list holds only the entries that were served, and a card, an item page, a blog post and a binding
  draw without it. A type whose slug field is not Public has no slug, as with a `slug: null` from
  4.6, so its entries have no page, no sitemap line and no feed item. Both are covered by
  `src/delivered-references.test.tsx`; neither needed a change to the renderer.

- Collections read field roles from barakoCMS 4.7's `GET /api/public/types/{type}/description`
  (#1108, barakoPress #192). It is read once per type beside the read it serves, cached and tagged
  with the type. A field name the site configured always wins, so an existing site that names its
  fields reads exactly the fields it did. The field holding the `title`, `summary`, `date` or
  `image` role fills in a field the collection left unset, and on the blog collections
  `defineConfig` derives it is read ahead of a name left to the blueprint's default
  (`CollectionConfig.defaultedFields`), with that default still read when the role field is empty.
  The item page, cards, the feed and the sitemap all read through this. The
  `routeTemplate` is held against the collection's `route`: links, the sitemap and the feed stay on
  the route this site serves, and a template naming another path is said once in the log, since
  linking there would be a 404 on this site. An API without the route (404) reads by the field map
  as before, and is asked again only after the backstop. New exports: `describeType`,
  `TypeDescription`, `FieldRole`; `toItem` takes the description as an optional fourth argument.

- An item page draws the `structuredData` barakoCMS 4.8 sends with a read by slug (#567) as
  `<script type="application/ld+json">`, at the top of the page since Next's metadata has no field
  for it. `<` is written as `\u003c` and U+2028 and U+2029 are escaped, so a value holding
  `</script>` stays inside the element and parses back unchanged. Only an object of at most 64 KiB is
  drawn. An entry share link draws it too, and reads the entry through the type's roles, so a shared
  draft looks as its published page will. `structuredData: false` in `defineConfig` turns it off; `StructuredData` and
  `structuredDataJson` are exported. An API that sends no block draws nothing, as before.

- Delivery reads honour `X-Barako-Cache-Class` from barakoCMS 4.8 (#973). `no-store` there is
  never served from a cache, as `Cache-Control: no-store` already was; `short`, `long` and `swr`
  keep the configured backstop and tags; a path remembered as `no-store` is cached again from the
  read after the API calls it anything else, instead of an hour later. Marking a path moves an epoch
  in the URL its cached reads ask (`_class`), so the stored first answer, with its `no-store`
  headers, is never served back to re-mark it, after the API changes the class or after the hour
  runs out. An API without the header is
  read as before. The first `no-store` answer is still written once, since Next stores a 200 before
  its class can be read; #85 stays open for that, with the reason in `src/delivery.ts`.

- The lockfile moves `sharp` to 0.35.5 (GHSA-wq5f-xc86-pv6w, through `next`) and `source-map-js` to
  1.2.2 (GHSA-68fv-2mgg-jv7q, through `postcss`), both inside the ranges their parents ask for, so
  no override. sharp stays Apache-2.0 with its LGPL libvips, and 0.35.5 ships the linux x64 and
  arm64 binaries for glibc and musl.

- The CI dependency audit runs `scripts/audit.sh`: a pinned npm 11.19.1, which asks the bulk
  advisory endpoint instead of the quick one npm is retiring. It exits 1 on a high or critical
  advisory and 2 when the registry could not be asked, so an outage no longer reads as a finding,
  and `--self-test` proves both against a seeded `source-map-js` 1.2.1 and a dead registry (#70).

## 0.11.0 (2026-10-04)

- `/_share` opens links to one entry or one page as well as links to the site (barakoCMS #1089).
  The redeem route asks barakoCMS 4.6 `share-links/open` what a key opens, and an older API
  `redeem` as before. A link to an entry or a page sets `__Host-press-link`, the key sealed with
  AES-256-GCM, and sends the visitor to where it opens; the proxy sends that one path to a new route
  that asks barakoCMS again on every request and draws the entry or the page, unpublished content
  included, unindexed and never kept. A request-time site mounts it at
  `app/%5Fpress/[site]/%5Flink/[[...path]]/page.tsx` with `createSharedLinkPage(config, blocks)` and
  `sharedLinkMetadata`; without that file the link lands on a 404. New exports: `openShareLink`,
  `isLinkPath`, `LINK_COOKIE`, `sealLinkCookie`, `openLinkCookie`, `createSharedLinkPage`,
  `sharedLinkMetadata`. The `link` gate joins `public` and `shared` in the rewritten segment.

- The revalidate endpoint binds a delivery to its tenant. barakoCMS 4.6 names the tenant in the
  signed body; after the signature verifies as before, a body naming another tenant than the one
  the host resolved to, or the one a build-time site pins, purges nothing and answers 200 with
  `revalidated: false`. A body with no `tenant` is read as before.

- Every read checks the delivery contract barakoCMS sends in `X-Delivery-Contract-Version`, or
  `X-Api-Contract-Version` from an API older than the split. This build reads contracts 1 to 6
  (`DELIVERY_CONTRACT`). A number outside that is said in the server log once per tenant and
  version, and pages still render. An API that sends neither header is read as before.

- barakoCMS 4.6 delivery shapes. An item's `image` and `photo` read a file field
  (`{ id, url, fileName, contentType, size, alt, caption }`) and an inline image field
  (`{ url: "data:image/...;base64,...", alt }`) as well as a URL held as text, and `imageAlt` falls
  back to the alt the value carries. A file that is not an image is not drawn; in the `url` role it
  is linked, and the link reads as the file's name (`Item.urlLabel`). A field the API left out, a
  private file for one, is absent. `Item.imageWidth` and `Item.imageHeight` are set only when the
  value carries a size, which barakoCMS does not send today. A reference field holding a list
  (`multiple`) is read into `Item.refLists`, in order, with the first in `Item.refs` as before;
  cards and article pages link each one, and `{{item.Speakers}}` binds the list. The site settings
  `Logo`, `FooterLogo` and `Favicon` take either shape too, and `ShareImage` a file field.

- Every `<img>` the engine draws, through `Asset`, takes only an http or https URL, a site path, or
  a `data:image/png`, `jpeg`, `gif` or `webp` base64 URI; anything else draws nothing. A share card
  (`og:image`) and the favicon are held to the same rule, and a share card never carries an inline
  image. The image block's `src` and the `image` and `photo` props of `hero`, `card` and the
  person preset take an inline image (`inlineImage: true` on the field, published in the block
  schema). A markdown image whose destination is `mailto:` is drawn as its alt text.

- An entry the API delivers with `slug: null` has no slug, rather than one read from the configured
  field, since barakoCMS 4.6 answers 404 by slug for such a type. Its card draws the title without
  a link, and it is left out of the sitemap, the feed and the related band. An older API that leaves
  `slug` out is read as before.

- An item or page whose title field is empty takes the API's `seo.title` before `Untitled`. barakoCMS
  4.6 fills that from the field holding the `title` role, so a type whose title field the site's map
  does not name still gets a title.

- Security: the `next` peer range is `>=16.3.8`, up from `>=16`. Next 16.2.0 to 16.3.5 carry
  GHSA-vcvr-r3jv-pc5j, fixed in 16.3.6, and 16.3.8 adds the fixes for GHSA-cjq9-62q9-8jv4,
  GHSA-f87g-xv8r-7p7x, GHSA-4jqv-mc3x-m676, GHSA-mcj8-r9mp-w47p, GHSA-3w37-wq28-93x7,
  GHSA-h694-7cp9-m8p3 and GHSA-39w2-rjm5-chcv. A site on an older Next gets a peer conflict from
  npm when it installs this version, and moves to 16.3.8 or later to clear it. The engine does not
  import `next/og` or `ImageResponse`. The reference app and the image build on 16.3.8.

- The engine's font variables are `--bp-font-sans`, `--bp-font-display` and `--bp-font-mono`. The
  head style no longer declares `--font-sans`, `--font-display` or `--font-mono` on the root, and
  `barakopress/styles.css` no longer defines or reads them. Those are names a Tailwind `@theme` block
  defines, and the head style comes after the site's stylesheet, so the engine's values replaced the
  site's own tokens. The old names are registered with `@property` instead, with the theme's face
  as the initial value, so they still resolve where a site defines nothing and any definition a site
  has wins. That needs a browser with `@property`: Firefox before 128 and Safari before 16.4 get no
  value for the old names. A site that reads the old names renames them to `--bp-font-*` before
  0.12.0, which removes the registrations. A site that defines the old names itself and relied on
  `theme.fonts` or the `Fonts` setting replacing them (a stylesheet copied from the old `styles.css`
  does) now gets its own values, and reads `--bp-font-*` to follow the theme again. A site that set
  the old names to restyle `barakopress/styles.css` sets `--bp-font-*` instead, since the
  stylesheet's rules no longer read the old names. A theme font built from a variable or a function
  (`var(--font-inter), sans-serif`) is carried under `--bp-font-*` only, and the old name for that
  role resolves to the default stack (#115).

## 0.10.1 (2026-09-29)

- Raw HTML in markdown is turned into text on the tokens, before anything renders, for the body,
  `renderProse` and a text block's inline marks. After an inline `<script>`, `<pre>`, `<code>` or
  `<kbd>`, marked flags the text that follows as already escaped without escaping it, so a tag with
  no closing `>` after one of those reached the page as markup.

- `isSafeHref` refuses a destination with whitespace or a control character inside it, since a real
  URL carries those percent-encoded. A browser drops a tab or a line break inside a URL, so
  `/<tab>/host` was `//host` to it, and a space let a valid address carry words after it. It also
  refuses a character reference (`&#47;`, `&sol;`), which decodes to a slash wherever the ampersand
  is left unescaped. A stored url with a literal space, or `&amp;` where `&` was meant, is now
  refused, and the block holding it does not render.

- A `{{query.X}}` value bound into a `markdown` field, or into a text block's value in inline mode,
  is drawn as exactly the characters that were sent, including inside a code span or a code block:
  no link, image, emphasis or raw HTML of its own, and never a link's destination. This holds when
  a preset's prop of any kind carries the value into markdown, as `faqItem` does with its answer. An
  editor's own marks around the placeholder still apply, and a plain text field gets the value
  unchanged.

- `bySlug` and `bySlugPreview` answer null, which renders as not found, for a slug of `.` or `..`,
  typed or percent-encoded, without asking the CMS. A URL parser resolves those segments away and
  the read went to another endpoint.

## 0.10.0 (2026-09-27)

- `SiteAnalytics` draws the Umami tag for a site that renders its own root layout instead of
  `createSiteLayout`'s, which in 0.9.0 had no way to reach it. It applies the same checks and
  `PRESS_SCRIPT_ORIGINS` as the engine's head, which now uses the same markup (#179).

## 0.9.0 (2026-09-27)

- A site can name a Umami tracking script in its settings, `AnalyticsScript` (an https URL) and
  `AnalyticsWebsiteId` (a UUID), or `site.analyticsScript` and `site.analyticsWebsiteId` in its
  config. Every page of the site then carries `<script defer src data-website-id>` in its head. The
  script's origin has to be in `PRESS_SCRIPT_ORIGINS`, read per request and empty by default, so no
  existing site renders anything new until its operator allows an origin. The holding page and the
  no-tenant 404 carry no script (#179).

- A share link redemption no longer sends `CMS_RENDERER_KEY` over plain http to a CMS that is not on
  loopback, such as one reached by container name on a docker network. The share route passed the
  key to the redemption as the caller's, which set it without the https or loopback check every
  delivery read applies (#173).

- `baryovm.release.json` and `baryovm.site.json` sync `scripts/plugins.mjs`, `press.plugins.ts` and
  `proxy.ts`. A release to a fresh VM failed at `node scripts/plugins.mjs`, and a VM with an older
  tree built with its old copies. `test/release-manifests.test.ts` works out what the image build
  reads (the scripts the Dockerfile runs, Next's root files, and what they import) and fails when a
  manifest leaves one out.

## 0.8.0 (2026-09-25)

- The look check takes `maxDiffPixels`, a count of pixels a pair may differ by beside its ratio,
  for a page tall enough that any ratio lets a whole section through. Unset, a pair is judged as it
  was. The summary prints the pixel count beside the percentage.

- The docs search box works in a Next app. Its attribute names came from a `"use client"` module,
  which a server component receives as references rather than strings, so the box rendered without
  them and its client code wired nothing. They now live in `src/blocks/search-attrs.ts`.

- A tree's items link where the collection's `href` field says they are read, when it maps one and
  it is a path on this site: the sidebar, previous and next, the in-page index and the sitemap,
  through the exported `treeItemHref`. An item with no such field, or an absolute address in it, is
  linked at its route and slug as before. The sitemap follows `href` for a tree only, without its
  fragment or query, and lists a URL once. `TreeAside`
  and `TreeSidebar` take a `summary` (`{ line, title }`) that the closed phone control says in place
  of the product, the section and the page, for a page the tree does not hold.

- A collection whose index is off frees its one-segment route for a page at exactly that path
  wherever it was configured, the post collection at `/blog` included. Before, only a collection a
  tenant's settings brought was freed, since the build config reserves its own routes. Only a slug
  held by a collection's route and nothing else is freed: what the engine serves at the root, a slug
  the build config's `reservedSlugs` or a tenant's `ReservedSlugs` names, and the blog's `/authors`
  and `/categories` stay reserved (the new `heldSlugs` lists them). Anything below the route is still
  the collection's.

- A `source` with `mode: "all"` reads every row of a collection, fifty to a request and up to 500,
  as one of the page's reads, for a page that is a whole collection such as a changelog. A `repeat`
  draws every row its source read unless `limit` names fewer, and the blocks its rows draw spend a
  budget of their own (10,000) rather than the page's 400, and so do a grouped source's groups. The
  requests past each source's first come at once, out of 16 a page's `all` sources share. A source
  that could not read everything it matched, a repeat or a grouped source cut short by the budget,
  says so in the server log, and `{{count}}` stays what the collection holds. A sum and a distinct
  count are worked out once per source. `MAX_ALL_ROWS`, `MAX_ALL_REQUESTS` and `MAX_ROW_BLOCKS` are
  exported. A source in `one` or `list` mode reads what it did.
- `{{distinct.<Field>}}` inside a `source` is how many different values a field holds among the
  rows read, each entry of a list counting on its own and an empty field adding nothing: the number
  of repositories a list of issues spans, beside `{{count}}` of the issues. A source that read part
  of what it matched has no distinct counts, so the fallback renders rather than a count of one page.
- The element a primitive draws, for a design rebuilt from primitives and recipes
  (arnelirobles/barakocms-site#46). A block wearing a recipe is its own cell: its list wrapper is
  `display: contents`, so the recipe's element is the flex or grid item its parent lays out, an
  inline one included: in a column list a link wearing `display: inline-block` is stretched to the
  column's width unless its recipe sets `align-self: flex-start` or `width: fit-content`. Such a
  wrapper carries `data-bp-contents`, and a hue flow turns the element inside it. `text`
  takes `tag` (`p`, `span`, `code`, `strong`, `em`, `h1` to `h4`), `decorative` (hidden from a
  screen reader) and `title`. `stack` and `panel` take `href`, which makes the whole container a
  link (an address off the site with `rel="noopener noreferrer"`), dropped when what the container
  holds renders a link or a control of its own, and `section`, `stack` and `panel` take `anchor`,
  drawn as the element's `id`. A `filterBar`
  takes `recipe`, `buttonRecipe` and `pressedRecipe` for its row and its buttons. A site may keep
  400 recipes, up from 100. A block that uses none of this renders as it did.
- The tree screens take a site's styling (#130). Every colour, gap, padding, radius and font size in the sidebar,
  the switcher, the search box, the pager and the edit link is read as
  `var(--t-tree-<name>, <today's value>)`, so a tenant's `Tokens` restyle one part at a time and a
  site that names none draws the same pixels as before. Each part carries a `bp-tree-*` class. A
  tree's `variant` picks the layouts a token cannot: `switcher` `tabs` or `list`, `sidebar` `plain`
  or `boxed`, `rail` for an "on this page" column of the item's headings, `pager` `wide` or `halves`;
  each component takes the same as a `variant` prop. A product takes a `note`. `searchIndex: true`
  draws the tree's titles and headings into the page and filters them as the reader types.
  `treeSearchIndex(tree)` builds that index once per tree read, and `itemHeadings` tokenises a body
  once however many pages list it. New exports: `TreeRail`, `TreeAside`, `treeVariant`,
  `treeSearchIndex`, `itemHeadings`, `markdownHeadings`. New label: `onThisPage`.
  Two more variants: `search: "compact"`, one well with a magnifier, the input named for a screen
  reader and a "/" key hint, its results floating; and `disclosure: "closed"`, the sidebar closed on a
  phone under a control naming the page, with no script. A tree's `icons` may point both glyphs at a
  site's own sprite. Every label paragraph carries `bp-label`, `searchEmpty` may say `{query}`, and
  there is a `closeContents` label. The index keeps every page's title past its 2000 entry limit and
  drops headings instead, saying so once; an entry is a plain link styled from one stylesheet; the
  results are put away when focus or a press goes elsewhere; and a box with no `searchPath` has no
  form, so Enter never reloads the page.

- A `filterBar` block inside a `source` (#129) draws one button per distinct value of a field among
  the source's rows, in the order first seen or as `order` says, after an "all" button. The buttons
  are toggles with `aria-pressed`, not a tablist. The rows stay server-rendered: the binder marks
  each with the bar's id and its values, and a click writes one rule that hides the rows without the
  value, escaped as a CSS string and winning over inline `display`. `separator` splits a text field
  holding several values, and `hideEmptyGroups` hides a group of a grouped source once none of its
  rows is left. A bar offers at most a hundred values, and a row of a nested source belongs to both
  bars. A site needs no hide rule of its own. A source with no bar renders as it did.
- Plugin packages (#25). A plugin is an npm package whose default export is
  `definePlugin({ name, blocks })`, its blocks written with `defineBlock` and checked at compile time
  the same as the built-ins. It reaches a deployment through a derived image: `npm pack` tarballs in a
  directory passed to the Dockerfile as the `plugins` build context, built from the engine's source at
  a pinned release tag (`examples/derived-image/compose.yml`). One image carries every plugin, and a
  tenant renders a plugin's blocks only when its `Plugins` site setting names it; a build-time site
  sets `plugins` in its config. Until then the blocks are not in `/api/blocks`, a page holding one
  renders without it, and a preset drawing one is left out. `/api/blocks` adds `plugins`, each
  installed plugin with whether the tenant enabled it, and `plugin` on each block a plugin added.
  `createBlockRegistry` takes `plugins`, and refuses a plugin block whose name is already taken. A
  plugin block is passed its props, slots and theme and not the config, but its code runs in the
  server with full access, so installing a plugin is trusting it with the deployment. Every plugin's
  code is loaded for every tenant the container serves, so tenants that must not share plugins need
  separate deployments. A plugin's dependencies must be bundled in its tarball, since the install
  runs offline, and a plugin named like a package the engine has is refused. An image built with no plugins renders exactly as before.
- Style recipes, and inline marks in text (#131). `StyleRecipes` in the site settings (or
  `theme.recipes`) holds named looks, each `{ class, style }`: classes put on the element, and CSS
  properties to values, where `{name}` in a value is a token and `{colors.accent}`, `{space.lg}` and
  the like are the theme's own. Every primitive takes `recipe`, and a recipe it names replaces its
  own inline look on its outer element, keeping only what the block needs to work. Properties are
  held to a list (box, spacing, typography, colour, border, radius, shadow, grid, flex and the
  engine's own custom properties), and a value to letters, digits, a few symbols, quoted family
  names and a short list of functions, so `url()`, `expression()`, `;`, braces and `!important` are
  refused. A bad property or value is dropped and the rest kept. `text` takes `format: "inline"`,
  which reads code, emphasis, strong, links and `==an accent==` through the safe renderer
  (`renderInlineMarkdown`), up to 2000 characters, past which the value is plain text. A block that
  names no recipe, and a text block left `plain`, render as they did.
- A markdown link or a `url` field starting `//` or `/\` is refused. A browser reads both as another
  site, and they were let through as paths.
- The tenant-aware `/api/blocks` handler takes its request as required, not optional. Next's route
  type check refuses a handler whose request may be absent, so a consumer built with webpack failed
  its type check on `app/api/blocks/route.ts`.
- Counts, sums and groups over a source (#128). `{{count.<collection>}}` is how many published
  entries a collection has, read as the delivery API's `totalItems` for a page of one row and cached
  like any read. Inside a `source`, `{{count}}` is how many rows its filter matched, and
  `{{sum.<Field>}}` adds a numeric field over the rows it read. A `source` with `groupBy` renders its
  content once per distinct value of that field, in the order first seen or as `groupOrder` says,
  with `{{group.key}}` and `{{group.count}}` in scope and `repeat` walking that group's rows. Each
  collection counted is one of the page's eight reads. A count that cannot be read renders its
  fallback and is reported. A filtered count is a `source` with `pageSize: 1` rather than a filter
  written into the placeholder, which stays paths, formats and fallbacks. `count`, `sum` and `group`
  are now scopes, so a page that had one of those words typed as a placeholder renders its fallback
  where it used to show the braces. A page that uses none of it renders as it did.
- `/api/blocks` answers with the requesting tenant's presets and tones (#134). Mount it as
  `createBlockSchemaRoute(config, blocks)` and a request-time site resolves the tenant as a page
  does, from the host through the CMS, `CMS_TENANT`, the named tenant header or
  `CMS_DEFAULT_TENANT`, and publishes that tenant's schema. Before, it was built once from the
  startup registry, so barakoBrew never offered a tenant its own presets or tones. A host with no
  tenant answers 404, a failed lookup 503. The settings read is cached under the tenant's tag, so a
  settings change shows after the next revalidate. A build-time site gets the same answer as before,
  and `createBlockSchemaRoute(blocks)` still works unchanged. CORS is unchanged; a site that names a
  tenant header adds it to `Vary`.
- The built-in header takes four more settings (#127). A header link's `activeOn` names the paths it
  is current on (`/` the home page alone, any other path and everything below it, a trailing slash
  and the `/_press/<site>` rewrite prefix ignored), marked with `aria-current="page"` and the class
  `bp-current`. A link's `children` draw a dropdown on desktop, opening on hover and on focus and
  closing on Escape and when focus leaves, and an indented group in the phone menu. `MenuLinks` are
  the phone menu's rows, falling back to `HeaderLinks`. `HeaderActions` are call to action links
  with a `primary`, `secondary` or `plain` variant. Below 48rem the header links and the actions
  give way to a menu button over a `details` element, so no link needs JavaScript. The controls take
  new `Labels`: `openMenu`, `closeMenu`, `menu` and `submenu`. A site that sets none of them renders
  the header it had, byte for byte. The package's second client component draws the parts that
  follow the path.
- A collection's index copy, an index page and a default byline are settings (#126).
  `Collections.<key>.index` may be `{ eyebrow, heading, lede, empty, unavailable }`, drawn by the
  collection index and the blog index in place of the label, the tagline and the `labels` notices.
  `indexPage` names a page whose blocks render above the list on the index route. `defaultAuthor` is
  the byline on a card and an `article` page when the entry names no author. A site that sets none
  of them renders as it did.
- A page that only holds data or chrome, a header or footer region page or a collection's
  `indexPage`, answers 404 at its own path and is left out of the menu and the sitemap. Region pages
  used to answer at their own path; they were already left out of the menu and the sitemap. The
  holding page is not affected.
- `pageBlocks` lives in its own module so the collection index can render an index page. It is still
  exported from the package, unchanged.
- An entry's own field is no longer hidden by a role its collection does not map (#121). Inside a
  `repeat` or a `source`, `{{item.Body}}`, `{{item.Date}}` and the other role names read the entry's
  own field of that name unless the collection's `fields` names the role, and a mapped role still
  wins. barakocms.com's changelog lost every date to this.
- A site can name its own palette (#125). `Tokens` in the site settings (or `theme.tokens`) holds
  named colours, lengths and font stacks, emitted on the root as `--t-<name>`. `Tones` (or
  `theme.tones`) holds named `{ ink, bg, edge }` tones, each colour a token name, a `Colors` slot or
  a colour written out. Every block tone field, and `HeaderTone` and `FooterTone`, take the site's
  tone names beside the built-in six. Values are checked as `Colors` and `Text` are, and one that
  fails is dropped with the rest kept. A site that sets neither renders as it did. The README said
  `HeaderTone` and `FooterTone` take four names; they take six, and now the site's own.
- Block fields can be a `list` (entries of `text`, `url`, `number` or `group`, with `min` and
  `max`) or a `group` (its own `fields`), so a block declares "a list of stages, each a label, a
  name and a body" instead of numbered fields or comma separated text, and an editor adds a fifth
  stage without a code change (#124). A whole-value binding such as `{{item.Tags}}` fills a list
  with the array itself, checked entry by entry and never rescanned; strings typed inside a list or
  a group bind like any string prop. Presets can declare both kinds. `rotatingText` takes a `words`
  list and still reads the comma separated `items` pages already store. The block schema stays
  version 2 and publishes `item` and `fields` as added keys: barakoBrew 1.4.0 edits a kind it does
  not know as JSON for that field alone, so its form editor keeps working for every other field.
- A look check pair can set its own capture `timeout`, or the defaults can. A page as tall as
  barakocms.com's changelog (over 100,000px at 390px) took longer than the fixed 30 seconds to
  screenshot and was reported as not captured, so it was never compared at all.
- `postFromItem` is exported, so a site's own post view (the `view` option of
  `createCollectionDetail`) maps an item to a post the way the engine does, draft preview included.
  Without it a theme had to read the post again with `getPost`, which returns the published
  version and so broke preview.
- A site link can carry a `badge` (up to 12 characters, drawn beside the label in the built-in
  header) and `external: true`, read from `HeaderLinks`, `TopBar` and `FooterColumns`. A value of
  the wrong kind is dropped and the link kept. barakocms.com's nav marks barakoBrew with "V1", and
  had no way to say so in its settings.
- A deployment's overlay can live outside this repository. The image build takes it as the `overlay`
  build context (`--build-context overlay=<dir>`, or `additional_contexts` in compose), and an
  overlay that ships its own `app/%5Fpress/` replaces the tenant tree instead of losing it, so a
  request-time site can bring its own layout and routes. `PRESS_TRAILING_SLASH=true` sets Next's
  `trailingSlash` at build time. Before this, a site theme had to be copied into `deploy/`, and a
  site whose URLs end in a slash had to ship its own `next.config.ts`.
- `progressBar` can draw from a count and what is remaining (`remaining`), filled to count over the
  two added, for a source like a GitHub milestone that answers closed and open issues and no total.
  `total` wins when both are set, so a page that passes it draws what it drew before (#114).
- A site theme can draw the page itself. `createPage`, `createHome` and `createViewerPage` take
  `{ bare: true }` and render only the blocks, with no `main`, page padding, title or breadcrumbs,
  and the gap between blocks reads `--bp-gap` before the theme's `space.lg`. Both were inline
  styles, so a deployment porting an existing design had no way to take them off: every page kept a
  40px strip either side and 24px between sections that the design does not have.
- A link and a heading could still lay a page out wider than the phone it was read on. #101 gave
  `code` somewhere to break and gave `a` nothing, so a changelog entry citing a wiki page by its URL
  laid a 390px viewport out 603px wide; and the `text` primitive set no wrapping rule at all, so a
  package id in a heading laid the same site out 403px wide. Both measured on barakocms.com's
  rebuild. `anywhere` rather than `break-word`, because only `anywhere` counts in the intrinsic
  minimum a flex or grid parent measures, which is what sizes the cell.
- The image workflow can publish a tag that already exists. v0.7.0 was tagged before the workflow
  was written, so nothing ever pushed an image for it, and dispatching against the tag does not work
  because a dispatch runs the workflow file as it exists at that ref. Dispatching from master with
  `tag: v0.7.0` checks that tag out and builds it. A backfill does not move `latest`.
- The site can be deployed on a host that already runs barakoCMS and already terminates TLS.
  `compose.site.yml` brings up the site container alone on a loopback port, joined to the edge
  network the existing stack created, and `baryovm.site.json` is the BaryoVM manifest that syncs the
  source, builds it there and composes it up. The bundled `compose.yml` brings its own Caddy, which
  on such a host fights the proxy for 80 and 443 and takes the other sites down with it.
- A deployment whose identity is written at build time keeps its config and its root routes under
  `deploy/<name>/`, and the build lays them over the reference app when given
  `--build-arg PRESS_DEPLOY=<name>`. The reference app resolves identity per request: every page
  lives under `app/%5Fpress/[site]`, which only the proxy's rewrite reaches, and the rewrite only
  fires when the config sets `sites`. A site with no tenant to resolve to therefore answered 404 on
  every page while its feed and sitemap still worked. `deploy/press.baryo.dev/` is the first one.
- A collection that could not be read logged nothing. The visitor got "This page could not be
  loaded" and the operator got an empty log, so a prerender that failed because the CMS was
  unreachable looked like a CMS with no posts in it. The reason is logged now.
- `baryovm.release.json` synced everything the image needs except `press.config.ts`, so a full stack
  release built the site from whatever config happened to be on the VM. It is in the sync list now.
- The README documented one `baryovm stack add`, the full stack's. A reader deploying the site alone
  who followed it got Caddy started on a host that already has a proxy, because `--file` decides
  which compose file BaryoVM brings up and the snippet had none. The site-only registration is
  written out now.
- A `Text` role can be a `clamp()` of three lengths, not only one fixed length, so a tenant's type
  scale can be fluid the way the engine's own default page title and prose `h2` already are.
  Anything else is still refused (#100).
- A page composed of blocks can stop `PageView` drawing its `title` a second time above a block
  that already opens with its own heading. The page's own data decides now, through a `HideTitle`
  field the blueprint maps by default, rather than only a `showTitle` prop the route file sets
  (#102).
- A long unbroken token in running text, or a `pre` nested in a `stack` cell, laid a page out wider
  than a 390px phone: inline `code` had no wrapping rule, and `pre` and `table` lost their own
  `overflow-x` scroller to a flex ancestor that defaults to `min-width: auto`. Both are fixed in the
  prose stylesheet, and a browser check at 390px now guards every page the look fixtures hold, the
  same shape the tab strip check already uses (#101).

- A collection declaring `index: false` no longer reserves its route from a page, only from an item
  below it, which item pages are served at either way. barakocms.com's `/modules` and `/changelog`
  pages needed exactly this: a collection with no index of its own, drawn by a hand-composed page at
  its route (#103).
- `cardGrid` can link a card through a named field on the entry, `href`, falling back to the item's
  own route when the collection has one. A collection filled by a sync usually carries the source's
  own URL and has no route on this site, which is the shape `cardGrid` could not draw before (#104).
- `progressList` and `progressBar` can draw from a count and a total (`progressCount`,
  `progressTotal`) as well as from a figure already worked out, for a source like a GitHub milestone
  that answers two counts and no percentage. `progress` wins when both are set (#105).
- Delivery reads now carry `CMS_RENDERER_KEY` alongside `X-Tenant`, from the same place both are
  built. barakoCMS's global rate limiter reads the key on every request, not only on share link
  redemption, and partitions a request that carries it into the renderer's own bucket instead of the
  one bucket a container's IP would otherwise share with every visitor of every site it renders
  (#106).

## 0.7.0 (2026-09-21)

- Four things the block library v4 look check said it could not draw yet, measured against the
  baryo.dev fixture (#83, #91). A `cardGrid` card can carry a colour of its own: `{{item.Color}}`,
  the same tone `OptionStyle` (#52) already resolves for an option, now reaches a badge behind the
  card's icon instead of only a word in the theme's accent, and `cardGrid` can also draw `card`s
  typed in place, with no `collection`, for a page author's own package list or feed. `section` and
  every block that takes a `tone` gained `wash`, a radial gradient from the theme's own page and
  accent tint colours, declared rather than hand-written. `codeTabs` draws a real strip of tabs
  now, `tabGroup` and `tabPanel`, a radio and its label standing in for the tab and a `:checked`
  selector standing in for the script, since a first version built on `<details>` broke past two
  tabs (see the pull request for what and why) and this one is measured at four. `disclosure` stays
  what `tabs` and `faq` use. Measured against the fixture: 48.863% different at 1280px and 59.434%
  at 390px before, 30.595% and 35.741% after. The mascot, the bio panel, the sticky translucent
  header and the richer "Four products" cards are not blocks yet; the gap that is left is written
  down in the pull request rather than closed by guessing at a shape nobody asked for.
- A page over its block budget says so, once, instead of rendering short with nothing said (#90).
  Raising the limit from a hundred to four hundred (#83) bought room; it did not make going over it
  visible, which is how baryo.dev's eighth band went missing with a 200 and no error. `resolveBlocks`
  still renders everything that fits, so a static export still builds, and warns once through the
  same `sayOnce` shape the sitemap and the font allow list already use.
- The blocks barakocms.com adds. `comparisonTable` draws a real table from rows typed as lines with
  `|` between the cells, headings on both the columns and the rows, so a cell is announced with the
  option it belongs to. `progressBar` is `role="progressbar"` with the three values that role needs,
  which is what a roadmap needs to be read and not only seen, and it reads its figure through a new
  `progress` field role so the tenant says which of its own fields holds the number. `stickyBar` is
  the announcement band, and `announcement` is the preset over it. `codeTabs` draws the snippet a
  quickstart is for and puts the other ways of running it in `codeTab`s sharing a group (a tab strip
  as of #91; disclosures until then). `progressList` and `changelogList` read a collection, and a
  changelog is grouped by kind with `filterField` and `filterValue`, one band per kind, because a
  block that grouped by itself would
  have to know which field holds the kind and that is the tenant's field name. `faq` and `faqItem`
  are questions that all open at once, which is the whole difference from `tabs`. A card grid's new
  `option` prop marks each card with the glyph and the word the site declared for that entry's
  option, which with a category filter is the module grid; it is off unless a grid asks for it, so
  every existing card grid draws what it drew. (#24)
- A site's approved design is a fixture now, and the look check compares against that rather than
  against whatever the live site deployed this morning. `npm run look:capture` reads a page with the
  same determinism the check uses and writes one self-contained file: stylesheets inlined, fonts and
  images as data URIs, every script and fetch hint taken out. `npm run look:site` serves the same
  page assembled from blocks, through the real renderer against a stand-in CMS holding the site's
  settings, and runs the pair list over the two. baryo.dev is the first site through it. Its capture
  matches the live site at 0.000% at both widths, and running the rebuild against it found a four
  column band that scrolled a phone sideways and a page that lost its last band without a word. Both
  are fixed below. What is left is a rebuild that differs by 48.9% at 1280px and 59.4% at 390px,
  which is the real state of it: the block library has no answer yet for the mascot, the package
  family grid, the feed or the terminal's tab strip. (#83)
- A flow wraps on a phone instead of scrolling it sideways. Its track list was fixed at the column
  count with the column floor under each track, and four floors and three gaps do not fit in 390px,
  so a four column stat band made a page 1144px wide. The tracks are a share of the row now, with
  the floor still under them, and as many fit as the row can hold: the column count on a desktop,
  fewer on a phone. (#83)
- A sticky bar sticks. `BlockList` wraps every block in a div that is exactly as tall as what it
  holds, and a `position: sticky` element can only move inside its own containing block, so the band
  scrolled away with the page: its top went from 0 to -400 after a 400px scroll, measured. A block
  definition may now ask for that wrapper to be `display: contents`, and `stickyBar` is the one that
  does. Nothing else in the library asks, so nothing else moves. (#24)
- A flow asked for no gap keeps its columns. `space.none` is "0", which is a number and not a
  length, so `100% - 2 * 0` was a type error that took the whole track list with it and left every
  cell in one column with nothing said. (#83)
- A page may hold four hundred blocks rather than a hundred. A band from the library is a preset
  that expands into eight or ten, and the binder spends the budget on everything it walks through as
  well as everything that comes out, so a page of eight bands ran out on the seventh and rendered as
  though that were the page. The reads a page may make and the length of a binding are bounded
  separately, so this buys more substitution over short strings and nothing else. Going over is still
  silent. (#83)
- Docs are a configured collection with a tree, not a Next app of their own. A collection's `tree`
  names four fields on the tenant's own type: the section a page sits under, where it comes in the
  order, the page it hangs under, and the product it documents. The section order and the products
  the switcher offers are settings beside them, so what used to be a hand-kept manifest in a site
  repository is content an editor changes in barakoBrew. An item page in such a collection draws the
  sidebar with the page being read marked, the product switcher, a search box, previous and next from
  the tree's reading order, and a link to wherever the page is written, built from `tree.editBase` and
  the item's own source path. The same three are blocks as well, `docsSidebar`, `docsSwitcher` and
  `search`, over one implementation, because a landing page needs them with no item and an item page
  needs them with no blocks. Search goes through barakoCMS's own `/api/public/{type}/search`, which
  matches only over the fields a type publishes, so a draft or a field held back from public delivery
  can never surface as a hit; `createCollectionIndex(config, key, { search: true })` answers `?q=` the
  same way. The box is drawn where `tree.searchPath` names a route that reads the query and nowhere
  else, since only the site knows which of its routes does and one pointing elsewhere is a control
  that looks like it works. The box is a form and the results are links, so a reader with no script
  gets a working search, and the keyboard handling on top of it is the package's first client component. Old paths
  move through the redirects feature the catch-all already asks. (#23)
- The generic item view renders an article, and the blog's post exports are wrappers over it. A
  reading column, a byline, a read time and a band of neighbours are what long-form content wants
  rather than what a blog wants, so a collection asks for them with `layout: "article"` and a law
  firm's briefings get the page the blog has always had. `PostView` produces every byte of that markup
  through the shared layout, and `test/blog-wrappers.golden.json` still passes byte for byte, which is
  the whole claim. `Post`, `PostView`, `createArchive`, `listPostsBy` and `listRelated` are
  `@deprecated` naming what to use instead and are removed no earlier than 1.0.0, since they shipped
  one release ago. What changed underneath is that `toPost`, `listPosts`, `getPost`, `getPostPreview`,
  `listPostsBy`, `getTerm` and `listTerms` read the post collection's own field map, so a tenant that
  replaced `post` in its settings gets its own names where it used to get the image's. What stays
  blog-shaped on purpose is the three composition slots on `PostView`, which exist for a consumer
  assembling its own post page. (#75)
- A block that reads the site is rebound to the config a request resolved as itself. Every one of them
  used to be replaced with a freshly built `collection` block, whatever it was, so a page holding a
  docs sidebar would have rendered a list of documents where the sidebar belonged. (#23)

- A collection with more entries than the API hands back in one page is in the sitemap whole. The
  route asked for `pageSizes.sitemap` entries, a thousand by default, and barakoCMS answers a public
  list with at most a hundred and no error, so everything past the hundredth was missing from a file
  that was valid XML served with a 200 and nothing anywhere said so. The collection is read a page at
  a time now, at the size the API answered with rather than one this side guessed, and
  `pageSizes.sitemap` reads as what it says: the most entries one collection puts in the file. The
  file itself stops at 50,000 URLs, which is the sitemap standard's limit for one file, because past
  that the standard's own answer is several files behind an index and building those belongs to the
  consumer's route file with Next's `generateSitemaps`. Both the clamp and the stop are said once in
  the log rather than absorbed, since a count a tenant set and a count the API permits disagreeing is
  a thing somebody fixes once. `listAllCollection` is the paging read, for a consumer that wants the
  same guarantee somewhere else. (#72)
- Related items, a read time and a photo are settings a collection carries, not things only posts
  get. `related: "semantic"` puts an agency's nearest case studies under a case study the way the
  post page has always had its band, `related: false` lists nothing, and unset still lists whatever
  references the collection, which is what every collection did before. `readingTime: true` shows a
  read time worked out from the body, so there is no field for an editor to keep in step with the
  prose. A `photo` field role draws a portrait on the item page, and `getTerm` reads name, body,
  website and photo through the collection's field map instead of the four names it had compiled in,
  so a school whose teachers keep their portrait in `Portrait` gets it. All three are a tenant's to
  set on `Collections`. A collection that sets none of them renders exactly as it did. (#45)
- An option of a choice field carries a style, not just a colour. `OptionStyles`, keyed by
  `type.field` and then by option, gives each one a tone, an icon and the word a visitor reads in
  place of the option's own value, so a clinic can put an icon on each department and a school a
  short badge on each grade level without another setting shaped exactly like the last one. The
  cards, the item pages and the collection block draw all three; the option's stored value stays on
  the element as `data-option`. `OptionColors` still works and means an option whose style is a tone
  and nothing else, so a tenant that saved colours keeps exactly the border it had. (#52)
- A tenant picks its home page. `HomePath` names a page, the way `HoldingPath` does, and
  `HomeCollection` names a collection whose index stands at the root; `createHome` serves whichever
  it is and the post index when it is neither, so a site that says nothing renders what it always
  did. Nothing served at the named path falls back to the index rather than 404ing the front page.
  The blog's `post`, `author` and `category` are ordinary `Collections` entries now, so a school
  whose news lives in `article` with a `Headline` replaces `post` in its settings and gets its list
  and its item pages from that entry; the post page reads the collection's own field map when a
  tenant has done that. The RSS link in the built-in header and the feed alternate in the metadata
  appear only when some collection has `feed` on, so a clinic with no posts stops advertising an
  empty feed. **A request-time site's root route becomes `createHome(config, blocks)` with
  `createHomeMetadata(config)`; `createBlogIndex` still mounts the post index for a site that wants
  exactly that.** (#44)
- The words a visitor reads are the tenant's. `Labels` on the site settings holds them, key by key:
  "min read", "by", "Related", "Featured", "Back", "Untitled", the RSS link, the preview banner, the
  two notices an index shows and the line the holding page shows after a share link that did not
  open. A school setting `Locale` to `fil-PH` got Filipino dates beside English copy, and a tenant
  that wanted "Read more" instead of "Back" had to fork the screen. A key left out keeps the English,
  so a tenant that sets nothing reads as it did, and a build-time site passes `labels` to
  `defineConfig`. A test reads the screens and fails on English written back into one. (#47)
- The theme's colour slots say what a colour is for. `inverse`, `inverseChrome`, `inverseInk`,
  `inverseAccent`, `code` and `accentBorderStrong` replace `darkPanel`, `darkPanelChrome`,
  `darkPanelInk`, `darkPanelAccent`, `codeGreen` and `accentTintBorderStrong`, which were
  barakocms.com's design read back as a palette: a bakery with a cream footer had to put cream in a
  slot called `darkPanel`, and a school with no code sample still set `codeGreen`. Both names work
  and stay equal, whichever one a tenant saved or a consumer's component reads, so nothing has to be
  re-saved; the old six are deprecated and go in 2.0.0. The blocks take their sizes from the theme
  too: a block heading is `Text.title` and a block's padding and gaps are names on the spacing scale,
  where they were 26px and 32px written into the block, so a tenant with a larger type scale gets
  larger block headings. A page title is `Text.pageTitle`. A tenant that sets nothing renders exactly
  as it did. (#49)
- The related band reads the post collection, not the blueprint's type. A tenant that replaced
  `post` in its settings still had its similarity search sent to `types.post`, so the band rendered,
  and rendered another collection's neighbours. Both reads go through the collection now, the search
  and the second read that fills in the date and the blurb, so the cards are the tenant's own entries
  under the names the tenant gave them. A site that did not replace `post` sends exactly the requests
  it sent before. (#78)
- An editor can see why a binding did not resolve. The three reasons were already worked out where
  a page binds, and they went to the server log, so the person who could read them was never the
  person who typed the binding: the page rendered with the placeholder left as typed, or the block
  quietly dropped, and nothing said why. `createBindingReportRoute(config, blocks)` answers for one
  page and one tenant, and each problem names the binding as typed, the reason, and the block and
  the field it came from, so barakoBrew marks the field rather than printing a list. It reports the
  page as rendered rather than as stored, which is what catches an `{{item.X}}` outside a repeat as
  well as a typo, and it takes the page route's own `query` option so a `{{query.X}}` is reported as
  unbound wherever the visitor's page leaves it unbound. A report names field paths, so it is never anonymous: the caller presents the
  tenant's own key, derived from `PRESS_SECRET` under its own purpose label and printed by
  `barakopress bindings-key <tenant>`, and the answer is never cached. (#63)
- Motion in the block library, and none of it in JavaScript. `reveal` lifts its content in as it
  scrolls into view, `rotatingText` turns a comma separated list of words one at a time,
  `typingTerminal` types its lines in sequence and holds and loops, `codeSample` shows a snippet with
  its language and one click to select the whole of it, `text` takes `motion: "countUp"` to count a
  plain figure up, and `flow` takes `hueRotate` to turn each cell's hue through the theme's own
  colours in a cycle of three, which is what a card grid of featured work wanted. `section` takes a
  `gradient` tone, the inverse band with the theme's three dark roles spread across it. Every one of
  them is drawn in its finished state first and the animation only takes it away and puts it back, so
  a page with JavaScript off renders the terminal typed out and the figure at its number, and every
  animation sits inside `prefers-reduced-motion: no-preference`, so a visitor who asked for less
  motion gets the same finished page. "When it comes into view" is `animation-timeline: view()`, and
  a browser without that shows the finished state too. What a block animates is presentation and
  never the only copy of what it says: the rotating stack and the covered figure are `aria-hidden`
  and each carries one plain copy off screen, so a reader is read one word and one number rather than
  every word at once or nothing at all. Two tests hold both rules, one stripping the motion guards
  out of every stylesheet these emit and one stripping every `aria-hidden` subtree out of the
  markup. (#22)
- A publish drops what changed, not the whole tenant. Every read carried one tag per tenant, so
  correcting one typo on a school with a thousand news posts re-rendered all thousand. A read carries
  a narrower tag beside the tenant's now: the entry's when it read one entry, the type's when it read
  a list, a search, the site settings or the page tree. barakoCMS names the content type and sends
  the entry's public data with every delivery, and the site's own config says which field of that
  type holds a slug, so a delivery drops that type's tag and that entry's tag and leaves every other
  entry of the type cached. A delivery that names no type, or one the site renders nothing of, drops
  the tenant's tag exactly as every delivery did before. A response barakoCMS marks
  `Cache-Control: no-store` is not cached either: the class is remembered against the path and every
  later read of it asks uncached, which is what lets a type that has to be fresh to the minute live
  beside pages cached for hours. A positive `max-age` is deliberately not read as a lifetime, since
  the API answers every public read with a flat sixty seconds today and taking that as a per-read
  class would cut every site's window to it. (#56)
- The state two containers have to agree on can be shared. The kept answers, the marker beside them,
  the host to tenant map and the webhook replay guard were each a map in one process, so an agency
  running two replicas served a corrected notice from one and the old one from the other for up to
  five minutes, and a replayed delivery was honoured once per container instead of once. They go
  through a `store` on the config now: three methods over whatever the deployment already runs, and
  in process and bounded when it sets none, which is what a single container always did. A purge one
  container receives reaches the rest because an honoured delivery writes a generation against each
  tag it dropped, and a read carries the newest generation of its tags in the URL it asks the CMS
  for, so a container that was never told is asking for something it has never cached. Next's own
  data cache stays per container; what crosses is the knowledge that it is out of date. (#57)
- The share page says the tenant's words. `createSharePage(config)` takes the config and resolves the
  site per request, so its title, its line for a visitor with no JavaScript and the line it shows
  while the link opens come from `Labels` like every other visitor-facing string, and the page is
  tagged with the tenant's own language. A Tagalog site that set every label it was offered was still
  showing three English lines to the visitor who follows a share link, which is the visitor most
  likely to be a client being shown their own site. A host that belongs to no tenant is a 404; a CMS
  that cannot be reached still opens the link, in the words the config file carries. The label scan
  test reads the share route the way it reads the screens. A consumer mounting this route passes
  its config now, so `app/_share/route.ts` changes from `createSharePage()` to
  `createSharePage(config)`, and the route resolves a tenant per request rather than being
  static. (#77)

## 0.4.0 (2026-09-20)

- Two build-time keys are a tenant's to set. `PageSizes` gives a site its own index, feed, sitemap
  and archive counts, so a bakery listing 50 products and an agency listing 9 case studies run the
  same image instead of one of them needing a build; a key the entry leaves out keeps the configured
  count, and a collection's own `pageSize` still wins. `ReservedSlugs` adds to the reserved first
  segments, which is how a tenant keeps a path its proxy answers out of the menu and the sitemap. It
  only ever adds: the configured list is the app's own routes, and a page freed onto one of those
  would sit behind a route file and render nowhere. The pages mount stays operator-only, because
  Next resolves the catch-all by where its file sits and no setting can move a file. A tenant that
  sets neither renders exactly as it did. (#53)
- A request-time site no longer renders every page for every visitor. Resolving the tenant meant
  reading the request host, reading a header makes a route dynamic, and Next never keeps a dynamic
  route, so one container serving many domains re-rendered every page on every view with every read
  under it already cached. A `proxy.ts` resolves the tenant and the share session once and rewrites
  to `/_press/<tenant>~<gate>~<host>/<path>`; the pages read all three out of that segment and read
  nothing from the request. The tenant is in the path and the path is the whole of Next's key, so two
  tenants cannot share an entry and a request carrying a share session cannot be answered from one
  made without it. A path that arrives under `/_press` from outside is a 404. `revalidateTag` drops a
  tenant's renders with its reads, so the webhook that purged one now purges both. Measured on the
  reference app against the stand-in CMS: 19ms a view before, 9ms after, with no CMS read either way.
  **A request-time site moves its page routes under `app/%5Fpress/[site]/` and adds `proxy.ts`; see
  the README.** A build-time site changes nothing. Routes that read `?preview=` or bind `{{query.X}}`
  stay dynamic on purpose, and which routes are kept is the consumer's call in the consumer's route
  file, the same as `revalidate`. (#55)
- `createPage` takes `{ query: true }` for a page that binds `{{query.X}}`. On a route Next keeps,
  the query is not handed to the blocks at all, so the binding is reported as an unbound scope and
  renders as nothing rather than failing the route. (#55)
- `registryFor` binds the blocks that read the site to the config the request resolved, and takes
  `{ holding: true }` for a holding page. The `collection` block used to resolve the request itself,
  once per block per view, which kept every page holding one out of the render cache. A site that
  registered its own `collection` keeps its own. A consumer rendering `PageView` with a registry that
  never went through `registryFor` now gets a loud error on a request-time site instead of a read
  that resolved itself. (#55)
- Fonts from somewhere other than Google Fonts. A `Fonts` entry may name the stylesheet that loads a
  face, `{ "family": "Zilla Slab", "url": "https://type.school.example/zilla.css" }`, which is how a
  school with a licensed face on its own host or a tenant that must not send visitor addresses to a
  third party gets its type. The URL is a tenant's setting on its way into a `<link>` in every
  visitor's page, so the deployment decides which origins may appear there: `PRESS_FONT_ORIGINS`,
  read per request, `https://fonts.googleapis.com` alone when unset. Anything else is refused, the
  role falls back to its family name, and the log says so once. An operator who leaves Google Fonts
  out of the list stops every link to it, the built-in one and its preconnects included, and no
  setting can put one back. A family name on its own renders the Google Fonts link it always did.
  (#54)
- An asset can be used exactly as supplied. `AssetsAsSupplied` lists the marks a site must not
  restyle, `LogoAsSupplied` says it of the logo and the footer logo, and each carries a minimum clear
  space from the spacing scale. A marked asset is drawn from the file with that space held around it,
  and no tint, border, corner, shadow, filter or crop reaches it: a block that asked for a frame draws
  the mark alone. It holds in the header, the footer, the holding page, a region, a page block, a
  preset, a post cover, a collection item and an image inside markdown, because every image the engine
  draws now goes through one component and a test walks all of them. An `image` block can mark its own
  file with `asSupplied` and `clearSpace`. A site that marks nothing renders exactly as it did. (#29)
- One reader for every environment value, `readEnv` in `src/env.ts`, called where the value is used.
  `CMS_URL` and `CMS_TENANT` were read inside `defineConfig`, which runs when a site's
  `press.config.ts` is first imported, while `CMS_DEFAULT_TENANT`, `CMS_RENDERER_KEY`,
  `PRESS_CONSOLE_ORIGINS` and the secrets were read per request. When a variable was read depended on
  which variable it was. Nothing outside `src/env.ts` names `process.env` now, and a test fails if
  that changes. Variable names, defaults and precedence are unchanged. (#51)
- Redeeming a share link is bounded by `cmsTimeoutMs`, like every other call to the CMS, instead of a
  fixed five seconds. An operator who lowers the timeout for a site on a slow network meant that call
  too. The default is still 5000ms, so a site that leaves `cmsTimeoutMs` alone behaves as it did.
  (#51)
- A block library every site gets: `hero`, `band`, `statBand`, `cardGrid`, `peopleGrid`, `timeline`,
  `steps`, `tiers`, `keyValueTable`, `tabs`, `map`, and the parts that go in their slots (`stat`,
  `timelineEntry`, `step`, `tier`, `person`, `keyValueRow`). Every one is a preset compiled from the
  primitives rather than code, so a tenant that wants one to look different saves its own under that
  name and that one wins. Three new primitives carry them: `flow` lays a single list out as cells
  instead of stacking it, which is what a `repeat` and a preset's slot produce, `panel` is a card
  with a tone and a frame, and `disclosure` is a labelled section that opens. (#21)
- A band's tone reaches the blocks inside it. A `section` or a `panel` publishes its ink, accent and
  hairline, and `text`, `icon`, `list`, `button` and `link` read those instead of the page's, so a
  heading on an inverse band is no longer dark ink on a dark panel. (#21, toward #49)
- A page may nest blocks eight lists deep instead of four. The hundred-block budget is what bounds
  the work, and four was not enough for a card grid: a band, a source, a flow, a repeat, a card and
  the stack inside it is six before any content. (#21)
- The header and the footer are block regions. `HeaderPath` and `FooterPath` name a page whose blocks
  are drawn there, `HeaderTone` and `FooterTone` the tone behind it, so a clinic gets a light footer
  with opening hours and a map and a school an enrolment banner with a button, with no barakoPress
  release. A site that sets neither renders the built-in header, top bar and footer from `TopBar`,
  `HeaderLinks`, `FooterColumns` and `SocialLinks`, with the markup it always had, and so does one
  whose region path has nothing served at it. A region page is chrome, so it is left out of the menu
  and the sitemap. (#48)
- Blocks in four layers: layout and content primitives that take theme tokens only, presets a tenant
  saves as data, and bindings. Any string prop can hold `{{site.Name}}`, `{{item.Fee | money}}` or
  `{{query.class ?? all}}`, resolved on the server as the request's tenant; `source`, `repeat`,
  `pager` and `showIf` load, list, page and choose. The five block types stored pages already hold
  render unchanged. The block schema `app/api/blocks` publishes is now version 2: it adds each
  block's layer, each field's `bindable`, and the scopes and formats a binding may name. (#33)
- The theme carries a spacing scale (`space`) and a type scale (`text`), settable per tenant through
  the `Space` and `Text` site settings, and `layout.columnMin` is where a row or a grid wraps. Block
  primitives read these instead of pixel values. (#33, toward #49)
- New site settings: `Presets` (a tenant's named blocks), `Currency` (what the `money` format uses)
  and `EmbedHosts` (which hosts an `embed` block may frame). A preset setting that is not read says
  why once in the server log, one line per reason: an entry that is not a preset, a type that is not
  a name or that an earlier preset already uses, fields that are not a list or are not fields, a name
  a registered block already has, and the ones past the block budget. (#33)
- A look check: a reusable Playwright job that screenshots a reference and the rebuilt page at 390px and 1280px, compares them against a per page threshold, and uploads the reference, the rebuilt screenshot and the diff on failure. The page list is data the site owns, not code here. `npm run look:selftest` runs it green and red, and CI runs that. (#27)
- One `PRESS_SECRET` keys every tenant's webhook key and every share session, with one rule of at least 32 characters. `REVALIDATE_SECRET` and `PRESS_PREVIEW_SECRET` are read only while it is unset, and every key derives byte for byte as before, so keys already in tenants' workflows keep verifying. A `REVALIDATE_SECRET` shorter than 32 characters logs a warning rather than refusing, until 1.0.0. (#50)
- A `HoldingMessage` site setting is the line the default holding page shows under the name and tagline, in place of the fixed "Coming soon.". Unset shows no line. (#46)
