import type { ReactNode } from "react";
import { DEFAULT_LABELS, type PressConfig } from "../config.js";
import { siteBaseUrl } from "../base-path.js";
import { collectionOf, getItem, itemPath, listCollection, listCollectionAsViewer, names, type Item } from "../collections.js";
import { CmsError, ENTRY_ID, MAX_VIEWER_FILTER_VALUE, type ViewerEntry, type ViewerEntryReader, type ViewerReader } from "../delivery.js";
import { sitePath } from "../site-path.js";
import {
    PARAM_NAME,
    RECORD_PANEL_BLOCK,
    RESULT_MESSAGES,
    TRANSITION_BUTTON_BLOCK,
    TRANSITION_NAME,
    REASON_FIELD,
    MAX_RECORD_FIELDS,
    writeRecordState,
    type RecordPanelState,
} from "./record.js";
import type { Page } from "../cms.js";
import type { BlockGate } from "./schema.js";
import {
    BindingSource,
    readBindings,
    bindText,
    bindValue,
    BINDING_FORMATS,
    formatValue,
    hasBinding,
    walk,
    type BindingProblem,
    type BindingScopes,
    type BindingWhere,
} from "./bindings.js";
import {
    DATA_TABLE_BLOCK,
    FILTER_BAR_BLOCK,
    FILTER_INPUT_BLOCK,
    MAX_TABLE_COLUMNS,
    MAX_TABLE_FILTERS,
    MAX_FILTER_OPTIONS,
    MAX_TABLE_SEARCH,
    writeTableState,
    type TableControls,
    MAX_FILTER_VALUES,
    MAX_SOURCES,
    MAX_ALL_REQUESTS,
    MAX_ALL_ROWS,
    MAX_ROW_BLOCKS,
    MAX_SOURCE_ROWS,
    PAGER_BLOCK,
    REPEAT_BLOCK,
    SHOW_IF_BLOCK,
    SLOT_BLOCK,
    SOURCE_BLOCK,
    writePagerState,
} from "./data.js";
import { DIALOG_BLOCK } from "./dialog.js";
import { HOW_BUILT_BLOCK, MAX_HOW_BUILT_BLOCKS, MAX_HOW_BUILT_TEXT } from "./how-built.js";
import { writeFilterState } from "./filter.js";
import { holdsLink, isSafeHref } from "../markdown.js";
import { plainLiterals } from "../literal.js";
import {
    INVALID,
    MAX_BLOCKS,
    accepts,
    isBindable,
    itemField,
    readValue,
    type BlockField,
    type BlockProps,
    type BlockRegistry,
    type ResolvedBlock,
} from "./schema.js";

/*
 * Binding and expansion, the pass between resolving a stored page and rendering it.
 *
 * The control blocks are matched by the type name a page stores, which is the contract: a site that
 * registers its own `source` changes what an editor sees in the schema, not what a stored `source`
 * means here.
 *
 * `resolveBlocks` checks shape. This reads data, substitutes placeholders, expands a `source` into
 * the rows it loaded, a `repeat` into one subtree per row, a preset into the primitives it stands
 * for, and drops what a `showIf` says to drop. Everything here happens on the server, as the
 * request's tenant, before a single component is called. Nothing a binding does causes a browser to
 * call the API.
 *
 * It is a separate pass rather than work inside the components for two reasons. A block can
 * disappear or multiply, which a component cannot do to itself. And the blocks that render stay
 * synchronous, so a page is one await rather than an await per block.
 */

/** What `source` put in scope for the blocks inside it. */
interface Rows {
    items: Item[];
    pager?: { param: string; page: number; hasNext: boolean };
}

interface PresetSlot {
    blocks: ResolvedBlock[];
    /** The scope the slot's content was written in, which is the caller's, not the preset's. */
    source: BindingSource;
}

/** The filter a `source` holding a `filterBar` applies to its rows. */
interface Filter {
    id: string;
    field: string;
    separator: string;
    /** The values the bar offers, in its order, at most MAX_FILTER_VALUES. */
    values: string[];
    offered: Set<string>;
    hideEmptyGroups: boolean;
    /** Set once the bar has rendered, so a second bar in the same source draws nothing. */
    drawn: boolean;
    /** The source holds a `filterInput`, so each row is numbered for it to match on. */
    text: boolean;
    /** Set once the box has rendered, so a second one in the same source draws nothing. */
    inputDrawn: boolean;
    /** The next row number, shared by every group of a grouped source. */
    rows: { next: number };
    /** The box opted in, so each group is numbered for it to hide a group whose rows it all missed. */
    textGroups: boolean;
    /** The next group number. */
    groups: { next: number };
    /** Inside one group of a grouped source, where the bar is not drawn again. */
    inGroup?: boolean;
}

interface Frame {
    source: BindingSource;
    rows?: Rows;
    slots?: Record<string, PresetSlot[]>;
    filter?: Filter;
    /** Inside a repeat's row, whose blocks spend the rows' budget rather than the page's. */
    inRow?: boolean;
}

export interface BindContext {
    config: PressConfig;
    registry: BlockRegistry;
    budget: { blocks: number; reads: number; rowBlocks: number; requests: number };
    /** What `{{count.<collection>}}` resolves through, wherever on the page it is written. */
    count: (path: string) => Promise<number | undefined> | number | undefined;
    /** One read per collection per render, however many placeholders count it. */
    counts: Map<string, Promise<number | undefined>>;
    /** How many filters this bind has made, so two on one page get two ids. */
    filters: number;
    /** Which bind this is, from `BindPageOptions.scope`, so two binds on one page never share an id. */
    scope: string;
    /** Warnings this bind has made, so each bind says a message once and two overlapping binds never silence or clear one another. */
    said: Set<string>;
    /** Reads as the signed-in viewer, or resolves null when there is none. Unset where output is shared. */
    viewerReader?: () => Promise<ViewerReader | null>;
    /** Reads one entry as the signed-in viewer, or resolves null when there is none. Unset where output is shared. */
    viewerEntryReader?: () => Promise<ViewerEntryReader | null>;
    /** The blocks as they came in, before any binding, which is what `howBuilt` lists. */
    authored: ResolvedBlock[];
    /** The page's own scope, which `howBuilt` judges a `showIf` by wherever it is drawn, a row included. */
    rootSource?: BindingSource;
    /** Whether the signed-in viewer passes a block's gate. Unset where output is shared. */
    canSee?: (gate: BlockGate) => Promise<boolean>;
}

export interface BindPageOptions {
    config: PressConfig;
    registry: BlockRegistry;
    scopes: BindingScopes;
    onProblem?: (problem: BindingProblem) => void;
    /**
     * Which part of the page this bind draws: `body` when unset, or a region such as `header` or
     * `footer`. A page's regions and its body are bound apart, each counting its filters from one,
     * so the scope is what keeps two identical bars in them from sharing an id, and a click in one
     * from filtering both. It keeps the id the same on every render of a page, so the HTML is too.
     */
    scope?: string;
    /** Set only where output is never cached. A table reading as the viewer draws no rows without it. */
    viewerReader?: () => Promise<ViewerReader | null>;
    /** Set only where output is never cached. A record panel draws nothing but its empty text without it. */
    viewerEntryReader?: () => Promise<ViewerEntryReader | null>;
    /**
     * Set only where output is never cached. Whether the signed-in viewer passes a block's gate.
     * With it, a block whose gate refuses the viewer is taken out before anything is bound, wherever
     * it sits, a preset's body included, and a gate's `fallback` takes its place as a block of type
     * `gateFallback` with no id. Without it nothing is taken out here, and a gated block is left out
     * of a `howBuilt` listing. Asked once per gate for one call.
     */
    canSee?: (gate: BlockGate) => Promise<boolean>;
}

export async function bindBlocks(blocks: ResolvedBlock[], options: BindPageOptions): Promise<ResolvedBlock[]> {
    const ctx: BindContext = {
        config: options.config,
        registry: options.registry,
        budget: { blocks: MAX_BLOCKS, reads: MAX_SOURCES, rowBlocks: MAX_ROW_BLOCKS, requests: MAX_ALL_REQUESTS },
        count: (path) => collectionCount(ctx, path),
        counts: new Map(),
        filters: 0,
        scope: (options.scope ?? "body").replace(/[^A-Za-z0-9_-]/g, "") || "body",
        said: new Set(),
        viewerReader: options.viewerReader,
        viewerEntryReader: options.viewerEntryReader,
        authored: blocks,
        canSee: options.canSee && askedOnce(options.canSee),
    };
    if (options.scopes.count) ctx.count = options.scopes.count;
    const source = new BindingSource(
        { ...options.scopes, count: ctx.count },
        { locale: options.config.locale, timeZone: options.config.timeZone, currency: options.config.currency, onProblem: options.onProblem },
    );
    ctx.rootSource = source;
    return unnestLinks(await bindList(await withoutRefused(blocks, ctx), { source }, ctx), ctx);
}

// A preset used in a repeat is expanded once per row, so the same gate is asked about many times.
function askedOnce(canSee: (gate: BlockGate) => Promise<boolean>): (gate: BlockGate) => Promise<boolean> {
    const asked = new Map<BlockGate, Promise<boolean>>();
    return (gate) => {
        let answer = asked.get(gate);
        if (!answer) asked.set(gate, (answer = canSee(gate)));
        return answer;
    };
}

/*
 * A block whose gate refuses this viewer is taken out before anything is bound, so it spends no
 * budget, takes no filter number, is not found as a source's filter bar and does not count as a
 * control when a link is checked for one. Its wrapper is never drawn, so nothing names the block or
 * its type to a viewer who may not see it, and its id names nothing for a post body to place.
 *
 * Only where `canSee` is set, which is where the output is per viewer. Where it is shared the
 * gated blocks are already out of the list, so there is nothing to decide.
 *
 * A gate's `fallback` is what the site chose to show in its place. It is drawn as a block of its
 * own with a fixed type and no id, never the refused block's type or id, and it keeps its place in
 * the list it was in.
 */
const GATE_FALLBACK_BLOCK = "gateFallback";

function draws(node: ReactNode): boolean {
    return !(node === null || node === undefined || typeof node === "boolean" || node === "");
}

async function withoutRefused(blocks: ResolvedBlock[], ctx: BindContext): Promise<ResolvedBlock[]> {
    const canSee = ctx.canSee;
    if (!canSee) return blocks;
    const out: ResolvedBlock[] = [];
    for (const block of blocks) {
        const gate = block.definition.gate;
        if (gate && !(await canSee(gate))) {
            if (draws(gate.fallback)) {
                const fallback = gate.fallback;
                out.push({
                    definition: { type: GATE_FALLBACK_BLOCK, label: "Gate fallback", fields: [], component: () => fallback },
                    props: {},
                    slots: {},
                });
            }
            continue;
        }
        const slots: Record<string, ResolvedBlock[][]> = {};
        for (const [name, lists] of Object.entries(block.slots)) {
            slots[name] = [];
            for (const list of lists) slots[name].push(await withoutRefused(list, ctx));
        }
        out.push({ ...block, slots });
    }
    return out;
}

/*
 * A `stack` or `panel` given an `href` is a link as a whole, and a link inside a link is markup a
 * browser rewrites: it closes the outer anchor early, and the page it hydrates is not the page the
 * server drew. So a container whose content holds anything a reader can press keeps its content and
 * loses its `href`, and the server log says so once. Decided here, on the bound tree, because
 * whether an inline text holds a link or a container links at all can come from a binding.
 *
 * What counts is what the engine draws: a link, a button, a linked container, a call to action, a
 * collection's cards, a text or rich text whose rendered markup holds a link (an autolinked address
 * and a reference link included, a URL in a code span not), and the blocks that are controls (a
 * filter bar, a pager, a disclosure, a tab, a search box, an embed, a video). A plugin's own controls
 * are the plugin's to keep out.
 */
const CONTROLS = new Set([
    "link",
    "button",
    "callToAction",
    "collection",
    "filterBar",
    // A table draws a search form and links of its own.
    "dataTable",
    "dialog",
    "filterInput",
    "pager",
    "disclosure",
    "tabGroup",
    "tabPanel",
    "search",
    "embed",
    "video",
    "codeSample",
    "docsSidebar",
    "docsSwitcher",
]);
const LINKING = new Set(["stack", "panel"]);
const SAID_MAX = 200;

/** A warning for the server log, once per message per bind, from a set kept bounded. */
function say(ctx: BindContext, message: string): void {
    if (ctx.said.has(message)) return;
    if (ctx.said.size >= SAID_MAX) ctx.said.clear();
    ctx.said.add(message);
    console.warn(message);
}

function linksAsAWhole(block: ResolvedBlock): boolean {
    return LINKING.has(block.definition.type) && typeof block.props.href === "string" && block.props.href.trim() !== "";
}

function pressable(block: ResolvedBlock): boolean {
    const type = block.definition.type;
    if (CONTROLS.has(type) || linksAsAWhole(block)) return true;
    if (type === "text" && block.props.format === "inline") return holdsLink(String(block.props.value ?? ""), "inline");
    if (type === "richText") return holdsLink(String(block.props.markdown ?? ""), "block");
    return Object.values(block.slots).some((lists) => lists.some((list) => list.some(pressable)));
}

function unnestLinks(blocks: ResolvedBlock[], ctx: BindContext): ResolvedBlock[] {
    return blocks.map((block) => {
        const slots = Object.fromEntries(
            Object.entries(block.slots).map(([name, lists]) => [name, lists.map((list) => unnestLinks(list, ctx))]),
        );
        const inner = Object.values(slots).some((lists) => lists.some((list) => list.some(pressable)));
        if (!linksAsAWhole(block) || !inner) return { ...block, slots };
        say(ctx, `blocks: a ${block.definition.type} linking to ${String(block.props.href)} holds a link or a control of its own, so it is drawn without its href`);
        const { href: _dropped, ...props } = block.props;
        return { ...block, props, slots };
    });
}

/*
 * A block that became several, or one, keeps the name the author gave it on each. Only an id the
 * author set on the entry's own block names anything: a block the author left unnamed hands none
 * on, so an id inside a preset's body, which any use of that preset would carry, is dropped here.
 */
function withName(bound: ResolvedBlock[], id: string | undefined): ResolvedBlock[] {
    if (id !== undefined) return bound.map((b) => ({ ...b, id }));
    if (!bound.some((b) => b.id !== undefined)) return bound;
    return bound.map(({ id: _inherited, ...rest }) => rest);
}

async function bindList(blocks: ResolvedBlock[], frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const out: ResolvedBlock[] = [];
    const counter = frame.inRow ? "rowBlocks" : "blocks";
    for (const block of blocks) {
        if (ctx.budget[counter] <= 0) {
            if (frame.inRow) sayRowsOver(ctx);
            break;
        }
        ctx.budget[counter]--;
        const bound = await bindBlock(block, frame, ctx);
        out.push(...withName(bound, block.id));
    }
    return out;
}

// The key can come from the URL, so what reaches the log is bounded and has its control characters,
// line separators and bidi overrides replaced.
function named(key: string): string {
    const clean = key.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "?");
    return clean.length > 60 ? `${clean.slice(0, 60)}...` : clean;
}

function sayReadsOver(ctx: BindContext, what: string): void {
    say(ctx, `blocks: ${what} is past the ${MAX_SOURCES} reads a page may make, so it was not read and draws nothing`);
}

function sayRowsOver(ctx: BindContext): void {
    say(ctx, `blocks: a page's rows drew more than ${MAX_ROW_BLOCKS} blocks between them, so the rest were left out`);
}

async function bindBlock(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    switch (block.definition.type) {
        case SHOW_IF_BLOCK:
            return bindShowIf(block, frame, ctx);
        case SOURCE_BLOCK:
            return bindSource(block, frame, ctx);
        case REPEAT_BLOCK:
            return bindRepeat(block, frame, ctx);
        case SLOT_BLOCK:
            return bindSlot(block, frame, ctx);
        case PAGER_BLOCK:
            return bindPager(block, frame);
        case FILTER_BAR_BLOCK:
            return bindFilterBar(block, frame);
        case FILTER_INPUT_BLOCK:
            return bindFilterInput(block, frame, ctx);
        case DATA_TABLE_BLOCK:
            return bindDataTable(block, frame, ctx);
        case DIALOG_BLOCK:
            return bindDialog(block, frame, ctx);
        case RECORD_PANEL_BLOCK:
            return bindRecordPanel(block, frame, ctx);
        case TRANSITION_BUTTON_BLOCK:
            return bindTransitionButton(block, frame, ctx);
        case HOW_BUILT_BLOCK:
            return bindHowBuilt(block, frame, ctx);
    }

    const bound = await bindProps(block, frame.source, { preset: Boolean(block.definition.preset) });
    if (!bound) return [];
    if (block.definition.preset) return expandPreset(block, bound, frame, ctx);
    return [{ ...block, props: bound, slots: await bindSlots(block, frame, ctx) }];
}

async function bindSlots(
    block: ResolvedBlock,
    frame: Frame,
    ctx: BindContext,
): Promise<Record<string, ResolvedBlock[][]>> {
    const slots: Record<string, ResolvedBlock[][]> = {};
    for (const [name, lists] of Object.entries(block.slots)) {
        slots[name] = [];
        for (const list of lists) slots[name].push(await bindList(list, frame, ctx));
    }
    return slots;
}

/* ------------------------------------------------------------------ props */

interface BindPropsOptions {
    /** Keep a prop whose bound value is empty, instead of treating it as absent. */
    allowEmpty?: boolean;
    /**
     * The props are a preset's, read only by the blocks inside it through `{{props.X}}`. A URL
     * parameter in a text prop stays a literal token until the field it lands in says how it reads,
     * since a preset's plain text prop can be handed to markdown.
     */
    preset?: boolean;
}

/**
 * A block's props with every placeholder resolved, or null when the block must not render.
 *
 * A bound value goes through the field that accepted the template, so a `url` field whose binding
 * resolves to `javascript:` drops the block exactly as a stored one would. That second check is the
 * point: the first ran against the placeholder, which says nothing about what it stands for.
 */
async function bindProps(
    block: ResolvedBlock,
    source: BindingSource,
    options: BindPropsOptions,
): Promise<BlockProps | null> {
    const fields = block.definition.fields as BlockField[];
    return bindRecord(fields, block.props, source, block.definition.type, "", options);
}

/*
 * A record of props through its fields: a block's own, or a group's. `path` is where the record sits
 * inside the block, so a problem inside a list of stages names `stages.1.name` and not just `name`.
 */
async function bindRecord(
    fields: BlockField[],
    record: Record<string, unknown>,
    source: BindingSource,
    block: string,
    path: string,
    options: BindPropsOptions,
): Promise<BlockProps | null> {
    const props: BlockProps = { ...record };
    for (const field of fields) {
        const value = props[field.name];
        const where = { block, field: path + field.name };
        if (field.kind === "list" || field.kind === "group") {
            if (value === undefined) continue;
            const bound = await bindStructured(field, value, source, where, options);
            if (bound === INVALID) return null;
            if (bound === undefined) {
                if (field.required) return null;
                delete props[field.name];
                continue;
            }
            props[field.name] = bound;
            continue;
        }
        if (typeof value !== "string" || !isBindable(field) || !hasBinding(value)) continue;
        const keep = options.preset === true || readsMarks(block, field, record);
        const { text } = await bindText(value, source, where, keep);
        if (text === "") {
            if (options.allowEmpty) {
                props[field.name] = "";
                continue;
            }
            if (field.required) return null;
            delete props[field.name];
            continue;
        }
        // Checked as what it stands for: a url prop a preset carries a token in is still a url.
        if (!accepts(field, plainLiterals(text))) return null;
        props[field.name] = text;
    }
    // A token stays only where it is read as markdown, now the props it depends on are bound. A
    // preset's props are read only through `{{props.X}}`, which decides again where they land.
    if (!options.preset) {
        for (const field of fields) {
            const value = props[field.name];
            if (typeof value === "string" && !readsMarks(block, field, props)) props[field.name] = plainLiterals(value);
        }
    }
    return props;
}

/*
 * Whether a field's value is read as markdown: a `markdown` field, or a text block's value in inline
 * mode. While binding, a format that is itself bound may come out inline, so it counts as inline;
 * once it is bound, the pass at the end of `bindRecord` reads it again.
 */
function readsMarks(block: string, field: BlockField, record: Record<string, unknown>): boolean {
    if (field.kind === "markdown") return true;
    if (block !== "text" || field.name !== "value") return false;
    const format = record.format;
    return format === "inline" || (typeof format === "string" && hasBinding(format));
}

/**
 * A list or a group with its placeholders resolved: undefined when it came out empty, INVALID when
 * the block must not render.
 *
 * A whole-value binding is read as data and checked by `readValue` in data mode, so nothing it
 * resolved to is scanned again. A stored list or group binds each string inside it like any string
 * prop, and an entry of a list whose text binds to nothing is left out rather than kept empty.
 */
async function bindStructured(
    field: BlockField,
    value: unknown,
    source: BindingSource,
    where: BindingWhere,
    options: BindPropsOptions,
): Promise<unknown> {
    if (typeof value === "string") {
        const resolved = await bindValue(value, source, where);
        if (resolved === undefined) return undefined;
        const read = readValue(field, resolved, "data");
        return Array.isArray(read) && read.length === 0 ? undefined : read;
    }
    if (field.kind === "group") return bindGroup(field, value, source, where, options);

    const entry = itemField(field);
    const out: unknown[] = [];
    const items = value as unknown[];
    for (let i = 0; i < items.length; i++) {
        const at = { block: where.block, field: `${where.field}.${i}` };
        const bound = await bindEntry(entry, items[i], source, at);
        if (bound === INVALID) return INVALID;
        if (bound !== undefined) out.push(bound);
    }
    if (out.length === 0) return undefined;
    return field.min === undefined || out.length >= field.min ? out : INVALID;
}

async function bindGroup(
    field: BlockField,
    value: unknown,
    source: BindingSource,
    where: BindingWhere,
    options: BindPropsOptions = {},
) {
    const record = value as Record<string, unknown>;
    const bound = await bindRecord(field.fields ?? [], record, source, where.block, `${where.field}.`, { preset: options.preset });
    return bound ?? INVALID;
}

async function bindEntry(
    entry: BlockField,
    value: unknown,
    source: BindingSource,
    where: BindingWhere,
): Promise<unknown> {
    if (entry.kind === "group") return bindGroup(entry, value, source, where);
    if (typeof value !== "string" || !isBindable(entry) || !hasBinding(value)) return value;
    const { text } = await bindText(value, source, where);
    if (text === "") return undefined;
    return readValue(entry, text, "data");
}

/** One prop bound on its own, for a control block that acts on the value rather than rendering it. */
async function boundString(block: ResolvedBlock, source: BindingSource, name: string): Promise<string> {
    const value = block.props[name];
    if (typeof value !== "string") return "";
    if (!hasBinding(value)) return value;
    return (await bindText(value, source, { block: block.definition.type, field: name })).text;
}

/* ------------------------------------------------------------- control blocks */

async function bindShowIf(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const value = (await boundString(block, frame.source, "value")).trim();
    const equals = (await boundString(block, frame.source, "equals")).trim();
    const met = equals === "" ? value !== "" : value === equals;
    const show = block.props.unless === true ? !met : met;
    if (!show) return [];
    return bindList(block.slots.content?.[0] ?? [], frame, ctx);
}

async function bindSlot(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const name = typeof block.props.name === "string" ? block.props.name : "";
    const filled = frame.slots?.[name];
    if (!filled) return [];
    const out: ResolvedBlock[] = [];
    // Each list binds in the scope it was written in, which is the one outside the preset. A block
    // an editor dropped into a preset's slot reads the page, not the preset's props.
    for (const list of filled) out.push(...(await bindList(list.blocks, { source: list.source }, ctx)));
    return out;
}

function bindPager(block: ResolvedBlock, frame: Frame): ResolvedBlock[] {
    const pager = frame.rows?.pager;
    if (!pager) return [];
    return [{ ...block, props: { ...block.props, state: writePagerState(pager) }, slots: {} }];
}

async function bindFilterBar(block: ResolvedBlock, frame: Frame): Promise<ResolvedBlock[]> {
    const filter = frame.filter;
    if (!filter || filter.drawn || filter.inGroup) return [];
    filter.drawn = true;
    const props = await bindProps(block, frame.source, {});
    if (!props) return [];
    const state = writeFilterState({ id: filter.id, values: filter.values });
    return [{ ...block, props: { ...props, state }, slots: {} }];
}

/** A dialog binds as any block with slots does, and says Close in the site's own word unless told otherwise. */
async function bindDialog(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const props = await bindProps(block, frame.source, {});
    if (!props) return [];
    const closeLabel = props.closeLabel ?? ctx.config.labels.dialogClose ?? DEFAULT_LABELS.dialogClose;
    return [{ ...block, props: { ...props, closeLabel }, slots: await bindSlots(block, frame, ctx) }];
}

async function bindFilterInput(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const filter = frame.filter;
    if (!filter || !filter.text || filter.inputDrawn || filter.inGroup) return [];
    filter.inputDrawn = true;
    const props = await bindProps(block, frame.source, {});
    if (!props) return [];
    const labels = ctx.config.labels;
    return [
        {
            ...block,
            props: {
                ...props,
                label: props.label ?? labels.filterInput ?? DEFAULT_LABELS.filterInput,
                countLabel: props.countLabel ?? labels.filterCount ?? DEFAULT_LABELS.filterCount,
                emptyLabel: props.emptyLabel ?? labels.filterEmpty ?? DEFAULT_LABELS.filterEmpty,
                state: writeFilterState({ id: filter.id, values: [] }),
            },
            slots: {},
        },
    ];
}

async function bindRepeat(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const content = block.slots.content?.[0] ?? [];
    const items = frame.rows?.items ?? [];
    // Every row the source read unless the repeat names fewer: the source is what bounds the rows.
    const limit = typeof block.props.limit === "number" ? block.props.limit : items.length;

    if (items.length === 0) {
        const empty = await boundString(block, frame.source, "empty");
        return empty.trim() === "" ? [] : emptyText(ctx, empty);
    }

    const out: ResolvedBlock[] = [];
    const filter = frame.filter;
    const drawn = items.slice(0, limit);
    for (const [at, item] of drawn.entries()) {
        if (ctx.budget.rowBlocks <= 0) {
            say(ctx, `blocks: a repeat drew ${at} of ${drawn.length} rows, since the page's rows had spent their ${MAX_ROW_BLOCKS} blocks`);
            break;
        }
        const scope = itemScope(ctx.config, item);
        // A row's own blocks carry its values; what is inside them is hidden with them, so the row's
        // frame carries no filter and a repeat nested in a row marks nothing.
        const rowFrame = { ...frame, source: frame.source.with({ item: () => scope }), filter: undefined, inRow: true };
        const row = await bindList(content, rowFrame, ctx);
        if (filter) {
            const values = offeredValues(ctx.config, item, filter);
            // One number for the whole row, so the box matches a row of several blocks as one.
            const number = filter.text ? filter.rows.next++ : undefined;
            for (const bound of row) mark(bound, filter.id, values, number);
        }
        out.push(...row);
    }
    return out;
}

/*
 * "Nothing here" goes through the site's own `text` block rather than markup of its own, so it
 * takes the site's typography and a site that replaced `text` sees its own. A repeat with no rows
 * and no line renders nothing, which is right for a band that is simply not filled in yet.
 */
function emptyText(ctx: BindContext, value: string): ResolvedBlock[] {
    const definition = ctx.registry.get("text");
    return definition ? [{ definition, props: { value }, slots: {} }] : [];
}

/* ------------------------------------------------------------------ source */

async function bindSource(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const content = block.slots.content?.[0] ?? [];
    const key = await boundString(block, frame.source, "collection");
    if (ctx.budget.reads <= 0) {
        sayReadsOver(ctx, `a source over "${named(key)}"`);
        return [];
    }
    ctx.budget.reads--;

    if (!collectionOf(ctx.config, key)) {
        say(ctx, `blocks: a source names the collection "${named(key)}" and this site has no such collection, so it draws nothing`);
        return [];
    }

    const slug = (await boundString(block, frame.source, "slug")).trim();
    const one = block.props.mode === "one" || (block.props.mode === undefined && slug !== "");

    if (one) {
        // A page whose slug comes from the URL and matches nothing renders the blocks around the
        // source, not a 404. Only a route decides what a missing page means.
        const item = slug === "" ? null : await read(() => getItem(ctx.config, key, slug));
        if (!item) return [];
        const scope = itemScope(ctx.config, item);
        const inner = rowScopes(ctx, [item], 1);
        return bindList(
            content,
            {
                ...frame,
                source: frame.source.with({ ...inner, item: () => scope }),
                rows: { items: [item] },
                filter: undefined,
            },
            ctx,
        );
    }

    const field = (await boundString(block, frame.source, "filterField")).trim();
    const want = (await boundString(block, frame.source, "filterValue")).trim();
    // A filter whose value bound to nothing would silently list everything, which for "the
    // enrollments in this class" is every class. No value, no rows.
    if (field !== "" && want === "") return [];

    const all = block.props.mode === "all";
    const param = all || typeof block.props.pageParam !== "string" ? "" : block.props.pageParam;
    const page = param === "" ? 1 : pageNumber(await frame.source.read("query"), param);
    const pageSize = typeof block.props.pageSize === "number" ? block.props.pageSize : 12;
    const narrowed = field !== "" ? { [field]: want } : undefined;

    // Every row, a page at a time, as one of the page's reads; or the one page the source asks for.
    const loaded = all
        ? await read(() => readAll(ctx, key, narrowed))
        : await read(() => listCollection(ctx.config, key, { page, pageSize: Math.min(pageSize, MAX_SOURCE_ROWS), filter: narrowed }));
    const items = loaded?.items ?? [];
    const total = typeof loaded?.total === "number" ? loaded.total : undefined;

    const groupBy = (await boundString(block, frame.source, "groupBy")).trim();
    const filter = await filterOf(content, frame, ctx, items, groupBy !== "");
    if (groupBy !== "") {
        const order = (await boundString(block, frame.source, "groupOrder")).split(",");
        return bindGroups(content, { ...frame, filter }, ctx, groupRows(ctx.config, items, groupBy, order), total);
    }

    const rows: Rows = {
        items,
        ...(param !== "" ? { pager: { param, page, hasNext: loaded?.hasNextPage ?? false } } : {}),
    };
    return bindList(content, { ...frame, source: frame.source.with(rowScopes(ctx, items, total)), rows, filter }, ctx);
}

/*
 * A `dataTable`: one page of a collection as a table (#26). One of the page's reads, paged by the
 * API through the `pageParam` URL parameter (`page` unless set), so a table of a thousand rows is
 * fifty at most on the page and the rest are a link away.
 */
async function bindDataTable(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const props = await bindProps(block, frame.source, {});
    if (!props) return [];
    const key = typeof props.collection === "string" ? props.collection : "";
    if (ctx.budget.reads <= 0) {
        sayReadsOver(ctx, `a table over "${named(key)}"`);
        return [];
    }
    ctx.budget.reads--;
    if (!collectionOf(ctx.config, key)) {
        say(ctx, `blocks: a table names the collection "${named(key)}" and this site has no such collection, so it draws nothing`);
        return [];
    }

    const columns = (Array.isArray(props.columns) ? props.columns : [])
        .slice(0, MAX_TABLE_COLUMNS)
        .filter((c): c is { field: string; label?: string; format?: string } => Boolean(c) && typeof c.field === "string" && c.field !== "");
    if (columns.length === 0) return [];

    const param = typeof props.pageParam === "string" && props.pageParam !== "" ? props.pageParam : "page";
    const page = pageNumber(await frame.source.read("query"), param);
    const pageSize = typeof props.pageSize === "number" ? Math.min(props.pageSize, MAX_SOURCE_ROWS) : 20;
    let loaded;
    let tableQuery: TableQuery | undefined;
    if (props.readAs === "viewer") {
        // The viewer's own read. No session, or output shared by every visitor, means no rows and no
        // CMS call. It never falls back to the public read.
        const reader = await ctx.viewerReader?.();
        // The search and filters come from the URL and go to the core as query parameters. They are
        // asked for only when there is a viewer to ask as.
        if (reader) {
            tableQuery = tableControlsOf(ctx, props, key, await frame.source.read("query"), param);
            const { search, filter } = tableQuery;
            // A refusal (the core answers 400 for a filter it will not run, 403 or 404 for a type
            // the account may not read) draws the controls and the empty text, not nothing, so the
            // viewer can change the search. The status is logged.
            loaded = await read(() => listCollectionAsViewer(ctx.config, key, reader, { page, pageSize, search, filter }), (e) => {
                const status = e instanceof CmsError ? e.status : "no response";
                say(ctx, `blocks: the viewer read for a table over "${named(key)}" failed (${status}), so it draws no rows`);
            });
            loaded ??= { items: [], total: 0, pageSize: 0, hasNextPage: false };
        } else {
            loaded = { items: [], total: 0, pageSize: 0, hasNextPage: false };
        }
    } else if (props.readAs === undefined || props.readAs === "" || props.readAs === "public") {
        // The delivery API has no search or field filter this block can use, so a public table
        // draws no controls.
        if (props.search === true || (Array.isArray(props.filters) && props.filters.length > 0)) {
            say(ctx, `blocks: a table over "${named(key)}" asks for a search or filters, which only a table with readAs "viewer" has, so it draws none`);
        }
        loaded = await read(() => listCollection(ctx.config, key, { page, pageSize }));
    } else {
        // An unknown mode is a typo for the one that gates. Draw the empty state, read nothing.
        say(ctx, `blocks: a table over "${named(key)}" sets readAs to ${JSON.stringify(props.readAs)}, which is neither "public" nor "viewer", so it draws no rows`);
        loaded = { items: [], total: 0, pageSize: 0, hasNextPage: false };
    }
    if (!loaded) return [];
    const items = loaded.items;

    const template = typeof props.rowLink === "string" ? props.rowLink.trim() : "";
    // A path on this site, or a query alone such as `?record={id}`, which keeps the page.
    const queryLink = template.startsWith("?") && isSafeHref(`/x${template.replace(/\{(slug|id)\}/g, "x")}`);
    const linkable = queryLink || (template.startsWith("/") && isSafeHref(template.replace(/\{(slug|id)\}/g, "x")));
    const rows = items.map((item) => {
        const scope = itemScope(ctx.config, item);
        const cells = columns.map((column) => {
            const format = BINDING_FORMATS.find((f) => f === column.format) ?? "text";
            const value = Object.hasOwn(scope, column.field) ? scope[column.field] : undefined;
            const text = Array.isArray(value)
                ? value.map((one) => formatValue(one, format, frame.source.options) ?? "").filter((t) => t !== "").join(", ")
                : (formatValue(value, format, frame.source.options) ?? "");
            return text;
        });
        const href = linkable
            ? template.replace(/\{(slug|id)\}/g, (_, name: string) => encodeURIComponent(name === "slug" && props.readAs !== "viewer" && item.slug !== "" ? item.slug : item.id))
            : undefined;
        // A row link keeps the table's own page too, so coming back from a record lands where the
        // viewer was. The search, filter and All links never carry a page.
        const rowKeep: [string, string][] = tableQuery ? [...tableQuery.controls.keep, ...(page > 1 ? [[param, String(page)] as [string, string]] : [])] : [];
        return href ? { cells, href: queryLink && tableQuery ? withKept(href, rowKeep) : href } : { cells };
    });

    const state = writeTableState({
        heads: columns.map((c) => (typeof c.label === "string" && c.label.trim() !== "" ? c.label : c.field)),
        rows,
        pager: { param, page, hasNext: loaded.hasNextPage ?? false },
        ...(tableQuery && (tableQuery.controls.search || tableQuery.controls.filters.length > 0) ? { controls: tableQuery.controls } : {}),
    });
    return [{ ...block, props: { ...props, state }, slots: {} }];
}

/*
 * A viewer table's search and filters. What the core's authenticated list takes is `search` and
 * `filter[field][op]=value`, so those are all this sends. A filter value must be one the author
 * listed, so the URL cannot make the table ask for anything else. The search is cut to a bounded
 * length and stripped of control characters. Every address is built here with URLSearchParams, so
 * nothing from the URL is written into a link unencoded. No `page` goes in any of them, so a new
 * search or filter starts on page one.
 */
interface TableQuery {
    search: string;
    filter: [string, string, string][];
    controls: TableControls;
}

const FILTER_FIELD = /^[^\s\[\]\x00-\x1f\x7f]{1,64}$/;

function tableControlsOf(ctx: BindContext, props: BlockProps, key: string, query: Record<string, unknown> | null, pageParam: string): TableQuery {
    const taken = new Set([pageParam, "record", "result"]);
    const kept = new Map<string, string>();
    const controls: TableControls = { filters: [], keep: [] };
    let search = "";

    if (props.search === true) {
        const param = paramName(props.searchParam, "q");
        if (taken.has(param)) {
            say(ctx, `blocks: a table over "${named(key)}" uses "${param}" for its search, which is its page or record parameter, so it draws no search`);
        } else {
            taken.add(param);
            search = queryText(query, param).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, MAX_TABLE_SEARCH);
            if (search !== "") kept.set(param, search);
            const label = typeof props.searchLabel === "string" && props.searchLabel.trim() !== "" ? props.searchLabel : "Search";
            controls.search = { param, value: search, label, hidden: [] };
        }
    }

    const filters: { label: string; param: string; field: string; values: string[]; current: string }[] = [];
    // The core takes one value for a field, so a second filter on it would show as active and not
    // be sent. The first one stays.
    const fieldsUsed = new Set<string>();
    const listed = (Array.isArray(props.filters) ? props.filters.slice(0, MAX_TABLE_FILTERS) : []) as { field?: unknown; label?: unknown; param?: unknown; values?: unknown }[];
    for (const [i, f] of listed.entries()) {
        const field = f && typeof f.field === "string" ? f.field.trim() : "";
        if (!FILTER_FIELD.test(field)) continue;
        if (fieldsUsed.has(field)) {
            say(ctx, `blocks: a table over "${named(key)}" has a second filter on "${field}", which the core takes once, so it draws only the first`);
            continue;
        }
        const asked = typeof f.param === "string" && f.param !== "" ? f.param : `f_${field}`;
        const param = PARAM_NAME.test(asked) ? asked : `f${i + 1}`;
        if (taken.has(param)) {
            say(ctx, `blocks: a table over "${key}" has a filter whose parameter "${param}" is already used, so it draws no such filter`);
            continue;
        }
        taken.add(param);
        const values = [
            ...new Set(
                (Array.isArray(f.values) ? (f.values as unknown[]) : [])
                    .filter((v): v is string => typeof v === "string")
                    .map((v) => v.trim())
                    .filter((v) => v !== "" && v.length <= MAX_VIEWER_FILTER_VALUE),
            ),
        ].slice(0, MAX_FILTER_OPTIONS);
        if (values.length === 0) continue;
        fieldsUsed.add(field);
        const wanted = queryText(query, param);
        const current = values.includes(wanted) ? wanted : "";
        if (current !== "") kept.set(param, current);
        filters.push({ label: typeof f.label === "string" && f.label.trim() !== "" ? f.label : field, param, field, values, current });
    }

    const hrefWith = (param: string, value: string) => {
        const pairs = new Map(kept);
        if (value === "") pairs.delete(param);
        else pairs.set(param, value);
        const text = new URLSearchParams([...pairs]).toString();
        return text === "" ? "?" : `?${text}`;
    };
    for (const f of filters) {
        controls.filters.push({
            label: f.label,
            current: f.current,
            allHref: hrefWith(f.param, ""),
            options: f.values.map((value) => ({ value, href: hrefWith(f.param, value) })),
        });
    }
    controls.keep = [...kept];
    // The search form carries the filters, and not its own value or the page.
    if (controls.search) controls.search.hidden = [...kept].filter(([name]) => name !== controls.search!.param);
    return {
        search,
        filter: filters.filter((f) => f.current !== "").map((f): [string, string, string] => [f.field, "eq", f.current]),
        controls,
    };
}

/** A query-only row link with the active search and filters added, the link's own parameters first. */
function withKept(href: string, keep: [string, string][]): string {
    if (keep.length === 0) return href;
    // The fragment is not part of the query, so it is set aside and put back after it.
    const hash = href.indexOf("#");
    const fragment = hash === -1 ? "" : href.slice(hash);
    const params = new URLSearchParams(href.slice(1, hash === -1 ? undefined : hash));
    for (const [name, value] of keep) if (!params.has(name)) params.set(name, value);
    return `?${params}${fragment}`;
}

/*
 * A `recordPanel` and a `transitionButton` (#7, the operator desk).
 *
 * The entry id comes from a URL parameter and is checked against the CMS's id shape before it is
 * put in a URL. The entry is read as the signed-in viewer, with their token, by a reader that holds
 * the token itself. With no viewer, no id, a refusal, or an entry of another type, the panel says
 * its `empty` text and nothing about why. It never falls back to a public read.
 */
function paramName(value: unknown, fallback: string): string {
    return typeof value === "string" && PARAM_NAME.test(value) ? value : fallback;
}

function queryText(query: Record<string, unknown> | null, param: string): string {
    const raw = query && Object.hasOwn(query, param) ? query[param] : undefined;
    return typeof raw === "string" ? raw : "";
}

const STATUS_NAMES = ["Draft", "Published", "Archived", "Scheduled"];

function statusText(entry: ViewerEntry): string | undefined {
    if (typeof entry.lifecycleState === "string" && entry.lifecycleState !== "") return entry.lifecycleState.slice(0, 80);
    const status = entry.status;
    if (typeof status === "number") return STATUS_NAMES[status];
    return typeof status === "string" && status !== "" ? status.slice(0, 80) : undefined;
}

type RecordField = { field: string; label?: string; format?: string };

function recordRows(entry: ViewerEntry, fields: RecordField[] | null, source: BindingSource): RecordPanelState["rows"] {
    const picked: RecordField[] = fields ?? Object.keys(entry.data).slice(0, MAX_RECORD_FIELDS).map((field) => ({ field }));
    const rows: RecordPanelState["rows"] = [];
    for (const f of picked.slice(0, MAX_RECORD_FIELDS)) {
        const format = BINDING_FORMATS.find((b) => b === f.format) ?? "text";
        const value = Object.hasOwn(entry.data, f.field) ? entry.data[f.field] : undefined;
        const text = Array.isArray(value)
            ? value.map((one) => formatValue(one, format, source.options) ?? "").filter((t) => t !== "").join(", ")
            : (formatValue(value, format, source.options) ?? "");
        // A field the viewer may not read is not in the response, so it has no row at all.
        if (text === "") continue;
        rows.push({ label: typeof f.label === "string" && f.label.trim() !== "" ? f.label : f.field, text });
    }
    return rows;
}

async function bindRecordPanel(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const props = await bindProps(block, frame.source, {});
    if (!props) return [];
    const key = typeof props.collection === "string" ? props.collection : "";
    const empty = (): ResolvedBlock[] => [{ ...block, props: { ...props, state: writeRecordState({ found: false, rows: [] }) }, slots: {} }];
    if (ctx.budget.reads <= 0) {
        sayReadsOver(ctx, `a record panel over "${named(key)}"`);
        return [];
    }
    ctx.budget.reads--;
    const col = collectionOf(ctx.config, key);
    if (!col) {
        say(ctx, `blocks: a record panel names the collection "${named(key)}" and this site has no such collection, so it draws nothing`);
        return [];
    }

    const query = await frame.source.read("query");
    const id = queryText(query, paramName(props.recordParam, "record"));
    if (!ENTRY_ID.test(id)) return empty();
    const reader = await ctx.viewerEntryReader?.();
    if (!reader) return empty();
    const entry = await read(() => reader(id));
    // Another content type than the collection's is not this panel's entry, whatever the CMS allowed.
    // The CMS matches type names without regard to case, and keeps the case a module seeded.
    if (!entry || entry.contentType.toLowerCase() !== col.type.toLowerCase()) return empty();

    const fields = Array.isArray(props.fields)
        ? props.fields.filter((f): f is RecordField => Boolean(f) && typeof f.field === "string" && f.field !== "")
        : null;
    const message = RESULT_MESSAGES.get(queryText(query, paramName(props.resultParam, "result")));
    const status = statusText(entry);
    const state: RecordPanelState = {
        found: true,
        rows: recordRows(entry, fields && fields.length > 0 ? fields : null, frame.source),
        ...(status !== undefined ? { status } : {}),
        ...(message ? { message } : {}),
    };
    return [{ ...block, props: { ...props, state: writeRecordState(state) }, slots: {} }];
}

async function bindTransitionButton(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const props = await bindProps(block, frame.source, {});
    if (!props) return [];
    const key = typeof props.collection === "string" ? props.collection : "";
    if (!collectionOf(ctx.config, key)) {
        say(ctx, `blocks: a transition button names the collection "${named(key)}" and this site has no such collection, so it draws nothing`);
        return [];
    }
    const transition = typeof props.transition === "string" ? props.transition.trim() : "";
    if (!TRANSITION_NAME.test(transition)) {
        say(ctx, "blocks: a transition button has a transition name that is empty or has characters it may not, so it draws nothing");
        return [];
    }
    const reasonField = typeof props.reasonField === "string" && props.reasonField !== "" ? props.reasonField : "Reason";
    if (props.requireReason === true && !REASON_FIELD.test(reasonField)) return [];

    // No viewer, or output shared by every visitor: no form. The id must be one the CMS could have issued.
    const recordParam = paramName(props.recordParam, "record");
    const id = queryText(await frame.source.read("query"), recordParam);
    if (!ENTRY_ID.test(id) || !(await ctx.viewerEntryReader?.())) return [];

    // The page to come back to, as a path alone. The route adds the id and the result itself.
    const next = new URL(sitePath(props.next), "http://site.invalid").pathname;
    const bound = {
        ...props,
        transition,
        reasonField,
        recordParam,
        resultParam: paramName(props.resultParam, "result"),
        next,
        state: JSON.stringify({ record: id }),
    };
    return [{ ...block, props: bound, slots: {} }];
}

/*
 * A `howBuilt` block: the page's blocks as authored, as JSON (#7).
 *
 * It lists `ctx.authored`, the list as it came in, so no value a binding resolved to is in it: a
 * `{{viewer.Username}}` is the text an editor wrote, and the `state` a binder writes into a table or
 * a panel is left out. A block this viewer would not see is left out too: one whose gate refuses
 * them (with no `canSee` every gated block is), and a `showIf` that is not met. A `showIf` inside a
 * row that reads the row cannot be judged without it, so it is left out as well. The block's own
 * limits are the block count and the string length.
 */
const WHOLE_PAGE_SCOPES = new Set(["site", "page", "query", "viewer"]);

async function showIfMet(block: ResolvedBlock, source: BindingSource, inRow: boolean): Promise<boolean> {
    if (inRow) {
        for (const name of ["value", "equals"]) {
            const text = block.props[name];
            if (typeof text === "string" && readBindings(text).some((b) => !WHOLE_PAGE_SCOPES.has(b.scope))) return false;
        }
    }
    const value = (await boundString(block, source, "value")).trim();
    const equals = (await boundString(block, source, "equals")).trim();
    const met = equals === "" ? value !== "" : value === equals;
    return block.props.unless === true ? !met : met;
}

async function describeBlocks(
    list: ResolvedBlock[],
    source: BindingSource,
    ctx: BindContext,
    left: { blocks: number },
    inRow: boolean,
): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const block of list) {
        if (left.blocks <= 0) break;
        // Take the place before any await, so lists read side by side cannot both pass the check
        // on the last one. A block left out gives it back.
        left.blocks--;
        const definition = block.definition;
        if (definition.gate && !(await ctx.canSee?.(definition.gate))) {
            left.blocks++;
            continue;
        }
        if (definition.type === SHOW_IF_BLOCK && !(await showIfMet(block, source, inRow))) {
            left.blocks++;
            continue;
        }
        const props: Record<string, unknown> = {};
        const hasState = (definition.fields as { name: string }[]).some((f) => f.name === "state");
        for (const [name, value] of Object.entries(block.props)) {
            if (name === "state" && hasState) continue;
            props[name] = value;
        }
        const rows = inRow || definition.type === SOURCE_BLOCK || definition.type === REPEAT_BLOCK;
        for (const [name, lists] of Object.entries(block.slots)) {
            props[name] = await Promise.all(lists.map((inner) => describeBlocks(inner, source, ctx, left, rows)));
        }
        out.push({ type: definition.type, props });
    }
    return out;
}

async function bindHowBuilt(block: ResolvedBlock, frame: Frame, ctx: BindContext): Promise<ResolvedBlock[]> {
    const props = await bindProps(block, frame.source, {});
    if (!props) return [];
    const listing = await describeBlocks(ctx.authored, ctx.rootSource ?? frame.source, ctx, { blocks: MAX_HOW_BUILT_BLOCKS }, false);
    const state = JSON.stringify(listing, (_, value) => (typeof value === "string" && value.length > MAX_HOW_BUILT_TEXT ? `${value.slice(0, MAX_HOW_BUILT_TEXT)}...` : value), 2);
    return [{ ...block, props: { ...props, state }, slots: {} }];
}

/*
 * The filter for a source whose content holds a `filterBar`, or undefined. The first bar found, in
 * the order the page is written and not inside a nested source, is the one whose field counts. In a
 * grouped source only a bar at the top level of its content counts, since that is the bar drawn
 * once ahead of the groups; one inside a band would repeat with every group.
 *
 * The values come from the rows this source read, so a source that pages filters the page it is on.
 */
async function filterOf(
    content: ResolvedBlock[],
    frame: Frame,
    ctx: BindContext,
    items: Item[],
    grouped: boolean,
): Promise<Filter | undefined> {
    const found = (type: string) => (grouped ? content.find((block) => block.definition.type === type) : findFilterBlock(content, type));
    const bar = found(FILTER_BAR_BLOCK);
    const input = found(FILTER_INPUT_BLOCK);
    const text = input !== undefined;
    // A bar with no field offers no buttons; a box beside it still filters.
    const field = bar ? (await boundString(bar, frame.source, "field")).trim() : "";
    if (field === "" && !text) return undefined;
    // One filter and one id serve the bar and the box, so a row carries one set of attributes.
    const separator = bar && field !== "" ? await boundString(bar, frame.source, "separator") : "";
    const order = bar && field !== "" ? (await boundString(bar, frame.source, "order")).split(",") : [];

    const seen = new Set<string>();
    if (field !== "") for (const item of items) for (const value of rowValues(ctx.config, item, field, separator)) seen.add(value);
    const values = ordered([...seen], order).slice(0, MAX_FILTER_VALUES);
    ctx.filters++;
    return {
        id: `f${ctx.filters}-${ctx.scope}`,
        field,
        separator,
        values,
        offered: new Set(values),
        hideEmptyGroups: bar?.props.hideEmptyGroups === true,
        drawn: false,
        text,
        inputDrawn: false,
        rows: { next: 0 },
        // The box takes its own prop, so a box with no bar beside it can opt in; the bar's stays the bar's.
        textGroups: grouped && input?.props.hideEmptyGroups === true,
        groups: { next: 0 },
    };
}

function findFilterBlock(blocks: ResolvedBlock[], want: string): ResolvedBlock | undefined {
    for (const block of blocks) {
        const type = block.definition.type;
        if (type === want) return block;
        if (type === SOURCE_BLOCK) continue;
        for (const lists of Object.values(block.slots)) {
            for (const list of lists) {
                const found = findFilterBlock(list, want);
                if (found) return found;
            }
        }
    }
    return undefined;
}

/**
 * The values one row's field holds: each entry of a list, or the text split on `separator` when
 * one is set, trimmed, with the empty ones and repeats left out.
 */
function rowValues(config: PressConfig, item: Item, field: string, separator: string): string[] {
    const value = walk(itemScope(config, item), field);
    const parts: string[] = [];
    if (Array.isArray(value)) {
        for (const entry of value) {
            if (typeof entry === "string" || typeof entry === "number") parts.push(String(entry));
        }
    } else {
        const text = formatValue(value, "text", { locale: config.locale }) ?? "";
        parts.push(...(separator === "" ? [text] : text.split(separator)));
    }
    return [...new Set(parts.map((part) => part.trim()).filter((part) => part !== ""))];
}

/** A row's values that the bar offers. One it does not offer could never be chosen. */
function offeredValues(config: PressConfig, item: Item, filter: Filter): string[] {
    if (filter.field === "") return [];
    return rowValues(config, item, filter.field, filter.separator).filter((value) => filter.offered.has(value));
}

/** Marks a block as belonging to bar `id`, unless it already does. */
function mark(block: ResolvedBlock, id: string, values: string[], row?: number): void {
    if (block.filters?.some((mark) => mark.id === id)) return;
    block.filters = [...(block.filters ?? []), row === undefined ? { id, values } : { id, values, row }];
}

/** Numbers a block as a group of box `id`, keeping any mark it already has under that id. */
function markGroup(block: ResolvedBlock, id: string, group: number): void {
    const marks = block.filters ?? [];
    const at = marks.findIndex((mark) => mark.id === id);
    block.filters = at < 0 ? [...marks, { id, group }] : marks.map((mark, i) => (i === at ? { ...mark, group } : mark));
}

/** Keys in the order first seen, with the ones `order` names moved to the front in that order. */
function ordered(keys: string[], order: string[]): string[] {
    const first = order.map((key) => key.trim()).filter((key) => key !== "" && keys.includes(key));
    const front = [...new Set(first)];
    return [...front, ...keys.filter((key) => !front.includes(key))];
}


/*
 * A grouped source renders its content once per group, and inside each the group is the rows: a
 * `repeat` walks that group's rows and `{{sum.X}}` adds them. `{{count}}` stays what the source
 * matched, and `{{group.count}}` is how many of the rows it read fell in this group.
 *
 * No pager inside a group. The groups are made from one page of rows, so a pager in each would page
 * every group at once, and the groups on page two are not the groups on page one.
 */
async function bindGroups(
    content: ResolvedBlock[],
    frame: Frame,
    ctx: BindContext,
    groups: { key: string; items: Item[] }[],
    total: number | undefined,
): Promise<ResolvedBlock[]> {
    const out: ResolvedBlock[] = [];
    const filter = frame.filter;
    const all = groups.flatMap((group) => group.items);
    // A group of a page that read part of what it matched is part of that group.
    const complete = total === undefined || total <= all.length;
    // The bar filters every group at once, so it is drawn once, ahead of them, and not per group.
    const bars = content.filter((block) => block.definition.type === FILTER_BAR_BLOCK || block.definition.type === FILTER_INPUT_BLOCK);
    if (filter && bars.length > 0) {
        out.push(...(await bindList(bars, { ...frame, source: frame.source.with(rowScopes(ctx, all, total)) }, ctx)));
    }
    const body = bars.length > 0 ? content.filter((block) => !bars.includes(block)) : content;
    const inGroup = filter ? { ...filter, inGroup: true } : undefined;
    for (const [at, group] of groups.entries()) {
        // A group is rows, so its blocks are the rows' to spend, not the page's around the source.
        if (ctx.budget.rowBlocks <= 0) {
            say(ctx, `blocks: a source drew ${at} of ${groups.length} groups, since the page's rows had spent their ${MAX_ROW_BLOCKS} blocks`);
            break;
        }
        const scope = { key: group.key, count: group.items.length };
        const source = frame.source.with({ ...rowScopes(ctx, group.items, total, complete), group: () => scope });
        const bound = await bindList(body, { ...frame, source, rows: { items: group.items }, filter: inGroup, inRow: true }, ctx);
        // A group's own blocks carry every value its rows hold, so the rule that hides a row hides
        // a group none of whose rows is left. A block that is a row already keeps its own.
        if (filter?.hideEmptyGroups) {
            const values = [...new Set(group.items.flatMap((item) => offeredValues(ctx.config, item, filter)))];
            for (const block of bound) mark(block, filter.id, values);
        }
        // Numbered the way a row is, so the box can tell which rows sit inside which group.
        if (filter?.textGroups) {
            const number = filter.groups.next++;
            for (const block of bound) markGroup(block, filter.id, number);
        }
        out.push(...bound);
    }
    return out;
}

/**
 * Rows by the text of one field, in the order first seen, with the keys `order` names moved to the
 * front in that order. A row with nothing in the field is kept, under an empty key, so grouping
 * never hides a row the source read; `{{group.key ?? Other}}` names it.
 */
function groupRows(config: PressConfig, items: Item[], field: string, order: string[]) {
    const groups = new Map<string, Item[]>();
    for (const item of items) {
        const value = walk(itemScope(config, item), field);
        const key = formatValue(value, "text", { locale: config.locale }) ?? "";
        const rows = groups.get(key);
        if (rows) rows.push(item);
        else groups.set(key, [item]);
    }
    return ordered([...groups.keys()], order).map((key) => ({ key, items: groups.get(key) ?? [] }));
}

/**
 * Every row of a collection for a source in `all` mode, up to MAX_ALL_ROWS: the first page, then the
 * rest at once. The pages past the first come out of the page's request budget, shared by its `all`
 * sources, and a source that cannot read everything it matched says so. `total` stays what the
 * collection matched, so `{{count}}` is never the number that happened to be read.
 */
async function readAll(ctx: BindContext, key: string, filter: Record<string, string> | undefined) {
    const first = await listCollection(ctx.config, key, { page: 1, pageSize: MAX_SOURCE_ROWS, filter });
    const total = typeof first.total === "number" ? first.total : undefined;
    const size = first.pageSize >= 1 ? Math.min(first.pageSize, MAX_SOURCE_ROWS) : MAX_SOURCE_ROWS;
    const items = [...first.items];
    if (first.hasNextPage && first.items.length > 0) {
        const wanted = Math.ceil(Math.min(total ?? MAX_ALL_ROWS, MAX_ALL_ROWS) / size) - 1;
        const more = Math.max(0, Math.min(wanted, ctx.budget.requests));
        ctx.budget.requests -= more;
        const pages = await Promise.all(
            Array.from({ length: more }, (_, i) => listCollection(ctx.config, key, { page: i + 2, pageSize: size, filter })),
        );
        for (const page of pages) items.push(...page.items);
        if (more < wanted) {
            say(ctx, `blocks: the page's sources that read everything spent their ${MAX_ALL_REQUESTS} extra requests, so "${key}" read ${Math.min(items.length, MAX_ALL_ROWS)} of its ${total ?? "many"} entries`);
        }
    }
    const read = items.slice(0, MAX_ALL_ROWS);
    if (total !== undefined && total > MAX_ALL_ROWS) {
        say(ctx, `blocks: "${key}" holds ${total} entries and a source reads at most ${MAX_ALL_ROWS}, so ${total - MAX_ALL_ROWS} were left out`);
    }
    return { items: read, total: total ?? read.length, hasNextPage: false };
}

/**
 * `count`, `sum` and `distinct` for the blocks inside a source, over the rows it read. `complete` is
 * whether those rows are everything the source matched: a distinct count beside `{{count}}` of the
 * whole match would otherwise read "60 issues across 2 repositories" when the third is on page two, so
 * a partial read has no distinct counts and each renders its fallback.
 */
function rowScopes(
    ctx: BindContext,
    items: Item[],
    total: number | undefined,
    complete = total === undefined || total <= items.length,
): BindingScopes {
    // Worked out once here. A row's scope is a new source, so a sum read in every row of five hundred
    // would otherwise add the five hundred up five hundred times.
    let summed: Record<string, number> | undefined;
    let counted: Record<string, number> | undefined;
    return {
        count: (path) => (path === "" ? total : ctx.count(path)),
        sum: () => (summed ??= sums(ctx.config, items)),
        distinct: () => (counted ??= complete ? distincts(ctx.config, items) : {}),
    };
}

/**
 * How many different values each top-level field holds among the rows read: the repositories a list
 * of issues spans. Compared as the text a placeholder would print, and each entry of a list counts on
 * its own, as a filter bar reads one; a row with nothing in the field adds nothing. So it is not
 * always the number of groups a `groupBy` on the field draws, which puts the empty rows in a group of
 * their own and keys a list by its whole text. A dotted path (`Owner.Login`) is not walked and
 * renders its fallback.
 */
function distincts(config: PressConfig, items: Item[]): Record<string, number> {
    const seen = new Map<string, Set<string>>();
    for (const item of items) {
        for (const [field, value] of Object.entries(itemScope(config, item))) {
            for (const one of Array.isArray(value) ? value : [value]) {
                if (one === undefined || one === null || typeof one === "object") continue;
                const text = formatValue(one, "text", { locale: config.locale }) ?? "";
                if (text === "") continue;
                const values = seen.get(field) ?? new Set<string>();
                values.add(text);
                seen.set(field, values);
            }
        }
    }
    return Object.fromEntries([...seen].map(([field, values]) => [field, values.size]));
}

/**
 * Each field that holds a number in every row that has it, added up. A number stored as text counts,
 * the way `| number` reads one; a field with a word in any row is not a sum and is left out, so it
 * renders its fallback rather than a total of the rows that happened to be numbers.
 *
 * Over the rows the source read: a page of at most fifty in `list` mode, so a source that pages sums
 * the page, and up to MAX_ALL_ROWS in `all` mode.
 */
function sums(config: PressConfig, items: Item[]): Record<string, number> {
    const totals: Record<string, number> = {};
    const refused = new Set<string>();
    for (const item of items) {
        for (const [field, value] of Object.entries(itemScope(config, item))) {
            if (value === undefined || value === null || value === "" || refused.has(field)) continue;
            const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
            if (!Number.isFinite(n)) {
                refused.add(field);
                delete totals[field];
                continue;
            }
            totals[field] = (totals[field] ?? 0) + n;
        }
    }
    return totals;
}

/**
 * How many published entries a collection has: the delivery API's `totalItems` for a page of one.
 * The public API lists published entries only, so this is the number of rows the page could list.
 *
 * Each collection counted is one of the page's reads, spent the first time it is named. Past the
 * budget, and for a key that is no collection, it is a count that could not be had and renders the
 * fallback. The empty path is `{{count}}` outside any source, which counts nothing.
 */
function collectionCount(ctx: BindContext, path: string): Promise<number | undefined> | undefined {
    if (path === "" || !collectionOf(ctx.config, path)) return undefined;
    const known = ctx.counts.get(path);
    if (known) return known;
    if (ctx.budget.reads <= 0) {
        sayReadsOver(ctx, `a count of "${named(path)}"`);
        return undefined;
    }
    ctx.budget.reads--;
    const counted = read(() => listCollection(ctx.config, path, { pageSize: 1 })).then((page) =>
        typeof page?.total === "number" ? page.total : undefined,
    );
    ctx.counts.set(path, counted);
    return counted;
}

/** A page's read must not take the page down, which is the rule the feed and the sitemap follow. */
async function read<T>(load: () => Promise<T>, onFail?: (e: unknown) => void): Promise<T | null> {
    try {
        return await load();
    } catch (e) {
        if (e && typeof e === "object" && "digest" in e) throw e;
        onFail?.(e);
        return null;
    }
}

function pageNumber(query: Record<string, unknown> | null, param: string): number {
    const raw = query && Object.hasOwn(query, param) ? query[param] : undefined;
    const n = Number(typeof raw === "string" || typeof raw === "number" ? raw : NaN);
    return Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : 1;
}

/* ------------------------------------------------------------------ presets */

async function expandPreset(
    block: ResolvedBlock,
    props: BlockProps,
    frame: Frame,
    ctx: BindContext,
): Promise<ResolvedBlock[]> {
    const slots: Record<string, PresetSlot[]> = {};
    for (const [name, lists] of Object.entries(block.slots)) {
        slots[name] = lists.map((blocks) => ({ blocks, source: frame.source }));
    }
    const inner: Frame = {
        ...frame,
        source: frame.source.with({ props: () => props }),
        slots,
    };
    return bindList(await withoutRefused(block.definition.preset ?? [], ctx), inner, ctx);
}

/* ------------------------------------------------------------------- scopes */

/**
 * What `{{item.X}}` reads.
 *
 * The entry's own fields come first under the names the tenant gave them, because a client's model
 * is its own and `{{item.Headline}}` has to work. The engine's names are laid over them, so
 * `{{item.Title}}` means the title whatever the field is called.
 *
 * A role is laid over only when the collection maps it (#121). An unmapped role has nothing to say,
 * and laying its empty value over the entry's own `Body` or `Date` took the field away.
 */
export function itemScope(config: PressConfig, item: Item): Record<string, unknown> {
    const col = collectionOf(config, item.collection);
    const route = col?.route;
    const mapped = (role: keyof NonNullable<typeof col>["fields"]) => names(col?.fields[role]).length > 0;
    const role = <T>(name: string, on: boolean, value: T) => (on ? { [name]: value } : {});
    return {
        ...item.content.data,
        Id: item.id,
        Title: item.title,
        Slug: item.slug,
        ...role("Summary", mapped("summary"), item.summary),
        ...role("Body", mapped("body"), item.body),
        ...role("Date", mapped("date"), item.date),
        ...role("Image", mapped("image"), item.image),
        ...role("ImageAlt", mapped("imageAlt"), item.imageAlt),
        // The alt an image file or an inline image carries, when no alt field is mapped. Only when
        // there is one, and never over a field of the tenant's own by that name.
        ...(!mapped("imageAlt") && item.imageAlt !== undefined && !Object.hasOwn(item.content.data, "ImageAlt")
            ? { ImageAlt: item.imageAlt }
            : {}),
        ...role("Url", mapped("url"), item.url),
        ...role("Tags", mapped("tags"), item.tags),
        ...role("Option", col?.colorBy !== undefined, item.option),
        ...role("Color", col?.colorBy !== undefined, item.color),
        /*
         * The progress figure and the option's style, so a bar and a card can draw what the site
         * declared (#52) without a block naming either.
         *
         * Spread in only when there is something in them, the way `Href` already is. `walk` reads a
         * path with `Object.hasOwn`, so a key set to `undefined` is a hit rather than a miss, and
         * laying one over a tenant's own field of that name would take the field away. `Icon` is a
         * plausible name for a field on exactly the collections this is for.
         */
        ...(item.progress !== undefined ? { Progress: item.progress } : {}),
        ...(item.progressCount !== undefined ? { ProgressCount: item.progressCount } : {}),
        ...(item.progressTotal !== undefined ? { ProgressTotal: item.progressTotal } : {}),
        ...(item.style?.icon !== undefined ? { Icon: item.style.icon } : {}),
        ...(item.style?.label ?? item.option) !== undefined
            ? { Word: item.style?.label ?? item.option }
            : {},
        /*
         * A card's link (#104): the collection's own `href` field first, since that is what a synced
         * entry carries when it points somewhere this site does not host. The item's own route is the
         * fallback, not the default, because a collection with a route still wants it when no field
         * says otherwise.
         */
        ...(item.href !== undefined
            ? { Href: item.href }
            : route !== undefined && item.slug
              ? { Href: itemPath(config, item.collection, item) ?? `${route}/${item.slug}` }
              : {}),
        ...Object.fromEntries(Object.entries(item.refs).map(([field, ref]) => [field, ref ? { ...ref } : undefined])),
        // A field holding a list of references reads as the list, so a repeat or `{{item.Speakers}}`
        // gets every one of them and not only the first the byline uses.
        ...Object.fromEntries(Object.entries(item.refLists ?? {}).map(([field, refs]) => [field, refs.map((ref) => ({ ...ref }))])),
    };
}

/** What `{{page.X}}` reads, the same way round: the entry's fields, then the engine's names. */
export function pageScope(page: Page): Record<string, unknown> {
    return {
        ...(page.content?.data ?? {}),
        Id: page.id,
        Title: page.title,
        Slug: page.slug,
        Summary: page.summary,
        Body: page.body,
    };
}

/**
 * What `{{site.X}}` reads: the tenant's site settings, with the identity the engine resolved laid
 * over them. A build-time site has no settings entry and still answers `{{site.Name}}`, because the
 * identity is where its name lives.
 */
export function siteScope(config: PressConfig, globals: Record<string, unknown>): Record<string, unknown> {
    const s = config.site;
    return {
        ...globals,
        Name: s.name,
        Tagline: s.tagline,
        Url: siteBaseUrl(s.url),
        Logo: s.logo,
        Copyright: s.copyright,
    };
}

/** What `{{query.X}}` reads. Strings only, and one value per name: the first the URL carries. */
export function queryScope(params: Record<string, string | string[] | undefined> | URLSearchParams): Record<string, string> {
    const out: Record<string, string> = {};
    if (params instanceof URLSearchParams) {
        for (const [name, value] of params) if (!(name in out)) out[name] = value;
        return out;
    }
    for (const [name, value] of Object.entries(params)) {
        const first = Array.isArray(value) ? value[0] : value;
        if (typeof first === "string") out[name] = first;
    }
    return out;
}
