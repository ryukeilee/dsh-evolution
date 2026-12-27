// The official package is imported as a namespace, never through named
// imports: the entry-YAML surface was renamed across the supported range.
// `@deepseek-ai/cordis-plugin-include` <= 1.1.0 exports `entryListSchema` (a
// js-yaml schema) and no parse/serialize functions, while 1.2.0 and 1.3.0
// removed `entryListSchema` and export `parseEntryYaml()` /
// `stringifyEntryYaml()`. A named import of either name is resolved at link
// time, so requesting one of them fails the whole bundle on the other version
// before any code runs. The namespace import always links;
// `resolveEntryYamlCodec()` then selects the codec the installed package
// really provides.
import * as OfficialInclude from '@deepseek-ai/cordis-plugin-include';
import yaml from 'js-yaml';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { fiberIsActive, INCLUDE_ENTRY_YAML_CODEC } from './cordis-compat.js';

const Include = OfficialInclude.default;

/** The existing refusal for a composition that is not an entry list. */
function assertEntryList(entries) {
  if (!Array.isArray(entries)) throw new Error('Evolution promoted composition must be an entry list');
  return entries;
}

function codecSurfaceError(message) {
  const error = new Error(message);
  error.code = 'E_INCLUDE_YAML_CODEC';
  return error;
}

/**
 * Select the entry-YAML codec the installed official Include actually exports.
 *
 * Pure: no I/O, no host access, no package import — the namespace is handed in
 * by `mountIncludeTree()` at mount time, which is what keeps the selection
 * testable against the two real published versions.
 *
 * * both `parseEntryYaml` and `stringifyEntryYaml` are functions -> use the two
 *   official functions verbatim (`1.2`). They are the Include's own dialect, so
 *   re-implementing them with js-yaml would silently accept input the Include
 *   rejects (unknown tags and unresolved aliases are failures there).
 * * otherwise, an exported `entryListSchema` -> the pre-1.2 binding: js-yaml
 *   `load`/`dump` over that schema (`1.1`), byte-for-byte the prior behaviour.
 * * anything else is unrecognizable. It is reported as an error naming the
 *   missing export instead of degrading to a default YAML schema, because a
 *   silently different dialect would accept a composition the Include cannot
 *   actually mount.
 *
 * `parse` keeps the "must be an entry list" refusal, so callers (refresh, the
 * durable-promotion verifier, the health checks) see the same contract on both
 * versions.
 */
export function resolveEntryYamlCodec(namespace) {
  const parseEntryYaml = namespace?.parseEntryYaml;
  const stringifyEntryYaml = namespace?.stringifyEntryYaml;
  const entryListSchema = namespace?.entryListSchema;
  const missingOfficial = [
    typeof parseEntryYaml === 'function' ? null : 'parseEntryYaml',
    typeof stringifyEntryYaml === 'function' ? null : 'stringifyEntryYaml',
  ].filter(Boolean);
  if (missingOfficial.length === 0) {
    return Object.freeze({
      version: INCLUDE_ENTRY_YAML_CODEC.PARSE_ENTRY_YAML,
      binding: 'parseEntryYaml()/stringifyEntryYaml()',
      parse: content => assertEntryList(parseEntryYaml(content)),
      stringify: entries => stringifyEntryYaml(entries),
    });
  }
  if (missingOfficial.length === 1) {
    throw codecSurfaceError(`Evolution official Include exposes an incomplete entry-YAML codec: missing ${missingOfficial[0]}()`);
  }
  if (entryListSchema) {
    return Object.freeze({
      version: INCLUDE_ENTRY_YAML_CODEC.ENTRY_LIST_SCHEMA,
      binding: 'entryListSchema + js-yaml load/dump',
      parse: content => assertEntryList(yaml.load(content, { schema: entryListSchema })),
      stringify: entries => yaml.dump(entries, { schema: entryListSchema }),
    });
  }
  throw codecSurfaceError('Evolution official Include exposes no entry-YAML codec: neither parseEntryYaml()/stringifyEntryYaml() nor entryListSchema is exported');
}

// Use the official constructor/lifecycle; never synthesize loader entries on
// the profile tree or write profile node_modules. Subclassing captures the
// public Include instance without reaching into Cordis's private instances.
//
// Entry lookup goes through the loader's public `EntryTree.resolve(rowId)`
// ("Resolve an entry by id, including nested ids") instead of reading
// `EntryTree.store` directly, and fiber health goes through
// `fiberIsActive()` (documented lifecycle fields) instead of the
// `FiberState.ACTIVE` numeric literal, which is a `const enum` that the
// published runtime erases.
//
// `mountIncludeTree()` is the generic, host-free part: it mounts exactly one
// official Include child over one composition file and returns the live-tree
// operations the caller needs. The Desktop kernel (`mountPromotedInclude`) and
// the lightweight cross-entry consumer (`lib/promoted-consumer.js`) both use
// it, so there is one implementation of the official mounting contract.
export async function mountIncludeTree(ctx, { path: compositionPath, initial = [] } = {}) {
  if (typeof compositionPath !== 'string' || compositionPath === '') throw new Error('Evolution Include requires a composition path');
  // Resolved before any child is created: an install whose YAML surface is
  // unrecognizable must fail the mount without leaving an Include child behind.
  const codec = resolveEntryYamlCodec(OfficialInclude);
  let tree;
  class EvolutionIncludeTree extends Include {
    constructor(context, config) {
      super(context, config);
      tree = this;
    }
  }
  let child;
  try {
    child = ctx.plugin(EvolutionIncludeTree, {
      path: pathToFileURL(compositionPath).href,
      initial,
    });
  } catch (error) {
    // Cordis rejects effect creation before registering a child when the
    // requesting context is inactive. There is no child to dispose here.
    if (error?.code === 'INACTIVE_EFFECT' && ctx.fiber?.uid === null) error.consumerRetrySafe = true;
    throw error;
  }
  try {
    await child.await();
    if (!tree || !fiberIsActive(child)) throw new Error('Evolution official Include did not activate');
    await tree.await();
    // `refresh()` is the durable commit seam this adapter drives after a
    // rollback/install; require the mounted Include instance to expose it so a
    // host that removed the method is rejected at mount instead of at commit.
    if (typeof tree.refresh !== 'function') throw new Error('Evolution official Include exposes no refresh()');
  } catch (error) {
    // Do not leave a failed Include child behind when its caller retries.
    try {
      await child.dispose();
      try { await child.await(); } catch (settledError) {
        // Fiber.await() retains the original startup error after successful
        // disposal. Only that exact error is compatible with cleanup proof.
        if (settledError !== error) throw settledError;
      }
      if (child.uid === null && error?.code === 'INACTIVE_EFFECT') error.consumerRetrySafe = true;
    } catch { /* Unproven cleanup must never authorize another mount. */ }
    throw error;
  }
  const parse = codec.parse;
  /** Resolve one loaded row through the loader's public API. */
  const resolveRow = (rowId) => {
    if (typeof tree.resolve !== 'function') throw new Error('Evolution official Include has no public entry resolver');
    try {
      return tree.resolve(rowId);
    } catch {
      return undefined;
    }
  };
  const refresh = async () => {
    // Include.refresh deliberately swallows file errors; validate first and
    // compare after refresh so a last-good-tree fallback cannot masquerade as
    // a successful durable commit.
    const entries = parse(await fs.readFile(compositionPath, 'utf8'));
    const liveRows = Array.isArray(tree.root?.data) ? tree.root.data : null;
    if (!liveRows) throw new Error('Evolution Include live entry list is unreadable; refusing to treat the refresh as committed');
    // The loader removes a dropped row with `EntryGroup.remove()`, which calls
    // `entry.fiber?.dispose()` and deletes the store slot without awaiting it,
    // so `EntryTree.await()` can no longer observe that entry's unload. Capture
    // the active fibers first and join them explicitly after the refresh.
    const detaching = [];
    for (const row of liveRows) {
      const entry = resolveRow(row?.id);
      if (!entry?.fiber || !fiberIsActive(entry.fiber)) continue;
      // A started fiber that cannot be awaited cannot be proven to have
      // finished its disposer, so the refresh is not reported as settled.
      if (typeof entry.fiber.await !== 'function') {
        throw new Error(`Evolution Include entry ${row?.id} exposes no awaitable fiber; refusing to report a settled refresh`);
      }
      detaching.push({ id: row?.id, fiber: entry.fiber });
    }
    await tree.refresh();
    await tree.await();
    // A row that is still mounted kept its fiber, so its disposal never began;
    // every other captured fiber was disposed by the refresh and must settle
    // before the caller may delete the journal or the plugin directory.
    for (const { id, fiber } of detaching) {
      if (resolveRow(id)?.fiber === fiber) continue;
      try { await fiber.await(); } catch (error) {
        throw new Error(`Evolution Include entry ${id} did not finish its disposal: ${error?.message || error}`);
      }
    }
    if (!Array.isArray(tree.root?.data)) {
      throw new Error('Evolution Include live entry list is unreadable; refusing to treat the refresh as committed');
    }
    if (!isDeepStrictEqual(tree.root.data, entries)) {
      throw new Error('Evolution Include retained a stale tree');
    }
  };
  return {
    parse,
    stringify: codec.stringify,
    refresh,
    // Recorded once from the live tree so the doctor can report exactly which
    // loader members this mount actually used, instead of probing a shape that
    // may not be reachable from the doctor's own module resolution.
    capabilities: {
      entryResolver: typeof tree.resolve === 'function',
      treeAwait: typeof tree.await === 'function',
      refresh: typeof tree.refresh === 'function',
      liveRootEntries: Array.isArray(tree.root?.data),
      // Which entry-YAML binding this mount resolved ('1.1' = entryListSchema +
      // js-yaml, '1.2' = the official parseEntryYaml/stringifyEntryYaml pair
      // shared by Include 1.2.0 and 1.3.0), recorded so the doctor reports the
      // codec in use instead of a guess.
      entryYamlCodec: codec.version,
    },
    /** Public row lookup for callers that must verify their own rows. */
    resolveEntry(rowId) {
      return resolveRow(rowId);
    },
    /**
     * Exact entry list the official child actually loaded from the composition.
     *
     * `refresh()` validates the file it reads, but a writer can replace the
     * file between that read and a caller's own check. Callers that rebuild a
     * subtree compare this live list with the list they intended to install,
     * so a stale reader can never be mistaken for a settled tree.
     */
    liveEntries() {
      return Array.isArray(tree.root?.data) ? structuredClone(tree.root.data) : null;
    },
    async verify(rowId, moduleUrl) {
      await refresh();
      const entry = resolveRow(rowId);
      if (!entry || entry.options.name !== moduleUrl || entry.disabled) {
        throw new Error(`Evolution promoted Include entry is not active: ${rowId}`);
      }
      if (typeof entry.fiber?.await === 'function') {
        // Settle any in-flight load/unload so the activity decision below is
        // made on a stable fiber; a failed startup is reported as inactive
        // with its own cause instead of a bare "not active".
        try { await entry.fiber.await(); } catch (error) {
          throw new Error(`Evolution promoted Include entry is not active: ${rowId} (${error?.message || error})`);
        }
      }
      if (!fiberIsActive(entry.fiber)) throw new Error(`Evolution promoted Include entry is not active: ${rowId}`);
      return { officialInclude: true, active: true };
    },
    async health(rowId, moduleUrl) {
      await this.verify(rowId, moduleUrl);
      const fiber = resolveRow(rowId)?.fiber;
      if (!fiber) throw new Error(`Evolution promoted Include entry disappeared during the health check: ${rowId}`);
      // Dependencies must actually be bound in the promoted entry's scope,
      // not merely declared or bound in the requesting agent's context.
      const dependenciesPresent = Object.keys(fiber.inject || {}).every(name => Boolean(fiber.ctx.get(name)));
      return { componentHealth: 'active', dependenciesPresent };
    },
    /**
     * Official Fiber disposal of the Include child, then settle its whole tree.
     * The child owns the mounted rows, so this is the one disposal path.
     */
    async dispose() {
      if (typeof child.dispose !== 'function') throw new Error('Evolution official Include exposes no Fiber disposal');
      await child.dispose();
      if (typeof child.await === 'function') await child.await();
      else await tree.await();
    },
  };
}

/** Desktop kernel adapter over the canonical `promoted.cordis.yml`. */
export async function mountPromotedInclude(ctx, paths) {
  return mountIncludeTree(ctx, { path: paths.compositionPath, initial: [] });
}
