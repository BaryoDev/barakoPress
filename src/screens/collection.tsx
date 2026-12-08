import { Fragment, type ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import {
    AUTHOR_COLLECTION,
    CATEGORY_COLLECTION,
    POST_COLLECTION,
    indexCopy,
    type CollectionConfig,
    type PressConfig,
} from "../config.js";
import { formatDate, getPageAtPath, pageAudience, type Post, type Ref } from "../cms.js";
import {
    collectionOf,
    getItem,
    getItemPreview,
    itemPath,
    listCollection,
    listReferencing,
    referencedBy,
    defaultByline,
    refsOf,
    searchCollection,
    type Item,
} from "../collections.js";
import { collectionTree, itemHeadings, treeNeighbours, treeSearchIndex, type CollectionTreeResult } from "../tree.js";
import { ArticleView, type ArticleRelated, type BodyPiece } from "./article-view.js";
import { EditLink, SearchBox, TreeAside, TreePager, TreeRail, TreeShell, treeVariant } from "./tree.js";
import { CmsError } from "../delivery.js";
import { listRelatedItems } from "../related.js";
import { readingMinutes } from "../reading-time.js";
import { Asset, renderProse } from "../assets.js";
import { shareImageUrl } from "../media.js";
import { generatedPostShareImages } from "../post-share-image.js";
import { IconGlyph } from "../blocks/primitives.js";
import { siteConfig, type SiteParams } from "../site.js";
import { BLOCK_PROSE_CLASS } from "../blocks/built-in.js";
import { BlockList } from "../blocks/render.js";
import { itemScope } from "../blocks/bind.js";
import { createBlockRegistry, registryFor } from "../blocks/registry.js";
import type { BlockRegistry, ResolvedBlock } from "../blocks/schema.js";
import { splitBody } from "../blocks/body.js";
import { proseCss } from "../theme.js";
import { MAX_QUERY } from "../blocks/search-attrs.js";
import { pageBlocks, type SearchParams } from "./page-blocks.js";
import { StructuredData } from "../structured-data.js";

/*
 * The collection screens: an index, a detail page, their metadata and static params, and the card and
 * item view they are drawn with.
 *
 * The blog factories are these with the blog's collections, so the markup here is the markup the blog
 * always had, class based against `barakopress/styles.css`. test/blog-wrappers.golden.json holds what
 * the blog rendered before this file existed, and the wrappers are checked against it byte for byte.
 */

export type CardProps = { config: PressConfig; featured?: boolean } & (
    | { item: Item; post?: undefined }
    | { post: Post; item?: undefined }
);

/** A post read by `listPosts`, as an item of the post collection, so one card renders both. */
export function itemFromPost(config: PressConfig, post: Post): Item {
    const refs: Record<string, Ref | undefined> = {};
    for (const [field, ref] of Object.entries(collectionOf(config, POST_COLLECTION)?.references ?? {})) {
        if (ref.collection === AUTHOR_COLLECTION) refs[field] = post.author;
        if (ref.collection === CATEGORY_COLLECTION) refs[field] = post.category;
    }
    return {
        id: post.id,
        collection: POST_COLLECTION,
        slug: post.slug,
        title: post.title,
        summary: post.excerpt,
        body: post.body,
        date: post.publishedAt,
        image: post.coverImage,
        imageAlt: post.coverImageAlt,
        featured: post.featured,
        tags: post.tags,
        refs,
        seo: post.seo,
        content: { id: post.id, slug: post.slug, data: {} },
    };
}

/*
 * The option an item holds, as the site shows it (#52): the tone as a dot, the icon beside it, and
 * the style's own word in place of the option's value. A tenant that set only a colour gets the dot
 * and the value, which is what this drew before styles existed.
 */
function OptionLine({ config, item }: { config: PressConfig; item: Item }) {
    const style = item.style;
    return (
        <p className="meta" data-option={item.option}>
            {item.color && (
                <span
                    aria-hidden
                    style={{
                        display: "inline-block",
                        width: "10px",
                        height: "10px",
                        marginRight: "8px",
                        borderRadius: "50%",
                        background: item.color,
                    }}
                />
            )}
            {style?.icon && (
                <span style={{ marginRight: "6px" }}>
                    <IconGlyph name={style.icon} size={config.theme.text.small} color={item.color ?? "currentColor"} />
                </span>
            )}
            {style?.label ?? item.option}
        </p>
    );
}

/**
 * One item in a list. Takes an `item` from `listCollection`, or a `post` from `listPosts` as it always
 * did. Every link comes from the collection's route and its references' routes.
 */
export function Card(props: CardProps) {
    const { config, featured = false } = props;
    const item = props.item ?? itemFromPost(config, props.post);
    const col = collectionOf(config, item.collection);
    const byline = defaultByline(config, col, item);
    // Every reference of a field that holds a list, and a target with no slug has no page to link.
    const links = Object.entries(col?.references ?? {}).flatMap(([field, ref]) => {
        const route = collectionOf(config, ref.collection)?.route;
        if (!route) return [];
        return refsOf(item, field).flatMap((target, at) =>
            target.slug
                ? [{ field: at === 0 ? field : `${field}.${at}`, label: at === 0 ? ref.label : undefined, href: `${route}/${target.slug}`, name: target.name }]
                : [],
        );
    });

    return (
        <article
            className={featured ? "card featured-card" : "card"}
            style={item.color ? { borderLeft: `4px solid ${item.color}` } : undefined}
        >
            {featured && <span className="chip">{config.labels.featured}</span>}
            <h2>{col?.route !== undefined && item.slug ? <Link href={itemPath(config, item.collection, item) ?? `${col.route}/${item.slug}`}>{item.title}</Link> : item.title}</h2>
            <p className="meta">
                {item.date && <time dateTime={item.date}>{formatDate(config, item.date)}</time>}
                {byline && ` ${byline.label} ${byline.name}`}
                {links.map((l) => (
                    <Fragment key={l.field}>
                        {l.label ? ` ${l.label} ` : " "}
                        <Link href={l.href}>{l.name}</Link>
                    </Fragment>
                ))}
            </p>
            {item.option && <OptionLine config={config} item={item} />}
            {item.summary && <p className="excerpt">{item.summary}</p>}
            {item.tags.length > 0 && (
                <p className="tags">
                    {item.tags.map((t) => (
                        <span key={t} className="tag">
                            {t}
                        </span>
                    ))}
                </p>
            )}
        </article>
    );
}

export interface ItemViewProps {
    config: PressConfig;
    item: Item;
    /** Items of another collection that reference this one, listed under it. */
    related?: { collection: string; items: Item[] };
    /** True when the item is a draft read with a preview token. */
    preview?: boolean;
    backHref?: string;
    /**
     * The collection's tree, when it is one, already read. Passed in rather than fetched here so this
     * stays a component a test can render and a consumer can call with what it already has.
     */
    tree?: CollectionTreeResult;
    /**
     * The body, in pieces, when it places blocks of the entry between its paragraphs. A view that draws
     * the body through `ArticleView` hands it on as `bodyPieces`. Unset when the body names none.
     */
    bodyPieces?: BodyPiece[];
}

/*
 * A detail page, in whichever layout the collection asked for, inside whatever chrome it needs.
 *
 * "article" is the reading column the blog has always drawn, which is now what any long-form
 * collection gets (#75). "list", the default, is the shell markup every collection has had. A tree
 * collection then gets a sidebar, a switcher and a search box beside it and previous, next and an
 * edit link under it, whichever layout it chose (#23).
 */
export function ItemView(props: ItemViewProps) {
    const { config, item, tree } = props;
    const col = collectionOf(config, item.collection);
    const body = col?.layout === "article" ? <ItemArticle {...props} /> : <ItemList {...props} />;
    if (!col?.tree || !tree) return body;

    const { previous, next } = treeNeighbours(tree.order, item.slug);
    const variant = treeVariant(config, item.collection);
    return (
        <TreeShell
            config={config}
            variant={variant.sidebar}
            rail={variant.rail ? <TreeRail config={config} headings={itemHeadings(item)} /> : undefined}
            aside={
                <TreeAside
                    config={config}
                    collection={item.collection}
                    tree={tree}
                    current={item.slug}
                    product={item.product}
                    /* Only where the site named a route that reads the query, or where the box
                       answers in the page. A box submitting somewhere that ignores `q` is a control
                       that looks like it works. */
                    search={
                        (col.tree.searchPath || col.tree.searchIndex) && (
                            <SearchBox
                                config={config}
                                action={col.tree.searchPath}
                                param="q"
                                index={col.tree.searchIndex ? treeSearchIndex(tree) : undefined}
                                variant={col.tree.variant?.search}
                                icon={col.tree.icons?.search}
                                id={`bp-search-${item.collection}`}
                            />
                        )
                    }
                />
            }
        >
            {body}
            <TreePager config={config} collection={item.collection} previous={previous} next={next} />
            <EditLink config={config} item={item} />
        </TreeShell>
    );
}

/** The item as a card in the band under an article: its own route unless another collection owns it. */
function asBandCard(config: PressConfig, item: Item): ArticleRelated {
    const path = itemPath(config, item.collection, item);
    return {
        slug: item.slug,
        title: item.title,
        ...(path !== undefined ? { href: path } : {}),
        ...(item.date ? { date: item.date } : {}),
        ...(item.summary ? { summary: item.summary } : {}),
    };
}

function ItemArticle({ config, item, related, preview, bodyPieces }: ItemViewProps) {
    return (
        <ArticleView
            config={config}
            item={item}
            preview={preview}
            {...(bodyPieces ? { bodyPieces } : {})}
            related={(related?.items ?? []).filter((i) => i.slug).map((i) => asBandCard(config, i))}
        />
    );
}

function ItemList({ config, item, related, backHref = "/" }: ItemViewProps) {
    const noun = related ? collectionOf(config, related.collection)?.noun : undefined;
    const count = related?.items.length ?? 0;
    // Worked out from the body rather than typed, so there is no field to keep in step with the prose.
    const col = collectionOf(config, item.collection);
    const minutes = col?.readingTime && item.body ? readingMinutes(item.body) : undefined;
    return (
        <div className="shell">
            <p className="meta">
                <Link href={backHref}>{config.labels.back}</Link>
            </p>
            {item.photo && (
                <Asset
                    src={item.photo}
                    alt={item.title}
                    theme={config.theme}
                    style={{ width: "120px", height: "120px", objectFit: "cover", borderRadius: config.theme.radii.pill }}
                />
            )}
            <h1>{item.title}</h1>
            {minutes !== undefined && (
                <p className="meta">
                    {minutes} {config.labels.minRead}
                </p>
            )}
            {item.option && <OptionLine config={config} item={item} />}
            {item.image && (
                <Asset
                    src={item.image}
                    alt={item.imageAlt ?? ""}
                    width={item.imageWidth}
                    height={item.imageHeight}
                    theme={config.theme}
                    style={{ width: "100%", borderRadius: config.theme.radii.panel }}
                />
            )}
            {item.summary && <p className="excerpt">{item.summary}</p>}

            {item.body && (
                <div className="prose" dangerouslySetInnerHTML={{ __html: renderProse(item.body, config.theme) }} />
            )}

            {item.url && (
                <p className="meta">
                    <a href={item.url} rel="noopener noreferrer">
                        {item.urlLabel ?? item.url}
                    </a>
                </p>
            )}

            {related && (
                <>
                    <h2 style={{ marginTop: "2.5rem" }}>
                        {count} {noun ? (count === 1 ? noun[0] : noun[1]) : related.collection}
                    </h2>
                    {related.items.map((i) => (
                        <Card key={i.id} config={config} item={i} />
                    ))}
                </>
            )}
        </div>
    );
}

export interface CollectionIndexOptions {
    /** Only items holding these values. See `listCollection`. */
    filter?: Record<string, string>;
    /** The heading. The collection's `label`, or the site's name and tagline, when unset. */
    heading?: string;
    /**
     * Answer `?q=` by listing what the API's search matched instead of the index.
     *
     * Off unless asked for, because reading the query makes the route dynamic and `output: "export"`
     * refuses a build outright over it. The same trade as preview, made in the consumer's own file.
     */
    search?: boolean;
    /** The blocks the collection's `indexPage` renders with. The built-in ones when unset. */
    blocks?: BlockRegistry;
}

/** The most rows a search on an index lists. The API caps its own side at fifty. */
const SEARCH_LIMIT = 20;

/** An index, rendered for an already resolved config. A catch-all serving a collection calls this. */
export async function CollectionIndexView({
    config,
    collection,
    filter,
    heading,
    query,
    blocks,
}: { config: PressConfig; collection: string; query?: string } & CollectionIndexOptions) {
    const col = collectionOf(config, collection);
    if (!col) notFound();
    const copy = indexCopy(col);
    const typed = (query ?? "").trim().slice(0, MAX_QUERY);
    let items: Item[] = [];
    let failure = false;

    // Bound only where the route asked for search, the same as the results below: `query` is
    // undefined on an index that never read its search params, and it stays unbound there.
    const led = col.indexPage
        ? await indexLead(config, col.indexPage, blocks, collection, query === undefined ? undefined : Promise.resolve({ q: typed }))
        : { node: null, grouped: false };
    const lead = led.node;
    // A grouped search block on the index page is the answer to the query, matching page titles in the
    // page. Running the API's body search for the list below as well would give two answers.
    const listSearch = typed !== "" && !led.grouped;

    try {
        ({ items } = listSearch
            ? { items: await searchCollection(config, collection, typed, SEARCH_LIMIT) }
            : await listCollection(config, collection, { filter }));
    } catch (e) {
        if (e && typeof e === "object" && "digest" in e) throw e;
        // The type is not there, or not publicly deliverable, so nothing lives at this route.
        if (e instanceof CmsError && e.status === 404) notFound();
        // An unreachable CMS is the likeliest thing to be wrong, so it gets a readable page rather than
        // a stack trace. This render is not cached, so the next request retries.
        //
        // The reason goes to the log. Without this the operator has the visitor's sentence and
        // nothing else, which is how a deployment that answered 200 with an empty index looked like
        // a CMS with no posts in it for a day.
        console.warn(`collection: ${collection} could not be read (${e instanceof Error ? e.message : String(e)})`);
        failure = true;
    }

    // A search answers with what matched, in the order the API ranked it. Lifting a featured row to
    // the top there would put a worse match above a better one.
    const featured = listSearch ? [] : items.filter((i) => i.featured);
    const rest = listSearch ? items : items.filter((i) => !i.featured);
    const title = heading ?? copy.heading ?? col.label;
    const lede = copy.lede ?? (title === undefined ? config.site.tagline : undefined);
    const shell = (
        <div className="shell">
            <header className="masthead">
                {copy.eyebrow && <p className="eyebrow">{copy.eyebrow}</p>}
                <h1>{title ?? config.site.name}</h1>
                {lede && <p className="tagline">{lede}</p>}
            </header>

            {failure &&
                (copy.unavailable ? (
                    <div className="notice error">
                        <p>{copy.unavailable}</p>
                    </div>
                ) : (
                    <div className="notice error">
                        <p>
                            <strong>{config.labels.failed}</strong>
                        </p>
                        <p>{config.labels.failedNote}</p>
                    </div>
                ))}

            {!failure &&
                items.length === 0 &&
                (!listSearch && copy.empty ? (
                    <div className="notice">
                        <p>{copy.empty}</p>
                    </div>
                ) : (
                    <div className="notice">
                        <p>
                            <strong>{listSearch ? config.labels.searchEmpty : config.labels.empty}</strong>
                        </p>
                        {!listSearch && <p>{config.labels.emptyNote}</p>}
                    </div>
                ))}

            {featured.map((i) => (
                <Card key={i.id} config={config} item={i} featured />
            ))}
            {rest.map((i) => (
                <Card key={i.id} config={config} item={i} />
            ))}
        </div>
    );
    const list = lead ? (
        <>
            {lead}
            {shell}
        </>
    ) : (
        shell
    );

    if (!col.tree) return list;
    // This route answers `?q=` when it was given one, so the box may point here; otherwise wherever
    // the tree says search lives, and nowhere at all when it says nothing.
    const searchAt = query !== undefined ? col.route : col.tree.searchPath;
    const tree = await collectionTree(config, collection);
    return (
        <TreeShell
            config={config}
            variant={treeVariant(config, collection).sidebar}
            aside={
                <TreeAside
                    config={config}
                    collection={collection}
                    tree={tree}
                    /* This index reads the query only when its route file said so, so the box is
                       drawn only then, or where the tree names somewhere else that does, or where
                       the box answers in the page. */
                    search={
                        (searchAt !== undefined || col.tree.searchIndex) && (
                            <SearchBox
                                config={config}
                                action={searchAt}
                                param="q"
                                query={query}
                                index={col.tree.searchIndex ? treeSearchIndex(tree) : undefined}
                                variant={col.tree.variant?.search}
                                icon={col.tree.icons?.search}
                                id={`bp-search-${collection}`}
                            />
                        )
                    }
                />
            }
        >
            {list}
        </TreeShell>
    );
}

/*
 * The blocks of the page a collection names as its `indexPage`, drawn above the list. A page that
 * is missing or cannot be read leaves the index as it would be without one, the way a region falls
 * back to the built-in chrome.
 */
async function indexLead(
    config: PressConfig,
    path: string,
    blocks: BlockRegistry | undefined,
    collection: string,
    searchParams?: SearchParams,
): Promise<{ node: ReactNode; grouped: boolean }> {
    let page;
    try {
        page = await getPageAtPath(config, path);
    } catch (e) {
        if (e && typeof e === "object" && "digest" in e) throw e;
        console.warn(`collection: the index page at ${path} could not be read (${e instanceof Error ? e.message : String(e)})`);
        return { node: null, grouped: false };
    }
    if (!page || pageAudience(config, page, path).length > 0) return { node: null, grouped: false };
    const resolved = await pageBlocks(config, page, registryFor(config, blocks ?? createBlockRegistry(config, [], { presets: [] })), {
        scope: "index",
        ...(searchParams ? { searchParams } : {}),
    });
    if (resolved.length === 0) return { node: null, grouped: false };
    const grouped = resolved.some(
        (b) => b.definition.type === "search" && b.props.groupBy === "product" && b.props.collection === collection,
    );
    return {
        grouped,
        node: (
            <>
                <style dangerouslySetInnerHTML={{ __html: proseCss(config.theme, BLOCK_PROSE_CLASS) }} />
                <BlockList blocks={resolved} theme={config.theme} />
            </>
        ),
    };
}

/*
 * The blocks an entry carries in the field its collection names as `blocksField`, resolved. A field
 * that is absent or not a list of blocks gives none. Read once per page: the entry's body may place
 * some of them between its paragraphs and the rest follow the view.
 */
async function entryBlocks(
    config: PressConfig,
    col: CollectionConfig,
    item: Item,
    blocks: BlockRegistry | undefined,
    perViewer?: boolean,
): Promise<{ list: ResolvedBlock[]; shared: Set<string> }> {
    const shared = new Set<string>();
    if (!col.blocksField) return { list: [], shared };
    const list = await resolveEntryBlocks(config, item, item.content.data[col.blocksField], blocks, "detail", perViewer, shared);
    return { list, shared };
}

/*
 * `item` is the entry, the scope a `repeat` row gets, so `{{item.Name}}` and a whole-value
 * `{{item.Tags}}` read it. The blocksField blocks bind it too.
 */
async function resolveEntryBlocks(
    config: PressConfig,
    item: Item,
    list: unknown,
    blocks: BlockRegistry | undefined,
    scope: string,
    perViewer = false,
    sharedIds?: Set<string>,
    refusal?: { refused: boolean },
): Promise<ResolvedBlock[]> {
    const page = { id: item.content.id, slug: item.slug, title: item.title, body: "", blocks: list };
    return pageBlocks(config, page, registryFor(config, blocks ?? createBlockRegistry(config, [], { presets: [] })), {
        scope,
        perViewer,
        item: itemScope(config, item),
        ...(sharedIds ? { sharedIds } : {}),
        ...(refusal ? { refusal } : {}),
    });
}

/** Resolved blocks as a list under the view's prose styles, or nothing when there are none. */
function drawBlocks(config: PressConfig, resolved: ResolvedBlock[]): ReactNode {
    if (resolved.length === 0) return null;
    return (
        <>
            <style dangerouslySetInnerHTML={{ __html: proseCss(config.theme, BLOCK_PROSE_CLASS) }} />
            <BlockList blocks={resolved} theme={config.theme} />
        </>
    );
}

async function drawEntryBlocks(
    config: PressConfig,
    item: Item,
    list: unknown,
    blocks: BlockRegistry | undefined,
    scope: string,
    perViewer = false,
): Promise<ReactNode> {
    const refusal = { refused: false };
    const resolved = await resolveEntryBlocks(config, item, list, blocks, scope, perViewer, undefined, refusal);
    /*
     * A layout whose blocks were all refused to this viewer is still the author's layout: it draws
     * nothing, and the entry's own view does not take its place. A list that never had a block to
     * draw is not that, and still gives way to the built-in view.
     */
    if (resolved.length === 0 && refusal.refused) return <></>;
    return drawBlocks(config, resolved);
}

/*
 * What a body that names blocks becomes: its pieces for the view, and the blocks the body did not
 * place, for after it. The blocks come from the list `entryBlocks` already resolved, so this reads
 * nothing, and they went through the same viewer rules as the ones drawn after the view. Where the
 * output is shared, a block the viewer may not see is not in the list, so its marker finds nothing
 * and is said like any unknown id. Where it is per viewer, a gated block the viewer may not see is
 * taken out of the list when the blocks are bound, so its marker is the same as one naming nothing,
 * and its fallback, if it has one, is drawn after the view with no id. A body with no marker line,
 * or none the split took out, is not touched.
 *
 * A placed block sits in a wrapper with the theme's `lg` space above and below. The prose styles
 * give a paragraph a top margin and nothing under it, and zero the first child, so without one the
 * block would touch the paragraph above and the paragraph below would start flush against it. `lg`
 * is what separates two blocks of one list.
 */
function placeBlocks(
    config: PressConfig,
    item: Item,
    own: ResolvedBlock[],
    shared: ReadonlySet<string>,
): { pieces?: BodyPiece[]; rest: ResolvedBlock[] } {
    if (!item.body.includes("{{block:")) return { rest: own };
    const named = new Map<string, ResolvedBlock[]>();
    for (const block of own) {
        if (block.id === undefined) continue;
        const group = named.get(block.id);
        if (group) group.push(block);
        else named.set(block.id, [block]);
    }
    const split = splitBody(item.body, new Set(named.keys()), { shared });
    if (!split.changed) return { rest: own };

    let styled = false;
    const pieces: BodyPiece[] = split.pieces.map((piece) => {
        if ("prose" in piece) return piece;
        const list = (
            <div style={{ margin: `${config.theme.space.lg} 0` }}>
                <BlockList blocks={named.get(piece.block)!} theme={config.theme} />
            </div>
        );
        if (styled) return { node: list };
        styled = true;
        return {
            node: (
                <>
                    <style dangerouslySetInnerHTML={{ __html: proseCss(config.theme, BLOCK_PROSE_CLASS) }} />
                    {list}
                </>
            ),
        };
    });
    return { pieces, rest: own.filter((block) => block.id === undefined || !split.used.has(block.id)) };
}

/*
 * A factory rather than a component, because a Next route is a file and a package cannot write files
 * into someone else's app. The consumer's app/doctors/page.tsx is:
 *
 *     export default createCollectionIndex(config, "doctors");
 *     export const revalidate = 300;
 */
export function createCollectionIndex(base: PressConfig, collection: string, options: CollectionIndexOptions = {}) {
    let blocks = options.blocks;
    return async function CollectionIndex({
        params,
        searchParams,
    }: { params?: SiteParams; searchParams?: Promise<{ q?: string }> } = {}) {
        const config = await siteConfig(base, params);
        /*
         * Awaited only when the route file asked for search, because awaiting it is what makes the
         * route dynamic and `output: "export"` refuses a build over it (#55). An index with no search
         * never touches it and prerenders exactly as it did.
         */
        const asked = options.search && searchParams ? (await searchParams).q : undefined;
        // Repeated `?q=` arrives as an array, which nothing downstream can trim. Search was not asked
        // for in a shape this answers, so the index lists.
        const query = typeof asked === "string" ? asked : options.search ? "" : undefined;
        // Built once, on the first index that has a page to draw, and kept.
        if (collectionOf(config, collection)?.indexPage) blocks ??= createBlockRegistry(base);
        return CollectionIndexView({ config, collection, ...options, query, blocks });
    };
}

export interface CollectionDetailOptions {
    /**
     * Read `?preview=TOKEN` for a draft, uncached. Reading searchParams makes the route dynamic, which a
     * site built with `output: "export"` refuses, so it is off unless asked for.
     */
    preview?: boolean;
    /**
     * The items listed under this one: a collection and the reference field on it that points here.
     * Unset, the collection's own `related` setting decides; false, none.
     */
    related?: { collection: string; via: string } | false;
    backHref?: string;
    /** The product segment of a `route/product/slug` path. The item's own product must match it. */
    product?: string;
    /** The blocks an entry's `blocksField` renders with. The built-in ones when unset. */
    blocks?: BlockRegistry;
    /** Render blocks marked `perViewer`. Only true where the output is never cached. */
    perViewer?: boolean;
    /**
     * Whether the entry's body may place blocks of the entry's `blocksField` between its paragraphs, on
     * a line that is exactly `{{block:ID}}`.
     *
     * Set it on a `view` of your own only if that view draws `bodyPieces` in place of `item.body`, for
     * example by passing them to `ArticleView`. A block the body places is left out of the blocks drawn
     * after the view, so a view that sets this and does not draw the pieces loses the block, and the
     * marker stays in its prose. The engine cannot tell. Unset, a `view` of your own gets no pieces.
     *
     * The built-in view places blocks in a collection whose `layout` is "article", unless this is false.
     * It ignores `true` on any other layout, because it draws no pieces there and would lose the block.
     * The blog's post page sets it.
     */
    bodyBlocks?: boolean;
    /** Renders the page in place of `ItemView`. It gets no related items unless `related` names them. */
    view?: (props: ItemViewProps) => ReactNode | Promise<ReactNode>;
}

/*
 * What goes under an item, in the order the decisions were made.
 *
 * A route file naming `related` wins, because it is the consumer's own file. A custom view gets
 * nothing unless it named it, which is what `createBlogPost` relies on. Then the collection's own
 * setting: "semantic" asks the CMS for its nearest neighbours, false lists nothing, and anything else
 * is the first collection referencing this one, which is what every collection did before the setting
 * existed. An empty semantic list is no band at all rather than a heading over nothing, the same as
 * the post page, since a site with no AI module gets one every time.
 */
async function relatedFor(
    config: PressConfig,
    collection: string,
    col: CollectionConfig,
    item: Item,
    options: CollectionDetailOptions,
): Promise<{ collection: string; items: Item[] } | undefined> {
    const byReference = async (link: { collection: string; via: string } | undefined) =>
        link ? { collection: link.collection, items: await listReferencing(config, link.collection, item.id, link.via) } : undefined;

    if (options.related !== undefined) return byReference(options.related || undefined);
    if (options.view) return undefined;
    if (col.related === "semantic") {
        const items = await listRelatedItems(config, collection, item);
        return items.length > 0 ? { collection, items } : undefined;
    }
    if (col.related === false) return undefined;
    return byReference(referencedBy(config, collection));
}

/** A detail page, rendered for an already resolved config. A catch-all serving a collection calls this. */
export async function renderCollectionDetail(
    config: PressConfig,
    collection: string,
    slug: string,
    options: CollectionDetailOptions = {},
    previewToken?: string,
): Promise<ReactNode> {
    const col = collectionOf(config, collection);
    if (!col) notFound();
    const item = previewToken
        ? await getItemPreview(config, collection, slug, previewToken, options.product)
        : await getItem(config, collection, slug, options.product);
    if (!item) notFound();

    const view = options.view ?? ItemView;
    // Blocks that all fail to resolve leave the entry with the built-in view rather than a blank page.
    // Blocks that a gate refused this viewer are not that: the layout stays and draws nothing.
    const layout = col.detailBlocks && !options.view
        ? await drawEntryBlocks(config, item, col.detailBlocks, options.blocks, "detail-layout", options.perViewer)
        : null;
    /*
     * Read only when the built-in view draws. The tree is read for the product this page belongs to,
     * so a manual covering four products draws the sidebar of the one being read and spends its read
     * budget there. A collection that is not a tree reads nothing.
     */
    const related = layout ? undefined : await relatedFor(config, collection, col, item, options);
    const tree = !layout && col.tree ? await collectionTree(config, collection, { product: item.product }) : undefined;
    const { list: own, shared } = await entryBlocks(config, col, item, options.blocks, options.perViewer);
    /*
     * A collection with no `blocksField` has no blocks to place, so its body is left alone and a marker
     * line in it stays text. A layout of blocks does not draw the body, so there is nowhere to place one.
     * The built-in view draws pieces only in the article layout, so `bodyBlocks` cannot turn them on
     * for a list or a tree drawn as a list, where the block would be taken out of the list and drawn
     * nowhere. A view of your own gets them only when it says it draws them.
     */
    const builtIn = view === ItemView;
    const wants = builtIn ? col.layout === "article" && options.bodyBlocks !== false : options.bodyBlocks === true;
    const placed = Boolean(col.blocksField) && !layout && wants ? placeBlocks(config, item, own, shared) : { rest: own };
    return (
        <>
            <StructuredData config={config} content={item.content} />
            {layout ??
                (await view({
                    config,
                    item,
                    related,
                    tree,
                    preview: Boolean(previewToken),
                    backHref: options.backHref,
                    ...(placed.pieces ? { bodyPieces: placed.pieces } : {}),
                }))}
            {drawBlocks(config, placed.rest)}
        </>
    );
}

type DetailParams = { params: Promise<{ slug: string; product?: string; site?: string }>; searchParams?: Promise<{ preview?: string }> };

export function createCollectionDetail(base: PressConfig, collection: string, options: CollectionDetailOptions = {}) {
    let blocks = options.blocks;
    return async function CollectionDetail({ params, searchParams }: DetailParams) {
        const config = await siteConfig(base, params);
        const { slug, product } = await params;
        /*
         * A token routes to the uncached read, so a draft never enters the shared cache. Awaiting
         * `searchParams` is also what keeps this route out of the render cache, which is why the
         * route file that wants preview is the one that leaves `generateStaticParams` out (#55).
         */
        const token = options.preview && searchParams ? (await searchParams).preview : undefined;
        const col = collectionOf(config, collection);
        if (col?.blocksField || col?.detailBlocks) blocks ??= createBlockRegistry(base);
        return renderCollectionDetail(config, collection, slug, { ...options, product: options.product ?? product, blocks }, token);
    };
}

/*
 * Metadata from the API's resolved `seo` block rather than assembled here. A type opted into SEO fields
 * returns title, description, canonical, social image and noIndex on every public response, so this
 * maps, and an editor changing the meta description in the console changes the page.
 */
export function itemMetadata(item: Item, config?: PressConfig): Metadata {
    const seo = item.seo;
    const title = seo?.title ?? item.title;
    const description = seo?.description ?? item.summary;
    // An inline image is not an address a crawler can fetch, so a share card never carries one.
    // An image in the SEO fields wins, then the post's cover. Only a post with neither gets a drawn card, when a share image font is configured.
    const generated = config && item.collection === POST_COLLECTION ? generatedPostShareImages(config, item) : undefined;
    const image = shareImageUrl(seo?.imageUrl) ?? shareImageUrl(item.image) ?? generated?.[0];

    return {
        title,
        description,
        alternates: seo?.canonicalUrl ? { canonical: seo.canonicalUrl } : undefined,
        robots: seo?.noIndex ? { index: false, follow: false } : undefined,
        openGraph: {
            title,
            description,
            type: "article",
            publishedTime: item.date,
            images: image ? [image] : undefined,
        },
        twitter: {
            card: image ? "summary_large_image" : "summary",
            title,
            description,
            images: image ? [image] : undefined,
        },
    };
}

export function createCollectionMetadata(base: PressConfig, collection: string) {
    return async function generateMetadata({
        params,
    }: { params: Promise<{ slug: string; product?: string; site?: string }> }): Promise<Metadata> {
        const config = await siteConfig(base, params);
        const { slug, product } = await params;
        const item = await getItem(config, collection, slug, product);
        return item ? itemMetadata(item, config) : { title: "Not found" };
    };
}

/*
 * Slugs for a static export, paged to the end rather than to one hardcoded limit, since a static export
 * has no fallback and a slug not listed is a 404. A request-time site has no tenant at build, so it
 * lists nothing and renders on request.
 */
export function createCollectionStaticParams(config: PressConfig, collection: string) {
    return async function generateStaticParams(): Promise<{ slug: string }[]> {
        if (config.sites || !collectionOf(config, collection)) return [];
        const slugs: { slug: string }[] = [];
        for (let page = 1; ; page++) {
            let batch;
            try {
                batch = await listCollection(config, collection, { page, pageSize: 100 });
            } catch (e) {
                // A read that fails after earlier pages succeeded would ship an export missing the rest,
                // each a 404, so it fails the build instead.
                if (slugs.length > 0) throw e;
                // A build with no CMS reachable produces no routes. Under `output: "export"` Next then
                // refuses the build, which is the correct outcome for a static site with no content.
                break;
            }
            for (const item of batch.items) if (item.slug) slugs.push({ slug: item.slug });
            if (!batch.hasNextPage || batch.items.length === 0) break;
        }
        return slugs;
    };
}
