import type { PressConfig } from "../config.js";
import type { Page } from "../cms.js";
import { resolveBlocks, type BlockGate, type BlockRegistry, type ResolvedBlock } from "../blocks/schema.js";
import { bindBlocks, pageScope, queryScope, siteScope } from "../blocks/bind.js";
import { readBindings } from "../blocks/bindings.js";
import { getGlobals } from "../site.js";
import { getViewer, viewerEntryReader, viewerReader, viewerScope } from "../viewer.js";
import { admittedViewer, withGates, withoutGated } from "../blocks/gated.js";

/*
 * Apart from the page screen so a collection index can render its `indexPage` (#126): the page
 * screen imports the collection screens, so the collection screens cannot import it back.
 */

export type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * A page's blocks: resolved against the registry, then bound and expanded.
 *
 * Every scope is a thunk, so a page that binds nothing reads nothing. That matters for `site`,
 * which is a CMS read, and for `query`, which makes the route dynamic.
 */
export async function pageBlocks(
    config: PressConfig,
    page: Page,
    registry: BlockRegistry,
    options: {
        perViewer?: boolean;
        searchParams?: SearchParams;
        scope?: string;
        item?: Record<string, unknown>;
        /** Filled with each block id the list repeats. See `ResolveOptions.sharedIds`. */
        sharedIds?: Set<string>;
        /**
         * Set to true when a gate refused this viewer a block. A list that comes back empty for that
         * reason is still a layout the author wrote, which is not the same as a list that never had a
         * block to draw.
         */
        refusal?: { refused: boolean };
    } = {},
): Promise<ResolvedBlock[]> {
    if (!Array.isArray(page.blocks) || page.blocks.length === 0) return [];
    const blocks = resolveBlocks(page.blocks, registry, {
        perViewer: options.perViewer === true,
        ...(options.sharedIds ? { sharedIds: options.sharedIds } : {}),
    });
    const bound = await bindBlocks(blocks, {
        config,
        registry,
        scope: options.scope,
        scopes: {
            site: async () => siteScope(config, await getGlobals(config)),
            page: () => pageScope(page),
            ...(options.item ? { item: () => options.item! } : {}),
            // Only where the output is never cached, and only when the site turned sessions on.
            ...(options.perViewer && config.viewerSessions === true ? { viewer: async () => viewerScope(await getViewer(config)) } : {}),
            ...(options.searchParams ? { query: async () => queryScope(await options.searchParams!) } : {}),
        },
        // A table that reads as the viewer. Only where the output is never cached.
        ...(options.perViewer && config.viewerSessions === true
            ? { viewerReader: () => viewerReader(config), viewerEntryReader: () => viewerEntryReader(config) }
            : {}),
        // The same check a gated block makes when it draws, asked before its wrapper is made so a
        // refused block leaves no wrapper behind. With sessions off there is no viewer, so every
        // gate refuses, which is what the block's own check would say.
        ...(options.perViewer
            ? {
                  canSee: async (gate: BlockGate) => {
                      const admitted = (await admittedViewer(config, gate)) !== null;
                      if (!admitted && options.refusal) options.refusal.refused = true;
                      return admitted;
                  },
              }
            : {}),
        // Reported, never thrown, and never shown to a visitor: a renamed field is something the
        // person editing the page has to see, and nothing a reader can act on. Where they see it is
        // barakoBrew, over `createBindingReportRoute`; this line is for whoever has the log.
        onProblem: (problem) => {
            // A signed-out viewer has no value, and that is every anonymous request, not a typo.
            if (readBindings(problem.binding)[0]?.scope === "viewer") return;
            console.warn(
                `blocks: ${problem.binding} on page "${page.slug || page.id}" is ${problem.reason}` +
                    (problem.block ? ` (${problem.block}.${problem.field})` : ""),
            );
        },
    });
    return options.perViewer ? withGates(config, bound) : withoutGated(bound);
}
