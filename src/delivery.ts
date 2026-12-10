import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import { cmsUrlFor, pinnedTenant, type PressConfig } from "./config.js";
import { readEnv, type PressEnv } from "./env.js";
import { forgetInProcessStore, storeFor, type PressStore } from "./store.js";

/*
 * The delivery layer: typed calls against barakoCMS's public API.
 *
 * It should use @baryodev/barako-client and it is written to switch back, but 0.3.0 cannot express
 * what a blog needs. Its PublicListQuery is `{ page?, pageSize? }` and nothing else, and `bySlug`
 * takes no options, so `include`, `filter`, `sort` and a preview token are all out of reach even
 * though the API supports every one of them. Tracked on BaryoDev/barakoCMS#182.
 *
 * Caching is the reason to be careful here. Every read is tagged, so a signed webhook can drop it
 * the moment the CMS says something changed, and carries a backstop so a deployment whose webhook
 * was never wired up still refreshes on its own.
 *
 * Nothing here holds a module-level constant, and nothing reads the environment at module scope:
 * every call takes the config, because two sites served by one build must be able to differ, and
 * because a value read at module scope is baked into a prerender at build time. Where the CMS is
 * and which tenant a call carries come from `cmsUrlFor` and `pinnedTenant`, which put the config
 * first and read `CMS_URL` and `CMS_TENANT` on the call that needs them (barakoPress #51).
 *
 * Every call to the CMS is bounded by `cmsTimeoutMs`, the redemption below included. A visitor
 * waiting on a share link is waiting on a CMS call like any other, and an operator who lowers the
 * timeout for a slow network meant that one too.
 */

export interface PublicContent {
    id: string;
    /** Null when the entry has no slug the API serves (barakoCMS #1100); left out by an older API. */
    slug?: string | null;
    contentType?: string;
    createdAt?: string;
    updatedAt?: string;
    data: Record<string, unknown>;
    seo?: Seo;
    /**
     * The entry as schema.org JSON-LD, on a read by slug of a type that declares one (barakoCMS 4.8,
     * #567). Absent otherwise, and from an older API. Unchecked here; `StructuredData` draws it.
     */
    structuredData?: Record<string, unknown>;
}

export interface Seo {
    title?: string;
    description?: string;
    canonicalUrl?: string;
    imageUrl?: string;
    noIndex?: boolean;
}

export interface Paged<T> {
    items: T[];
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
    hasNextPage: boolean;
}

/** A CMS answer that was not a success. The message keeps the form callers already match on. */
export class CmsError extends Error {
    constructor(
        readonly path: string,
        readonly status: number,
        /** The start of a 404's body, kept to tell a refused tenant apart (see `refusesTenant`). */
        readonly body?: string,
        /** A 429 or 503's `Retry-After` header as sent, unparsed. Only `semantic` reads it. */
        readonly retryAfter?: string,
    ) {
        super(`${path} answered ${status}`);
    }
}

/** A non-success answer as an error, keeping the `Retry-After` of one that asks the caller to come back. */
function refused(path: string, res: Response): CmsError {
    const asksToWait = res.status === 429 || res.status === 503;
    return new CmsError(path, res.status, undefined, asksToWait ? (res.headers.get("retry-after") ?? undefined) : undefined);
}

/*
 * The body barakoCMS answers in Multi mode, as plain text with a 404, for a request whose tenant it
 * does not serve: no tenant record, the default partition, or a tenant that is not Active (barakoCMS
 * docs/multi-tenancy.md, on 4.9 and 5.0). An endpoint's own 404 has an empty body. Single mode answers
 * a paused tenant with an empty 404 too, so there the two cannot be told apart, and the tenant renders
 * as it did before (#201).
 */
const NO_TENANT_BODY = "This deployment serves registered tenants only.";

/** True when a read failed because the API does not serve the tenant at all. */
export function refusesTenant(e: unknown): boolean {
    return e instanceof CmsError && e.status === 404 && e.body?.trim() === NO_TENANT_BODY;
}

/*
 * `X-Tenant` and the renderer key, from the same place, so a new read cannot carry one and forget
 * the other (#106). barakoCMS's global rate limiter reads the key on every request, including a
 * delivery read, and counts a request that carries it against the renderer's own, larger bucket
 * instead of the bucket its container's one IP shares with every visitor of every site it serves.
 * Without this, only share link redemption ever sent it.
 */
/**
 * The host names `CMS_TRUSTED_HTTP_HOSTS` lists: split on commas and whitespace, lowercased, and
 * nothing else. A name is matched whole, so there is no wildcard, suffix or address range to read
 * here. Empty or unset is an empty list, which is the rule as it was before the setting existed.
 */
export function trustedHttpHosts(env: PressEnv): string[] {
    const names = (env.trustedHttpHosts ?? "")
        .split(/[\s,]+/)
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name !== "");
    return names.map((name) => {
        // Only a bare host name is compared with the URL's host, so one of these never matches. An
        // IPv6 name is written in brackets, so a colon inside them is fine.
        if (/[/@?#]/.test(name) || name.replace(/\[[^\]]*\]/g, "").includes(":")) {
            sayOnce(`cms: CMS_TRUSTED_HTTP_HOSTS entry "${name.slice(0, 80)}" never matches, because only a bare host name is compared (no scheme, port, path or user name; write an IPv6 address in brackets)`);
            return name;
        }
        return canonicalHost(name);
    });
}

/**
 * A bare host name as the URL parser writes it, so an entry compares with `URL.hostname` on the same
 * terms: an expanded IPv6 address is compressed and a Unicode name becomes its punycode. A name the
 * parser refuses, or reads as more than a host, is kept as written and so never matches.
 */
function canonicalHost(name: string): string {
    try {
        const url = new URL(`http://${name}`);
        const bare = url.host === url.hostname && url.pathname === "/" && url.search === "" && url.hash === "";
        return bare && url.username === "" && url.password === "" ? url.hostname : name;
    } catch {
        return name;
    }
}

/*
 * The list is read on every secret-carrying call, so a bad entry is said once, not once per request.
 * Bounded, and emptied rather than trimmed when it fills, like the other once-only warnings.
 */
const SAID_MAX = 200;
const said = new Set<string>();

function sayOnce(message: string): void {
    if (said.has(message)) return;
    if (said.size >= SAID_MAX) said.clear();
    said.add(message);
    console.warn(message);
}

/** For tests: say every message again. */
export function forgetTrustedHostWarnings(): void {
    said.clear();
}

/**
 * Whether a CMS URL is safe to put a shared secret on: https anywhere, http on loopback, or http to
 * a host name the operator listed in `CMS_TRUSTED_HTTP_HOSTS` (for a CMS on a network they control,
 * such as a container name on a Compose network).
 *
 * A listed name has to equal the URL's host exactly. The port does not matter, and a URL with a
 * user name or password in it is refused on the listed-name path. Any other scheme is refused.
 *
 * An unparseable URL is treated as unsafe. A read against it fails on its own terms a moment later,
 * and a value nobody can parse is not one to make an exception for.
 *
 * `env` is required, so a caller cannot keep the old rule by leaving it out: pass the one the
 * request's URL came from.
 */
export function carriesSecretsSafely(cmsUrl: string, env: PressEnv): boolean {
    let url: URL;
    try {
        url = new URL(cmsUrl);
    } catch {
        return false;
    }
    if (url.protocol === "https:") return true;
    if (url.protocol !== "http:") return false;
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return true;
    if (url.username !== "" || url.password !== "") return false;
    return trustedHttpHosts(env).includes(host);
}

/** `carriesSecretsSafely` for the URL this config's reads go to, with the one environment read for both. */
export function cmsCarriesSecrets(config: Pick<PressConfig, "cmsUrl">, env: PressEnv = readEnv()): boolean {
    return carriesSecretsSafely(cmsUrlFor(config, env), env);
}

export function deliveryHeaders(config: PressConfig, env: PressEnv = readEnv()): HeadersInit {
    const out: Record<string, string> = {};
    const tenant = pinnedTenant(config, env);
    if (tenant) out["X-Tenant"] = tenant;
    // The key is a shared secret, so it only goes over a channel that protects it. A plain http
    // CMS URL on anything but loopback would put it on the wire in the clear, and refusing
    // redirects does not help: that is about where a later hop goes, not how the first one
    // travels. Loopback is allowed because a container talking to a sibling over the host's own
    // network never leaves the machine, and requiring TLS there would mean no local stack could
    // send it at all.
    const rendererKey = env.rendererKey?.trim();
    // cmsUrlFor, not config.cmsUrl: the environment can override the URL a read actually goes to,
    // and the channel that matters is the one the request travels on, not the one the config names.
    if (rendererKey && cmsCarriesSecrets(config, env)) {
        out["X-Barako-Renderer-Key"] = rendererKey;
    }
    return out;
}

/**
 * The cache tag a read carries and the webhook purges.
 *
 * A build-time site keeps its one configured tag. A request-time site adds the tenant, so one
 * tenant's publish drops only that tenant's reads. A request-time config with no tenant has not
 * been resolved, and reading with it would store an answer no tenant owns, so that refuses.
 */
export function cacheTagFor(config: PressConfig): string {
    if (!config.sites) return config.cacheTag;
    const tenant = pinnedTenant(config);
    if (!tenant) throw new Error("a request-time site has to be resolved before it reads");
    return `${config.cacheTag}:${tenant}`;
}

/**
 * What a read is about, when it is about one thing: a content type, and one entry of it.
 *
 * The names are the CMS's own, which is what the webhook body carries too, so a tag a read wrote
 * and a tag a delivery purges are the same string.
 */
export interface ReadTarget {
    type?: string;
    slug?: string;
}

/*
 * Tags per read (barakoPress #56).
 *
 * Every read used to carry the tenant tag and nothing else, so correcting one typo re-rendered every
 * cached page the tenant had. Three tags now, and which ones a read carries is what makes a purge
 * narrow:
 *
 *   the tenant tag   on every read, so a delivery that does not say what changed still drops it all
 *   a type tag       on a read over a type: a list, a search, the site settings, the page tree
 *   an entry tag     on a read of one entry, instead of the type tag
 *
 * An entry read deliberately does not carry the type tag. If it did, a purge of the type would have
 * to take every entry page with it, which is the behaviour this is here to end.
 *
 * Next refuses a tag longer than 256 characters, so a name long enough to pass that is left with the
 * tags it has rather than truncated into one that could collide with another entry's.
 */
const MAX_TAG = 256;

function narrower(base: string, kind: "type" | "entry", target: ReadTarget): string | null {
    if (!target.type) return null;
    const tag =
        kind === "entry" && target.slug
            ? `${base}:entry:${target.type}:${target.slug}`
            : `${base}:type:${target.type}`;
    return tag.length <= MAX_TAG ? tag : null;
}

/** The tags a read carries. */
export function cacheTagsFor(config: PressConfig, target: ReadTarget = {}): string[] {
    const base = cacheTagFor(config);
    const narrow = narrower(base, target.slug ? "entry" : "type", target);
    return narrow ? [base, narrow] : [base];
}

/**
 * The tags a delivery drops. The entry's own tag and its type's, since the entry's page reads the
 * one and every list it appears in reads the other. A delivery that names no type drops the tenant
 * tag, which is every read this site has cached.
 */
export function purgeTagsFor(config: PressConfig, target: ReadTarget = {}): string[] {
    const base = cacheTagFor(config);
    if (!target.type) return [base];
    const tags = [narrower(base, "type", target), narrower(base, "entry", target)];
    const narrow = tags.filter((tag): tag is string => tag !== null);
    return narrow.length > 0 ? narrow : [base];
}

/*
 * A generation per tag, so a purge reaches a container that never received it (barakoPress #57).
 *
 * `revalidateTag` drops the entries one container holds. Every other container behind the load
 * balancer kept serving its own copy until the backstop ran out, which is up to five minutes of a
 * corrected notice being right on one replica and wrong on the next.
 *
 * So an honoured delivery writes the moment it happened against each tag it dropped, in the shared
 * store, and a read carries the newest generation of its own tags in the URL it asks the CMS for.
 * A container that never heard about the purge is asking for a URL it has never cached, so its
 * answer is fresh without it having to be told. With no shared store configured the generation is
 * this container's own, which is what a single container always did.
 *
 * The value is a timestamp, but only its changing matters. It is written as one past the current
 * value when a clock reads behind it, so two containers with drifting clocks can never walk a
 * generation backwards onto a key one of them still has cached.
 *
 * It has to outlive what it is holding back, because a read that finds no generation asks for the
 * URL it asked for before the purge, and another container may still be holding that entry. With a
 * backstop, nothing in the data cache outlives it, so twice the backstop is more than enough; with
 * the backstop off, a cached entry never expires and neither may the generation.
 */
const GENERATION_PARAM = "_purge";
const GENERATION_TTL_SECONDS = 24 * 60 * 60;

function generationTtl(config: PressConfig): number {
    return config.backstopSeconds > 0 ? Math.max(GENERATION_TTL_SECONDS, config.backstopSeconds * 2) : 0;
}

const generationKey = (tag: string) => `gen:${tag}`;

async function newestGeneration(store: PressStore, tags: string[]): Promise<string | null> {
    const held = await Promise.all(tags.map((tag) => store.get(generationKey(tag))));
    let newest = 0;
    for (const value of held) {
        const at = Number(value);
        if (Number.isFinite(at) && at > newest) newest = at;
    }
    return newest > 0 ? String(newest) : null;
}

/** Records a purge against each tag it dropped, for every container that did not receive it. */
export async function markPurged(config: PressConfig, tags: string[]) {
    const store = storeFor(config);
    const ttl = generationTtl(config);
    for (const tag of tags) {
        const current = Number(await store.get(generationKey(tag)));
        const next = Math.max(Date.now(), (Number.isFinite(current) ? current : 0) + 1);
        await store.set(generationKey(tag), String(next), ttl);
    }
}

function withGeneration(path: string, generation: string | null): string {
    if (!generation) return path;
    return `${path}${path.includes("?") ? "&" : "?"}${GENERATION_PARAM}=${generation}`;
}

/*
 * The cache class the API declares on the answer (barakoPress #56).
 *
 * `Cache-Control: no-store` is barakoCMS saying this answer belongs to nobody but the caller: a
 * draft today, a booking slot or a live count later. Storing it would serve it to the next visitor,
 * so the class is remembered against the path and every later read of it asks uncached.
 *
 * The response that declared it is served to the visitor who asked for it and, on a site with the
 * data cache on, written once before the class is known. It is never read back: from the next read
 * on, this path is fetched uncached and carries no tag for a purge to drop.
 *
 * A positive `max-age` is deliberately not read as a lifetime. barakoCMS answers every public read
 * with a flat `public, max-age=60` today, which is a hint for a CDN in front of it rather than a
 * statement about this entry, and taking it as one would quietly cut every site's window from the
 * backstop it configured to sixty seconds.
 *
 * barakoCMS 4.8 says the class it means in `X-Barako-Cache-Class` (barakoCMS #973): `short`, `long`,
 * `no-store` or `swr`. `no-store` there is read the same as in `Cache-Control`, and either one is
 * enough. Any other class is cacheable, and ends a `no-store` this path was remembered under, so a
 * read the API stops marking is cached again from the next read instead of an hour later. `short`,
 * `long` and `swr` all keep the configured backstop: a purge is what ends an entry here, the
 * backstop is the operator's ceiling for a missed webhook, and Next's data cache already serves the
 * old copy while it refreshes one past it. An API without the header is read as before.
 *
 * What the header cannot do is decide before the first write (barakoPress #85). Next takes the cache
 * options with the request and writes any 200 it gets back, whatever the response says, so the class
 * of a path never read before is only known after Next has stored it. Asking uncached until the class
 * is known would avoid that write, but an uncached fetch makes Next render the whole route dynamic,
 * which turns every prerendered page into a per-request one and refuses `output: "export"`. Learning
 * the class first costs a second request per path. So the first `no-store` answer is still written
 * once and never read back, as before.
 */
const CLASS_TTL_SECONDS = 60 * 60;
const NEVER_STORE = new Set(["no-store", "no-cache", "private", "max-age=0", "s-maxage=0"]);
const CACHE_CLASSES = new Set(["short", "long", "no-store", "swr"]);

const classKey = (key: string) => `class:${key}`;

/*
 * The epoch a path was last marked `no-store` at, carried in the URL of every cached read of it.
 *
 * The answer that taught this side the class was written to Next's data cache under the URL it was
 * asked by, and Next would hand it back, `no-store` header and all, to the first cached read after
 * the path leaves the class: the class would be learned again from a stale copy, and the path would
 * never be cached again. Marking moves the epoch, so no cached read after it asks that URL. It lives
 * as long as a generation does, which is as long as anything in the data cache can.
 */
const EPOCH_PARAM = "_class";
const epochKey = (key: string) => `epoch:${key}`;

function withEpoch(path: string, epoch: string | null): string {
    if (!epoch) return path;
    return `${path}${path.includes("?") ? "&" : "?"}${EPOCH_PARAM}=${epoch}`;
}

/** The class barakoCMS 4.8 names, or null for an older API or a value it does not send. */
function declaredCacheClass(res: Response): "short" | "long" | "no-store" | "swr" | null {
    const value = res.headers.get("x-barako-cache-class")?.trim().toLowerCase();
    return value && CACHE_CLASSES.has(value) ? (value as "short" | "long" | "no-store" | "swr") : null;
}

function declaredNoStore(res: Response): boolean {
    if (declaredCacheClass(res) === "no-store") return true;
    const header = res.headers.get("cache-control");
    if (!header) return false;
    return header
        .toLowerCase()
        .split(",")
        .some((directive) => NEVER_STORE.has(directive.trim()));
}

/*
 * The last good answer per read, for a request-time site only.
 *
 * baryo.dev moved onto the shared renderer on the condition that a brief API outage does not take
 * it down (barakoCMS D22). Next's data cache cannot promise that: a purge expires the entry, and the
 * next read then blocks on a CMS that is not there. So every successful read is kept here, keyed by
 * CMS, tenant and path, and a read that fails for a reason worth retrying answers from it instead.
 * The next successful read replaces it.
 *
 * The tenant is in the key, and that is the property that matters: tenant b asking for a path
 * tenant a has cached gets a's answer never, and an error if it has none of its own.
 *
 * Bounded by the characters the store holds, oldest out first, so a site with a large sitemap cannot
 * grow the process without limit. Kept in the store, so a container that has never had a good answer
 * of its own can serve one another container got (barakoPress #57).
 */
const staleStoreKey = (key: string) => `stale:${key}`;

async function remember(store: PressStore, key: string, text: string) {
    await store.set(staleStoreKey(key), text, 0);
}

/*
 * When a read last failed, per kept answer. Until this has passed, the read answers from the kept copy
 * without asking the CMS, so during an outage a purged page costs one request every few seconds and
 * not one per visitor, each waiting out the timeout. Only a key with a kept answer gets a marker.
 *
 * The marker outlives its own window by a long way on purpose: a read that finds one already past
 * tells the difference between a marker that has expired, which it renews before trying the CMS
 * again, and a path that has never failed at all. Past the marker's own lifetime, a read that failed
 * once long ago is not worth holding anything back for.
 */
const FAILED_READ_TTL_MS = 10_000;
const FAILED_MARKER_TTL_SECONDS = 10 * 60;

const failedKey = (key: string) => `failed:${key}`;

async function markFailed(store: PressStore, key: string) {
    await store.set(failedKey(key), String(Date.now()), FAILED_MARKER_TTL_SECONDS);
}

/*
 * The retry this container has out, per kept answer.
 *
 * The marker above says a read is failing, and renewing it is what holds the other visitors back
 * while one of them waits on the CMS. Renewing it is a write to the store and therefore an await, so
 * without this every visitor who arrived in the same tick would already be past the check. In
 * process on purpose: one request in flight is a fact about this container, and another container
 * has its own.
 */
const retrying = new Set<string>();

/** For tests: forget every kept answer, failed read, host lookup, purge generation and retry. */
export function forgetCachedReads() {
    forgetInProcessStore();
    retrying.clear();
    contractSaid.clear();
}

/*
 * The delivery contract (barakoCMS #902).
 *
 * barakoCMS numbers what its delivery routes promise, separately from what the console drives, and
 * sends it on every response in `X-Delivery-Contract-Version`. An API from before that split sends
 * only `X-Api-Contract-Version`, which then meant both, so that is read in its place. An API older
 * still sends neither, and that is read as it always was: nothing to check.
 *
 * Outside the range a page still renders. A public site that refuses to draw because the API moved
 * helps nobody; the server log saying so plainly, once, is what tells the operator to upgrade. The
 * range is typed as numbers rather than `as const`, because it is the ends of a range that moves.
 */
export const DELIVERY_CONTRACT: { readonly min: number; readonly max: number } = { min: 1, max: 10 };

export type DeliveryContract =
    | { kind: "absent" }
    | { kind: "ok"; version: number }
    | { kind: "api-older"; version: number }
    | { kind: "api-newer"; version: number };

/** What a response's headers say about the contract. Anything unreadable counts as absent. */
export function classifyDeliveryContract(headers: Headers): DeliveryContract {
    const raw = headers.get("x-delivery-contract-version") ?? headers.get("x-api-contract-version");
    if (raw === null || raw.trim() === "") return { kind: "absent" };
    const version = Number(raw.trim());
    if (!Number.isInteger(version)) return { kind: "absent" };
    if (version < DELIVERY_CONTRACT.min) return { kind: "api-older", version };
    if (version > DELIVERY_CONTRACT.max) return { kind: "api-newer", version };
    return { kind: "ok", version };
}

/** Said once per tenant and version, from a set kept bounded, so a log is not one line per read. */
const contractSaid = new Set<string>();

function noteDeliveryContract(config: PressConfig, res: Response) {
    const state = classifyDeliveryContract(res.headers);
    if (state.kind === "absent" || state.kind === "ok") return;
    const tenant = pinnedTenant(config) ?? "";
    const key = `${tenant}|${state.version}`;
    if (contractSaid.has(key)) return;
    if (contractSaid.size >= 200) contractSaid.clear();
    contractSaid.add(key);
    const range = `${DELIVERY_CONTRACT.min} to ${DELIVERY_CONTRACT.max}`;
    console.warn(
        state.kind === "api-newer"
            ? `cms: the API for tenant "${tenant}" speaks delivery contract ${state.version}, newer than the ${range} this barakoPress reads. Pages still render; upgrade barakoPress to read what changed.`
            : `cms: the API for tenant "${tenant}" speaks delivery contract ${state.version}, older than the ${range} this barakoPress reads. Pages still render; upgrade barakoCMS.`,
    );
}

/** A failure the last good answer may stand in for. A 404 or a 400 is an answer, not an outage. */
function worthServingStale(e: unknown): boolean {
    if (e instanceof CmsError) return e.status >= 500 || e.status === 408 || e.status === 429;
    // Next signals its own control flow (dynamic usage, not found) with errors that carry a digest.
    // Those are not outages and must keep travelling.
    return !(e && typeof e === "object" && "digest" in e);
}

interface ReadOptions {
    headers: HeadersInit;
    tags: string[];
    /** CMS, tenant and path. What the kept answer and the declared class are held under. */
    readKey: string;
    /** Set for a request-time site. Without one, no answer is kept and none is served. */
    staleKey?: string;
}

async function read<T>(config: PressConfig, path: string, opts: ReadOptions): Promise<T> {
    const store = storeFor(config);
    let retry = false;
    if (opts.staleKey) {
        const at = Number(await store.get(failedKey(opts.staleKey)));
        if (Number.isFinite(at) && at > 0) {
            const kept = await store.get(staleStoreKey(opts.staleKey));
            if (kept !== null) {
                if (Date.now() - at < FAILED_READ_TTL_MS || retrying.has(opts.staleKey)) return JSON.parse(kept) as T;
                // This request asks the CMS again. Renewed before the fetch, so the visitors who arrive while
                // it waits out a hung CMS keep answering from the copy instead of each waiting too.
                retry = true;
                retrying.add(opts.staleKey);
                await markFailed(store, opts.staleKey);
            }
        }
    }
    const uncached = (await store.get(classKey(opts.readKey))) !== null;
    const asked = uncached
        ? path
        : withEpoch(withGeneration(path, await newestGeneration(store, opts.tags)), await store.get(epochKey(opts.readKey)));
    try {
        const res = await fetch(`${cmsUrlFor(config)}${asked}`, {
            headers: opts.headers,
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
            // A redirect is refused rather than followed (#106): opts.headers now carries the renderer
            // key on every read, and a 307 or 308 would send it on to wherever the CMS pointed.
            redirect: "error",
            ...(uncached
                ? { cache: "no-store" as const }
                : {
                      next: {
                          tags: opts.tags,
                          // Zero means no backstop, which Next spells as false.
                          revalidate: config.backstopSeconds > 0 ? config.backstopSeconds : false,
                      },
                  }),
        });
        noteDeliveryContract(config, res);
        if (res.status === 404) throw new CmsError(path, 404, (await res.text()).slice(0, 200));
        if (!res.ok) throw refused(path, res);
        const text = await res.text();
        const value = JSON.parse(text) as T;
        if (declaredNoStore(res)) {
            // Nothing is kept either: an answer the API refuses to have stored is not one to hand
            // somebody during an outage. That includes one kept before the path became no-store.
            await store.set(classKey(opts.readKey), "no-store", CLASS_TTL_SECONDS);
            if (opts.staleKey) {
                await store.delete(staleStoreKey(opts.staleKey));
                await store.delete(failedKey(opts.staleKey));
            }
            if (!uncached) {
                const last = Number(await store.get(epochKey(opts.readKey)));
                const epoch = Math.max(Date.now(), (Number.isFinite(last) ? last : 0) + 1);
                await store.set(epochKey(opts.readKey), String(epoch), generationTtl(config));
            }
            return value;
        }
        if (uncached && declaredCacheClass(res) !== null) await store.delete(classKey(opts.readKey));
        if (opts.staleKey) {
            await remember(store, opts.staleKey, text);
            await store.delete(failedKey(opts.staleKey));
        }
        return value;
    } catch (e) {
        // A 404 is the API saying this read is gone: the entry was removed, or the tenant is no longer
        // served (barakoCMS 5.0, #894). A kept copy of it is not one to bring back during an outage.
        if (opts.staleKey && e instanceof CmsError && e.status === 404) {
            await store.delete(staleStoreKey(opts.staleKey));
            await store.delete(failedKey(opts.staleKey));
        }
        const kept = opts.staleKey ? await store.get(staleStoreKey(opts.staleKey)) : null;
        if (kept === null || !worthServingStale(e)) throw e;
        await markFailed(store, opts.staleKey!);
        const why = e instanceof Error ? e.message : String(e);
        console.warn(`cms: ${path} for tenant "${pinnedTenant(config) ?? ""}" failed (${why}), serving the last good answer`);
        return JSON.parse(kept) as T;
    } finally {
        if (retry) retrying.delete(opts.staleKey!);
    }
}

/*
 * Members reads (barakoPress #7).
 *
 * Inside `withViewerToken`, a delivery read of a type or an entry carries `X-Viewer-Token`. The CMS
 * answers such a read `private, no-store`, so it never touches the store, the stale copy, the
 * generation or Next's data cache here: it is a plain uncached fetch. A cached read made outside
 * the scope is the anonymous one, so a member's answer cannot be served to anyone else.
 */
const viewerReads = new AsyncLocalStorage<string>();

export const VIEWER_TOKEN_HEADER = "X-Viewer-Token";

/** Delivery routes that are not `/{type}` or `/{type}/{slug}`: the viewer token means nothing there. */
const NOT_A_TYPE = new Set(["pages", "site", "redirects", "types", "files", "events", "search", "semantic", "feed", "sitemap", "lookup"]);

function readsAType(path: string): boolean {
    const [route] = path.split("?");
    const parts = route.split("/").filter(Boolean);
    if (parts[0] !== "api" || parts[1] !== "public") return false;
    const rest = parts.slice(2);
    // The Pages module's path lookup is the one route outside /{type} that reads an entry for a viewer.
    if (rest.length === 2 && rest[0].toLowerCase() === "pages" && rest[1].toLowerCase() === "resolve") return true;
    return (rest.length === 1 || rest.length === 2) && !NOT_A_TYPE.has(rest[0].toLowerCase());
}

/** Runs `fn` with every type and entry delivery read inside it carrying `token`. */
export function withViewerToken<T>(token: string, fn: () => Promise<T>): Promise<T> {
    return viewerReads.run(token, fn);
}

async function getPrivate<T>(config: PressConfig, path: string, token: string): Promise<T> {
    const res = await fetch(`${cmsUrlFor(config)}${path}`, {
        headers: { ...(deliveryHeaders(config) as Record<string, string>), [VIEWER_TOKEN_HEADER]: token },
        cache: "no-store",
        signal: AbortSignal.timeout(config.cmsTimeoutMs),
        redirect: "error",
    });
    noteDeliveryContract(config, res);
    if (res.status === 404) throw new CmsError(path, 404, (await res.text()).slice(0, 200));
    if (!res.ok) throw refused(path, res);
    return (await res.json()) as T;
}

/** A cached, tagged read. Everything a visitor sees comes through here. */
async function get<T>(config: PressConfig, path: string, target: ReadTarget = {}): Promise<T> {
    const viewerToken = viewerReads.getStore();
    const env = readEnv();
    if (viewerToken && readsAType(path) && cmsCarriesSecrets(config, env)) return getPrivate<T>(config, path, viewerToken);
    const readKey = `${cmsUrlFor(config, env)}|t:${pinnedTenant(config, env) ?? ""}|${path}`;
    return read<T>(config, path, {
        headers: deliveryHeaders(config, env),
        tags: cacheTagsFor(config, target),
        readKey,
        staleKey: config.sites ? readKey : undefined,
    });
}

/** An uncached read, for a draft. A cached draft would be served to the next visitor. */
async function getFresh<T>(config: PressConfig, path: string): Promise<T | null> {
    const res = await fetch(`${cmsUrlFor(config)}${path}`, {
        headers: deliveryHeaders(config),
        cache: "no-store",
        signal: AbortSignal.timeout(config.cmsTimeoutMs),
        // Same reason as `read`: this now carries the renderer key too, so a redirect is refused
        // rather than followed.
        redirect: "error",
    });
    noteDeliveryContract(config, res);
    if (res.status === 404) return null;
    if (!res.ok) throw new CmsError(path, res.status);
    return (await res.json()) as T;
}

/*
 * Which tenant a host belongs to.
 *
 * Answers are held in the store for a minute rather than in Next's data cache, because the host is
 * whatever a caller put in the request: a data cache entry per invented host is disk anyone can
 * fill. The store is bounded instead, and an unknown host is remembered as unknown for the same
 * minute so a flood of one name costs one lookup. Shared, when the deployment shares one, so a
 * container that has just started answers the hosts the others already know (barakoPress #57).
 *
 * A known host keeps its answer past the minute, so when the lookup fails the site still resolves.
 * That is the second key: what this host last resolved to, which nothing but a failed lookup reads.
 * An unknown host keeps nothing: failing closed there is a 404, not someone else's site.
 */
const HOST_TTL_SECONDS = 60;
const HOST_LAST_TTL_SECONDS = 24 * 60 * 60;
const HANDLE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

const hostKey = (host: string) => `host:${host}`;
const hostLastKey = (host: string) => `host-last:${host}`;

export function isTenantHandle(value: string | null | undefined): value is string {
    return typeof value === "string" && HANDLE.test(value);
}

export async function tenantForHost(config: PressConfig, host: string): Promise<string | null> {
    const store = storeFor(config);
    const known = await store.get(hostKey(host));
    if (known !== null) return known === "" ? null : known;

    const path = `/api/tenants/by-host/${encodeURIComponent(host)}`;
    let tenant: string | null;
    try {
        const res = await fetch(`${cmsUrlFor(config)}${path}`, { cache: "no-store", signal: AbortSignal.timeout(config.cmsTimeoutMs) });
        if (res.status === 404) tenant = null;
        else if (!res.ok) throw new CmsError(path, res.status);
        else {
            const body = (await res.json()) as { handle?: unknown };
            tenant = typeof body.handle === "string" && isTenantHandle(body.handle) ? body.handle : null;
        }
    } catch (e) {
        const last = await store.get(hostLastKey(host));
        if (last && worthServingStale(e)) {
            console.warn(`cms: tenant lookup for ${host} failed, keeping "${last}"`);
            // Kept for another minute, so an outage costs one lookup a minute per host, not one a request.
            await store.set(hostKey(host), last, HOST_TTL_SECONDS);
            return last;
        }
        throw e;
    }

    await store.set(hostKey(host), tenant ?? "", HOST_TTL_SECONDS);
    // A host that now has no tenant, a paused one included (barakoCMS 5.0, #894), keeps none to fall
    // back on either, so an outage cannot bring the tenant it used to have back.
    if (tenant) await store.set(hostLastKey(host), tenant, HOST_LAST_TTL_SECONDS);
    else await store.delete(hostLastKey(host));
    return tenant;
}

/*
 * Whether barakoCMS serves a tenant the deployment named without asking it: a pinned `CMS_TENANT`,
 * a tenant header or the default tenant. A tenant found by its host needs no asking, since the
 * by-host lookup answers only for tenants the CMS serves.
 *
 * The proxy asks before it rewrites. A page rendered for a tenant the CMS refuses is a 404, and Next
 * keeps that 404 as the page until the route revalidates, so a new site whose tenant was created
 * after its first visit stayed a 404 until a restart. The proxy's own 404 is not kept anywhere.
 *
 * A served tenant is remembered for a minute and a refused one for a few seconds, so a tenant created
 * now is served within seconds and an invented handle costs one read per window. A read that fails
 * is not a refusal, nor is an answer other than 404: the page reads again and answers for itself, as
 * it did before this check, and the next ask comes after the same ten seconds a failed delivery read
 * waits. A tenant paused while it is remembered as served is still rewritten for up to that minute,
 * the same minute a host lookup is kept.
 */
const SERVED_TTL_SECONDS = 60;
const REFUSED_TTL_SECONDS = 5;
const UNSURE_TTL_SECONDS = FAILED_READ_TTL_MS / 1000;

const servedKey = (tenant: string) => `served:${tenant}`;

export async function tenantServed(config: PressConfig, tenant: string): Promise<boolean> {
    const type = config.sites?.settingsType;
    if (!type) return true;
    const store = storeFor(config);
    // A store that fails is the same as one that knows nothing: ask, and let the page answer.
    let known: string | null = null;
    try {
        known = await store.get(servedKey(tenant));
    } catch {}
    if (known !== null) return known === "1";

    const path = `/api/public/${encodeURIComponent(type)}?page=1&pageSize=1`;
    let served = true;
    let ttl = SERVED_TTL_SECONDS;
    try {
        const res = await fetch(`${cmsUrlFor(config)}${path}`, {
            headers: deliveryHeaders({ ...config, tenant }),
            cache: "no-store",
            // As every delivery read (#106): the headers carry the renderer key, which a redirect would hand on.
            redirect: "error",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
        if (res.status === 404) served = (await res.text()).trim() !== NO_TENANT_BODY;
        else await res.body?.cancel();
        if (!served) ttl = REFUSED_TTL_SECONDS;
        // A 429 or a 500 says nothing about the tenant, so it is asked again as soon as a failed fetch is.
        else if (!res.ok && res.status !== 404) ttl = UNSURE_TTL_SECONDS;
    } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        console.warn(`cms: could not ask whether tenant "${tenant}" is served (${why}), letting the page answer`);
        ttl = UNSURE_TTL_SECONDS;
    }
    try {
        await store.set(servedKey(tenant), served ? "1" : "0", ttl);
    } catch {}
    return served;
}


/*
 * What a type says about itself (barakoCMS 4.7, #1108): `GET /api/public/types/{type}/description`
 * answers its route template and, for each Public field, the role it holds.
 *
 * Read like every other delivery read, so it is cached and tagged with the type and dropped by the
 * same purge. An API from before the route answers 404, and so does a type that is not publicly
 * deliverable. Next keeps only a 200, so that answer is remembered in the store for a backstop's
 * length: without it, every render against an older API would ask again and be told the same. Any
 * other failure is no description either, and the page reads by its field map as it did before.
 */
export type FieldRole = "title" | "summary" | "date" | "image";

export interface TypeDescription {
    /** Where an entry lives on the site, holding `{slug}` once, or null when the type declares none. */
    routeTemplate: string | null;
    /** The Public field holding each role this renderer reads. */
    roles: Partial<Record<FieldRole, string>>;
}

const READ_ROLES: readonly FieldRole[] = ["title", "summary", "date", "image"];
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;
const ROUTE_TEMPLATE = /^\/[A-Za-z0-9/_.~{}-]{0,199}$/;

/** barakoCMS's own rule for a template: a site path holding `{slug}` once, no empty or dot segment. */
function routeTemplateOf(v: unknown): string | null {
    if (typeof v !== "string" || !ROUTE_TEMPLATE.test(v)) return null;
    const at = v.indexOf("{slug}");
    if (at < 0 || v.indexOf("{slug}", at + 6) >= 0) return null;
    const rest = v.slice(0, at) + v.slice(at + 6);
    if (/[{}]/.test(rest) || v.includes("//")) return null;
    return v.split("/").some((segment) => segment === "." || segment === "..") ? null : v;
}

function descriptionOf(body: unknown): TypeDescription | null {
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const d = body as { routeTemplate?: unknown; fields?: unknown };
    const roles: Partial<Record<FieldRole, string>> = {};
    for (const field of Array.isArray(d.fields) ? d.fields.slice(0, 500) : []) {
        if (!field || typeof field !== "object") continue;
        const { name, role } = field as { name?: unknown; role?: unknown };
        if (typeof name !== "string" || !FIELD_NAME.test(name) || typeof role !== "string") continue;
        const which = role.toLowerCase() as FieldRole;
        if (READ_ROLES.includes(which) && roles[which] === undefined) roles[which] = name;
    }
    return { routeTemplate: routeTemplateOf(d.routeTemplate), roles };
}

const undescribedKey = (key: string) => `undescribed:${key}`;

export async function describeType(config: PressConfig, type: string): Promise<TypeDescription | null> {
    const path = `/api/public/types/${encodeURIComponent(type)}/description`;
    const env = readEnv();
    const key = `${cmsUrlFor(config, env)}|t:${pinnedTenant(config, env) ?? ""}|${path}`;
    const store = storeFor(config);
    if ((await store.get(undescribedKey(key))) !== null) return null;
    try {
        return descriptionOf(await get<unknown>(config, path, { type }));
    } catch (e) {
        // Next's own control flow (a dynamic read, a not-found) keeps travelling, as everywhere else.
        if (e && typeof e === "object" && "digest" in e) throw e;
        if (e instanceof CmsError && e.status === 404) {
            await store.set(undescribedKey(key), "404", config.backstopSeconds > 0 ? config.backstopSeconds : 300);
        }
        return null;
    }
}

export interface ListOptions {
    page?: number;
    pageSize?: number;
    /** Reference fields to resolve in the same request. The API caps this at five. */
    include?: string[];
    /** `[field, op, value]`, for example ["Author", "eq", id]. The API caps this at five. */
    filter?: [string, string, string][];
    /** Sent to the API, so ordering covers every row rather than the page that came back. */
    sort?: string;
}

export async function list(
    config: PressConfig,
    type: string,
    opts: ListOptions = {},
): Promise<Paged<PublicContent>> {
    const q = new URLSearchParams();
    q.set("page", String(opts.page ?? 1));
    q.set("pageSize", String(opts.pageSize ?? config.pageSizes.index));
    if (opts.include?.length) q.set("include", opts.include.join(","));
    if (opts.sort) q.set("sort", opts.sort);
    for (const [field, op, value] of opts.filter ?? []) q.set(`filter[${field}][${op}]`, value);
    return get<Paged<PublicContent>>(config, `/api/public/${encodeURIComponent(type)}?${q}`, { type });
}

/** Reads a page of a type as one viewer. The viewer's token is closed over, never passed around. */
export type ViewerReader = (type: string, opts: ViewerListOptions) => Promise<Paged<PublicContent>>;

/**
 * What the authenticated list takes besides paging. `search` is the core's `search` parameter (a
 * case-insensitive match over the values of an entry) and `filter` its `filter[field][op]=value`
 * syntax, which needs the content type. The core takes at most five filters and refuses a value
 * over 256 characters, so both are bounded here too.
 */
export interface ViewerListOptions {
    page?: number;
    pageSize?: number;
    search?: string;
    filter?: [string, string, string][];
}

export const MAX_VIEWER_SEARCH = 200;
export const MAX_VIEWER_FILTERS = 5;
export const MAX_VIEWER_FILTER_VALUE = 256;

/**
 * One page of a type through the authenticated list, `GET /api/contents?contentType=`, with the
 * viewer's own CMS token (barakoPress #7). The CMS applies that account's read rules, so the rows
 * are the ones this viewer may read and nothing wider.
 *
 * Server side only. The token goes to the CMS in an `Authorization` header and nowhere else. The
 * read is never cached or stored, since the answer belongs to one account, and it carries the same
 * `X-Tenant` a public read does. Throws on any failure; it never falls back to a public read.
 */
export async function listAsViewer(
    config: PressConfig,
    type: string,
    token: string,
    opts: ViewerListOptions = {},
): Promise<Paged<PublicContent>> {
    const q = new URLSearchParams();
    q.set("contentType", type);
    q.set("page", String(opts.page ?? 1));
    q.set("pageSize", String(opts.pageSize ?? config.pageSizes.index));
    const search = (opts.search ?? "").trim().slice(0, MAX_VIEWER_SEARCH);
    if (search !== "") q.set("search", search);
    for (const [field, op, value] of (opts.filter ?? []).slice(0, MAX_VIEWER_FILTERS)) {
        if (value.length <= MAX_VIEWER_FILTER_VALUE) q.set(`filter[${field}][${op}]`, value);
    }
    const path = `/api/contents?${q}`;
    if (!cmsCarriesSecrets(config)) throw new CmsError(path, 0);
    const res = await fetch(`${cmsUrlFor(config)}${path}`, {
        headers: { ...(deliveryHeaders(config) as Record<string, string>), authorization: `Bearer ${token}` },
        cache: "no-store",
        signal: AbortSignal.timeout(config.cmsTimeoutMs),
        redirect: "error",
    });
    if (!res.ok) throw new CmsError(path, res.status);
    return (await res.json()) as Paged<PublicContent>;
}

/** One entry as the authenticated read returns it. Only what the CMS let this viewer read is in `data`. */
export interface ViewerEntry {
    id: string;
    contentType: string;
    data: Record<string, unknown>;
    /** Draft, Published and Archived come as 0, 1 and 2 unless the API names them. */
    status?: unknown;
    lifecycleState?: string | null;
}

/** Reads one entry as one viewer. The viewer's token is closed over, never passed around. */
export type ViewerEntryReader = (id: string) => Promise<ViewerEntry>;

/** An entry id as the CMS issues it. Anything else is not put in a URL. */
export const ENTRY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One entry through the authenticated read, `GET /api/contents/{id}`, with the viewer's own CMS
 * token (barakoPress #7). Same rules as `listAsViewer`: server only, never cached, the same
 * `X-Tenant`, and no fallback to a public read. Throws on any failure, a 403 and a 404 included.
 */
export async function readEntryAsViewer(config: PressConfig, id: string, token: string): Promise<ViewerEntry> {
    const path = `/api/contents/${ENTRY_ID.test(id) ? id : "invalid"}`;
    if (!ENTRY_ID.test(id) || !cmsCarriesSecrets(config)) throw new CmsError(path, 0);
    const res = await fetch(`${cmsUrlFor(config)}${path}`, {
        headers: { ...(deliveryHeaders(config) as Record<string, string>), authorization: `Bearer ${token}` },
        cache: "no-store",
        signal: AbortSignal.timeout(config.cmsTimeoutMs),
        redirect: "error",
    });
    if (!res.ok) throw new CmsError(path, res.status);
    const body = (await res.json()) as Partial<ViewerEntry>;
    if (typeof body.id !== "string" || typeof body.contentType !== "string" || !body.data || typeof body.data !== "object") {
        throw new CmsError(path, 502);
    }
    // An answer about another entry than the one asked for is not this entry's.
    if (body.id.toLowerCase() !== id.toLowerCase()) throw new CmsError(path, 502);
    return { id: body.id, contentType: body.contentType, data: body.data, status: body.status, lifecycleState: body.lifecycleState };
}

export type TransitionResult = "done" | "forbidden" | "missing" | "conflict" | "invalid" | "unavailable";

/**
 * Moves an entry through its workflow as one viewer: `PUT /api/contents/{id}/status` with
 * `{ transition, data }`, which is the CMS's own endpoint for a content type with a lifecycle. The
 * CMS checks that this account may make that transition. The answer is one of a fixed set, never
 * the CMS's text, since it ends up in a URL.
 */
export async function transitionAsViewer(
    config: PressConfig,
    id: string,
    transition: string,
    data: Record<string, unknown> | undefined,
    token: string,
): Promise<TransitionResult> {
    if (!ENTRY_ID.test(id) || transition === "" || !cmsCarriesSecrets(config)) return "invalid";
    let res: Response;
    try {
        res = await fetch(`${cmsUrlFor(config)}/api/contents/${id}/status`, {
            method: "PUT",
            headers: {
                ...(deliveryHeaders(config) as Record<string, string>),
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ transition, ...(data ? { data } : {}) }),
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
    } catch {
        return "unavailable";
    }
    if (res.ok) return "done";
    if (res.status === 401 || res.status === 403) return "forbidden";
    if (res.status === 404) return "missing";
    if (res.status === 409) return "conflict";
    if (res.status === 400 || res.status === 422) return "invalid";
    return "unavailable";
}

/*
 * `.` and `..` name no entry. Encoding does not keep them in the path: a URL parser resolves them,
 * typed or as `%2e`, and the read lands on another endpoint. So they are refused before a URL is built.
 */
function isDotSegment(slug: string): boolean {
    const plain = slug.replace(/%2e/gi, ".");
    return plain === "." || plain === "..";
}

export async function bySlug(
    config: PressConfig,
    type: string,
    slug: string,
): Promise<PublicContent | null> {
    if (isDotSegment(slug)) return null;
    try {
        return await get<PublicContent>(
            config,
            `/api/public/${encodeURIComponent(type)}/${encodeURIComponent(slug)}`,
            { type, slug },
        );
    } catch (e) {
        // A missing entry is a not-found page, not a broken site.
        if (e instanceof CmsError ? e.status === 404 : e instanceof Error && e.message.includes("404"))
            return null;
        throw e;
    }
}

/**
 * A draft, read with a preview token an editor minted from `POST /api/preview`.
 *
 * An invalid or expired token is not an error: the API falls back to published-only, so this
 * returns whatever is public, or null. That is the safe direction to fail in.
 */
export async function bySlugPreview(
    config: PressConfig,
    type: string,
    slug: string,
    token: string,
): Promise<PublicContent | null> {
    if (isDotSegment(slug)) return null;
    return getFresh<PublicContent>(
        config,
        `/api/public/${encodeURIComponent(type)}/${encodeURIComponent(slug)}?preview=${encodeURIComponent(token)}`,
    );
}

/**
 * The BarakoCMS.Pages body contracts this renderer reads. The module puts `contract` in every body and
 * moves it only on a breaking change, so a body outside this range is read as absent: no menu, no
 * page. A public site should not refuse to render because a menu shape moved.
 */
export const PAGES_CONTRACT = { min: 1, max: 3 } as const;

export function speaksPagesContract(contract: unknown): boolean {
    return (
        typeof contract === "number" &&
        Number.isInteger(contract) &&
        contract >= PAGES_CONTRACT.min &&
        contract <= PAGES_CONTRACT.max
    );
}

function warnContract(config: PressConfig, what: string, contract: unknown) {
    console.warn(
        `pages: ${what} for tenant "${pinnedTenant(config) ?? ""}" speaks contract ${String(contract)}, this renderer reads ${PAGES_CONTRACT.min} to ${PAGES_CONTRACT.max}`,
    );
}

/** What `GET /api/public/pages/resolve` answers. Everything past `contract` is checked by the caller. */
export interface ResolvedPage {
    contract: number;
    path: string;
    entry: PublicContent;
    breadcrumbs?: unknown;
}

/**
 * The published page at a site path, from the Pages module. Null when nothing is served there, when
 * the module is not installed (also a 404), or when the body speaks a contract this does not know.
 */
export async function pageAtPath(config: PressConfig, path: string): Promise<ResolvedPage | null> {
    try {
        const res = await get<ResolvedPage>(config, `/api/public/pages/resolve?${new URLSearchParams({ path })}`, {
            type: config.types.page,
        });
        if (!res || typeof res !== "object") return null;
        if (!speaksPagesContract(res.contract)) {
            warnContract(config, `the page at ${path}`, res.contract);
            return null;
        }
        // An entry without its data would throw in toPage, and that is a 500 for a body that is only malformed.
        const entry = res.entry as Partial<PublicContent> | null | undefined;
        return entry && typeof entry === "object" && entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
            ? res
            : null;
    } catch (e) {
        if (e instanceof CmsError && e.status === 404) return null;
        // Pages contract 3 (barakoCMS 5.2): a viewer token that is invalid, expired or another tenant's
        // answers 401 where it used to answer 200. That viewer cannot see the page, which is what a
        // visitor who is not signed in gets. Only when the token was really sent: get drops it for a CMS
        // it cannot reach safely, and a 401 to that anonymous read is a real failure.
        const tokenSent = Boolean(viewerReads.getStore()) && cmsCarriesSecrets(config);
        if (e instanceof CmsError && e.status === 401 && tokenSent) return null;
        throw e;
    }
}

/**
 * The menu tree from `GET /api/public/pages/navigation`, unchecked past its contract. Null when the
 * module is not installed or the body speaks a contract this does not know.
 */
export async function navigationTree(config: PressConfig): Promise<{ contract: number; items: unknown } | null> {
    try {
        const res = await get<{ contract: number; items: unknown }>(config, "/api/public/pages/navigation", {
            type: config.types.page,
        });
        if (!res || typeof res !== "object") return null;
        if (!speaksPagesContract(res.contract)) {
            warnContract(config, "navigation", res.contract);
            return null;
        }
        return res;
    } catch (e) {
        if (e instanceof CmsError && e.status === 404) return null;
        throw e;
    }
}

/** What `GET /api/public/redirects/resolve` answers, unchecked. Null when nothing moved (a 404). */
export async function redirectAt(
    config: PressConfig,
    path: string,
): Promise<{ fromPath?: unknown; toPath?: unknown; status?: unknown } | null> {
    try {
        return await get(config, `/api/public/redirects/resolve?${new URLSearchParams({ path })}`);
    } catch (e) {
        if (e instanceof CmsError && e.status === 404) return null;
        throw e;
    }
}

/**
 * What `GET /api/auth/providers?club={tenant}` answers: which social sign-ins the tenant offers,
 * unchecked (`{ google: true, github: false, ... }`). Read like any other tenant read: the tenant is
 * in the request, the cache key and the tag, and a kept answer stands in while the CMS is down. It
 * varies by the `club` query and nothing else, and that is in the path the cache keys on. A change
 * to a tenant's providers shows when the tenant's tag is next purged or the backstop runs out. A
 * failed read throws, so the caller decides what no answer means.
 */
export async function authProviders(config: PressConfig): Promise<Record<string, unknown> | null> {
    const tenant = pinnedTenant(config);
    const query = tenant ? `?${new URLSearchParams({ club: tenant })}` : "";
    const body = await get<unknown>(config, `/api/auth/providers${query}`);
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

export type ShareRedeemAnswer =
    | { kind: "valid"; expiresAt: number }
    | { kind: "invalid" }
    | { kind: "throttled" }
    | { kind: "failed" };

/** Who is redeeming, so barakoCMS can rate limit the visitor rather than the renderer's own address. */
export interface ShareRedeemCaller {
    /** `CMS_RENDERER_KEY`. barakoCMS trusts the visitor IP only when this matches its own. */
    rendererKey?: string;
    /** The visitor's IP address. Anything but exactly one IP literal is dropped. */
    visitorIp?: string;
}

/** One IPv4 or IPv6 literal, or null. A list, a port, a zone or anything else is not an address. */
export function singleIp(raw: string | null | undefined): string | null {
    const value = raw?.trim();
    if (!value || value.length > 45 || value.includes("%")) return null;
    return isIP(value) === 0 ? null : value;
}

/**
 * Redeems a site share link with barakoCMS: `POST /api/public/site/share-links/redeem`, 200 with
 * `{ expiresAt }` for a link that is valid now, 404 otherwise, 429 when throttled.
 *
 * One uncached request, never retried, since a retry would spend the caller's throttle allowance.
 * It is bounded by `cmsTimeoutMs` like every other CMS call: a visitor is waiting on the answer, and
 * a slow redemption is a failed one (barakoPress #51).
 * The key goes in the body, not the URL, so no access log records it. Nothing here logs it either.
 * A 200 whose expiry is missing, unreadable or already past counts as a failure: there is nothing
 * safe to sign. A redirect is refused rather than followed, because a 307 or 308 would send the key
 * on to wherever it points. The renderer key goes only over https, loopback or a host named in `CMS_TRUSTED_HTTP_HOSTS`, and is never logged.
 */
/** The headers a share link request carries: the tenant, and who is asking, on a channel that protects the key. */
function shareHeaders(config: PressConfig, cmsUrl: string, caller: ShareRedeemCaller, env: PressEnv): Record<string, string> {
    const sent: Record<string, string> = { ...(deliveryHeaders(config, env) as Record<string, string>), "content-type": "application/json" };
    // The caller's key keeps the rule `headers` applies to every read: only over https, loopback or a listed host.
    if (caller.rendererKey && carriesSecretsSafely(cmsUrl, env)) sent["X-Barako-Renderer-Key"] = caller.rendererKey;
    const visitorIp = singleIp(caller.visitorIp);
    if (visitorIp) sent["X-Barako-Visitor-IP"] = visitorIp;
    return sent;
}

export async function redeemShareLink(
    config: PressConfig,
    key: string,
    now: number = Date.now(),
    caller: ShareRedeemCaller = {},
): Promise<ShareRedeemAnswer> {
    const env = readEnv();
    const cmsUrl = cmsUrlFor(config, env);
    // The link key is in the body, so it goes only where the renderer key would. Otherwise nothing is
    // sent and the answer is the one a CMS that cannot be reached gets.
    if (!carriesSecretsSafely(cmsUrl, env)) return { kind: "failed" };
    const sent = shareHeaders(config, cmsUrl, caller, env);
    try {
        const res = await fetch(`${cmsUrl}/api/public/site/share-links/redeem`, {
            method: "POST",
            headers: sent,
            body: JSON.stringify({ key }),
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
        if (res.status === 404) return { kind: "invalid" };
        if (res.status === 429) return { kind: "throttled" };
        if (res.status !== 200) return { kind: "failed" };
        const body = (await res.json()) as { expiresAt?: unknown };
        const expiresAt = typeof body?.expiresAt === "string" ? Date.parse(body.expiresAt) : Number.NaN;
        return Number.isFinite(expiresAt) && expiresAt > now ? { kind: "valid", expiresAt } : { kind: "failed" };
    } catch {
        return { kind: "failed" };
    }
}

export type ShareOpenAnswer =
    | { kind: "site"; expiresAt: number }
    | { kind: "entry"; expiresAt: number; entry: PublicContent }
    | { kind: "page"; expiresAt: number; path: string; entry: PublicContent }
    /** `older` when the API answered without a delivery contract: one from before this route. */
    | { kind: "invalid"; older: boolean }
    | { kind: "throttled" }
    | { kind: "failed" };

/**
 * A path on the site, by the rule barakoCMS holds a page link's path to: a leading slash, and no
 * empty, `.` or `..` segment, backslash, `?`, `#`, `%`, whitespace, control or format character. Checked
 * again here because the visitor is sent there.
 */
export function isLinkPath(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0 || value.length > 2048 || !value.startsWith("/")) return false;
    if (value.includes("//")) return false;
    if (value.split("/").some((segment) => segment === "." || segment === "..")) return false;
    return !/[\\?#%\s\p{Cc}\p{Cf}]/u.test(value);
}

function deliveredEntry(v: unknown): PublicContent | null {
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const e = v as Partial<PublicContent>;
    if (typeof e.id !== "string" || !e.data || typeof e.data !== "object" || Array.isArray(e.data)) return null;
    return e as PublicContent;
}

/**
 * Opens a share link with barakoCMS 4.6: `POST /api/public/site/share-links/open`, 200 with
 * `{ scope, expiresAt, path, entry }` for a live link, 404 otherwise, 429 when throttled (#1089). A
 * link to the whole site answers `site`; a link to one entry answers it with the entry, whatever its
 * status; a link to a page answers the entry and the path it was made for.
 *
 * The same rules as `redeemShareLink`: one uncached request, never retried, bounded by
 * `cmsTimeoutMs`, the key in the body and never logged, a redirect refused. An API from before this
 * route answers 404 with no delivery contract header, which is told apart so the caller can redeem
 * the key the older way.
 */
export async function openShareLink(
    config: PressConfig,
    key: string,
    now: number = Date.now(),
    caller: ShareRedeemCaller = {},
): Promise<ShareOpenAnswer> {
    const env = readEnv();
    const cmsUrl = cmsUrlFor(config, env);
    // Same rule as `redeemShareLink`: no request, and the answer an unreachable CMS gets.
    if (!carriesSecretsSafely(cmsUrl, env)) return { kind: "failed" };
    try {
        const res = await fetch(`${cmsUrl}/api/public/site/share-links/open`, {
            method: "POST",
            headers: shareHeaders(config, cmsUrl, caller, env),
            body: JSON.stringify({ key }),
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(config.cmsTimeoutMs),
        });
        if (res.status === 404 || res.status === 405) {
            return { kind: "invalid", older: res.headers.get("x-delivery-contract-version") === null };
        }
        if (res.status === 429) return { kind: "throttled" };
        if (res.status !== 200) return { kind: "failed" };
        const body = (await res.json()) as { scope?: unknown; expiresAt?: unknown; path?: unknown; entry?: unknown };
        const expiresAt = typeof body?.expiresAt === "string" ? Date.parse(body.expiresAt) : Number.NaN;
        if (!Number.isFinite(expiresAt) || expiresAt <= now) return { kind: "failed" };
        if (body.scope === "site") return { kind: "site", expiresAt };
        const entry = deliveredEntry(body.entry);
        if (!entry) return { kind: "failed" };
        if (body.scope === "entry") return { kind: "entry", expiresAt, entry };
        if (body.scope === "page" && isLinkPath(body.path)) return { kind: "page", expiresAt, path: body.path, entry };
        return { kind: "failed" };
    } catch {
        return { kind: "failed" };
    }
}

/*
 * Semantic search, from the optional BarakoCMS.AI module.
 *
 * Optional is the whole design constraint. A CMS without the module answers 404 on this route, a
 * type that is not publicly deliverable answers 404, and a module installed but not enabled
 * answers 200 with an empty list, because it ships inert until `Ai:Enabled`. All three are normal
 * and none of them is an error, so this returns an empty list for every one of them rather than
 * throwing. A post page must not fail because a module the site never installed is not there.
 */
export interface SemanticHit {
    contentType: string;
    /** Nullable in the API. A hit with no slug is not linkable, so callers drop it. */
    slug?: string;
    title: string;
    /** Cosine similarity, rounded to 4 decimals by the API. Anything under 0.4 is already dropped. */
    score: number;
}

export interface SemanticResponse {
    results: SemanticHit[];
    count: number;
    query: string;
}

/** The API clamps this itself. It is repeated here so a caller asking for 50 sends a legal request. */
const MAX_SEMANTIC_LIMIT = 20;

export async function semantic(
    config: PressConfig,
    type: string,
    query: string,
    limit: number,
): Promise<SemanticHit[]> {
    const q = query.trim();
    // The API answers empty under two characters. Not spending a request to be told that.
    if (q.length < 2) return [];

    const params = new URLSearchParams({
        q,
        limit: String(Math.max(1, Math.min(limit, MAX_SEMANTIC_LIMIT))),
    });

    const path = `/api/public/${encodeURIComponent(type)}/semantic?${params}`;
    for (let attempt = 0; ; attempt++) {
        try {
            const res = await inSemanticSlot(() => get<SemanticResponse>(config, path, { type }));
            return Array.isArray(res.results) ? res.results : [];
        } catch (e) {
            // One more try, and only for the refusal that means "too many at once". The wait is outside
            // the slot, so a search that is waiting does not keep another one out.
            if (attempt === 0 && e instanceof CmsError && e.status === 429) {
                await pause(retryWaitMs(e.retryAfter));
                continue;
            }
            dropped(type, e);
            return [];
        }
    }
}

/*
 * How `semantic` treats a CMS that is busy.
 *
 * A static build or a revalidation burst renders many posts at once, and each one asks for its related
 * band. A CMS that limits searches in flight answers the extra ones 429 with `Retry-After`, and one
 * that ran a search past its time limit answers 503 with a long `Retry-After`. So at most
 * SEMANTIC_MAX_IN_FLIGHT searches are sent at a time from one process, a 429 is tried once more after
 * the wait it names (capped, since a visitor or a build is waiting on this page), and a 503 is not
 * waited out: 30 seconds inside a render is worse than a page without the band.
 */
const SEMANTIC_MAX_IN_FLIGHT = 4;
/** Used when a 429 carries no readable `Retry-After`. */
const SEMANTIC_RETRY_DEFAULT_MS = 1000;
/** The longest a render waits before the one retry, whatever the header asks for. */
const SEMANTIC_RETRY_MAX_MS = 2000;

let semanticInFlight = 0;
const semanticQueue: Array<() => void> = [];

/**
 * Runs `fn` when fewer than SEMANTIC_MAX_IN_FLIGHT searches are running, in the order asked. A finished
 * or failed `fn` hands its slot straight to the next in line, so a slot is never lost to a rejection.
 * Nothing is awaited while a slot is held except `fn` itself, so slots cannot wait on each other.
 */
async function inSemanticSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (semanticInFlight < SEMANTIC_MAX_IN_FLIGHT) semanticInFlight++;
    else await new Promise<void>((resolve) => semanticQueue.push(resolve));
    try {
        return await fn();
    } finally {
        const next = semanticQueue.shift();
        if (next) next();
        else semanticInFlight--;
    }
}

/** `Retry-After` in its seconds form, in milliseconds and capped. A date, a negative or anything else is the default. */
function retryWaitMs(header: string | undefined): number {
    const raw = header?.trim() ?? "";
    if (!/^\d+$/.test(raw)) return SEMANTIC_RETRY_DEFAULT_MS;
    return Math.min(Number(raw) * 1000, SEMANTIC_RETRY_MAX_MS);
}

function pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One line when a band is left empty for a reason other than "there is nothing to show". A 404 is the
 * module or the type not being there, which is normal, and Next's own control flow errors are not
 * failures. The query is never written, and neither is an error's message, since a `CmsError` message
 * carries the request path and with it the query.
 */
function dropped(type: string, e: unknown): void {
    if (e instanceof CmsError && e.status === 404) return;
    if (e && typeof e === "object" && "digest" in e) return;
    const why = e instanceof CmsError ? `answered ${e.status}` : "got no usable answer";
    console.warn(`cms: semantic search for type "${type}" ${why}, leaving the related band empty`);
}

/*
 * Full text search, from `GET /api/public/{type}/search`.
 *
 * The same shape as `semantic` and for the same reason: a type that is not publicly deliverable
 * answers 404, and a search box is part of a page rather than the page itself. So every failure is an
 * empty list. Unlike `semantic` this needs no module: it is in the core API, matching only over the
 * fields a type publishes, which is why a draft or a sensitive entry can never come back.
 */
export interface SearchResponse {
    results: PublicContent[];
    count: number;
    query: string;
}

/** The API clamps this itself. Repeated here so a caller asking for 500 sends a legal request. */
const MAX_SEARCH_LIMIT = 50;

export async function search(
    config: PressConfig,
    type: string,
    query: string,
    limit: number,
): Promise<PublicContent[]> {
    const q = query.trim();
    // The API answers empty under two characters. Not spending a request to be told that.
    if (q.length < 2) return [];

    const params = new URLSearchParams({ q, limit: String(Math.max(1, Math.min(limit, MAX_SEARCH_LIMIT))) });
    try {
        const res = await get<SearchResponse>(config, `/api/public/${encodeURIComponent(type)}/search?${params}`, { type });
        return Array.isArray(res.results) ? res.results : [];
    } catch {
        return [];
    }
}
