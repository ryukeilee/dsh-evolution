// Child-process probe for the official Include entry-YAML surface.
//
// The two published versions cannot live in one npm tree: 1.1.0 requires
// `@deepseek-ai/cordis ~4.1.0` and 1.2.0 requires `~4.2.0`, so a single install
// resolves one of them (ERESOLVE). The fixture prefixes under this directory
// therefore each hold a complete, real install, and this probe boots one of
// them in an isolated process:
//
//   node test/fixtures/include-compat/codec-probe.mjs --version 1.2.0 --repo <repo>
//
// `module.registerHooks()` remaps the three official specifiers to that
// prefix's real package entries, so `lib/promotion-include.js` links against the
// installed version exactly as it would inside a host profile. No package is
// mocked and nothing is copied: the probe imports the shipped files by URL.
//
// Everything asserted about the run is printed as one JSON object on stdout.
// A child that cannot even reach that point prints `{ "error": ... }` and exits
// non-zero, so the parent test can quote the real failure.
import { registerHooks } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index], process.argv[index + 1]);
const version = args.get('--version');
const repoRoot = args.get('--repo');
if (!version || !repoRoot) throw new Error('codec-probe requires --version <version> and --repo <repo root>');

const fixturePrefix = path.join(repoRoot, 'test', 'fixtures', 'include-compat', version);

/** The real entry file of an installed official package in this prefix. */
async function packageEntry(name) {
  const dir = path.join(fixturePrefix, 'node_modules', '@deepseek-ai', name);
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
  const exported = manifest.exports?.['.'];
  const relative = typeof exported === 'string' ? exported : exported?.default ?? manifest.main ?? 'lib/index.js';
  return pathToFileURL(path.join(dir, relative)).href;
}

const INCLUDE = '@deepseek-ai/cordis-plugin-include';
const targets = {
  '@deepseek-ai/cordis': await packageEntry('cordis'),
  '@deepseek-ai/cordis-plugin-loader': await packageEntry('cordis-plugin-loader'),
  [INCLUDE]: await packageEntry('cordis-plugin-include'),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (targets[specifier]) return { url: targets[specifier], shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

/** Import a data: module and report whether it linked. */
async function attemptImport(source) {
  try {
    const namespace = await import(`data:text/javascript,${encodeURIComponent(source)}`);
    return { linked: true, exported: Object.keys(namespace).sort() };
  } catch (error) {
    return { linked: false, name: error?.constructor?.name ?? null, message: String(error?.message ?? error).split('\n')[0] };
  }
}

async function probe() {
  const result = {
    version,
    packages: {
      include: targets[INCLUDE],
      cordis: targets['@deepseek-ai/cordis'],
      loader: targets['@deepseek-ai/cordis-plugin-loader'],
    },
  };

  // 1. The pre-1.2 source line, imported the way the old adapter did it. Both
  //    forms are recorded: the direct URL (this fixture's real entry file) and
  //    the bare specifier (what lib/promotion-include.js asks for).
  result.directNamedImport = await attemptImport(`import Include, { entryListSchema } from ${JSON.stringify(targets[INCLUDE])}; export default [typeof Include, typeof entryListSchema];`);
  result.bareNamedImport = await attemptImport("import Include, { entryListSchema } from '@deepseek-ai/cordis-plugin-include'; export default [typeof Include, typeof entryListSchema];");

  // 2. The namespace import our module uses, and the codec it resolves.
  const includeNamespace = await import(targets[INCLUDE]);
  result.includeExports = Object.keys(includeNamespace).sort();
  result.includeSurface = {
    defaultIsConstructor: typeof includeNamespace.default === 'function',
    entryListSchema: typeof includeNamespace.entryListSchema,
    parseEntryYaml: typeof includeNamespace.parseEntryYaml,
    stringifyEntryYaml: typeof includeNamespace.stringifyEntryYaml,
    entryYamlErrorPosition: typeof includeNamespace.entryYamlErrorPosition,
  };
  const lib = await import(pathToFileURL(path.join(repoRoot, 'lib', 'promotion-include.js')).href);
  const codec = lib.resolveEntryYamlCodec(includeNamespace);
  result.codec = { version: codec.version, binding: codec.binding };

  // 3. A real mount over a real composition with this prefix's Cordis, loader
  //    and Include: the codec has to work inside the official lifecycle, not
  //    only in isolation.
  const cordisNamespace = await import('@deepseek-ai/cordis');
  const { Context, Service } = cordisNamespace;
  // Record the Cordis generation surfaces this bundle relies on: fiber
  // lifecycle fields (4.3's committed/signal/task beside inertia), EventOptions
  // object handling, and associated service-name normalization ('.' -> ':').
  // 1.1.0/1.2.0 fixtures run older Cordis releases, so only report what the
  // installed package actually exposes.
  {
    const cordisProbe = new Context();
    class ProbeService extends Service { constructor(c) { super(c, 'probeService'); } }
    const fiber = cordisProbe.plugin(ProbeService);
    await fiber.await();
    const order = [];
    cordisProbe.on('probe/event', () => order.push('normal'));
    cordisProbe.on('probe/event', () => order.push('prepend'), { prepend: true });
    cordisProbe.emit('probe/event');
    const normalize = typeof cordisNamespace.normalizeServiceName === 'function'
      ? cordisNamespace.normalizeServiceName : null;
    const cordisManifest = JSON.parse(await fs.readFile(path.join(fixturePrefix, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'), 'utf8'));
    result.cordisSurface = {
      version: cordisManifest.version,
      committedOnFiber: 'committed' in fiber,
      storeOnFiber: 'store' in fiber,
      inertiaOnFiber: 'inertia' in fiber,
      signalOnFiber: 'signal' in fiber,
      taskOnFiber: typeof fiber.task === 'function',
      eventOptionOrder: order,
      normalizeServiceName: normalize === null ? null : {
        legacyDot: normalize('tools.ptc-only'),
        colon: normalize('tools:ptc-only'),
      },
    };
  }
  const Loader = (await import('@deepseek-ai/cordis-plugin-loader')).default;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `include-codec-probe-${version}-`));
  try {
    const pluginDir = path.join(root, 'promoted', 'dsh-evolution-promoted-aaaaaaaaaaaa');
    await fs.mkdir(path.join(pluginDir, 'lib'), { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'dsh-evolution-promoted-aaaaaaaaaaaa', main: 'lib/index.js', type: 'module' }));
    await fs.writeFile(path.join(pluginDir, 'lib', 'index.js'), 'export const name = "promoted";\nexport function apply() {}\n');
    const moduleUrl = pathToFileURL(path.join(pluginDir, 'lib', 'index.js')).href;
    const rowId = 'evolution-promoted-aaaaaaaaaaaa';
    const compositionPath = path.join(root, 'promoted.cordis.yml');
    await fs.writeFile(compositionPath, `- id: ${rowId}\n  name: ${JSON.stringify(moduleUrl)}\n`);

    const ctx = new Context();
    await ctx.plugin(Loader, {}).await();
    const runtime = await lib.mountIncludeTree(ctx, { path: compositionPath, initial: [] });
    result.mount = { capabilities: runtime.capabilities };
    result.mount.verify = await runtime.verify(rowId, moduleUrl);
    // `!!js` round-trip through the mounted adapter's own parse/stringify pair.
    const expressionRows = runtime.parse('- id: expression\n  name: !!js process.env.EVOLUTION_PROBE\n');
    result.mount.expressionRow = expressionRows[0]?.name ?? null;
    result.mount.stringifyRoundTrip = runtime.parse(runtime.stringify(expressionRows));
    // refresh() compares the live tree with the file it just validated, so the
    // added row has to appear in both.
    const secondModule = path.join(root, 'promoted', 'dsh-evolution-promoted-bbbbbbbbbbbb', 'lib', 'index.js');
    await fs.mkdir(path.dirname(secondModule), { recursive: true });
    await fs.writeFile(path.join(path.dirname(secondModule), '..', 'package.json'), JSON.stringify({ name: 'dsh-evolution-promoted-bbbbbbbbbbbb', main: 'lib/index.js', type: 'module' }));
    await fs.writeFile(secondModule, 'export const name = "second";\nexport function apply() {}\n');
    await fs.appendFile(compositionPath, `- id: evolution-promoted-bbbbbbbbbbbb\n  name: ${JSON.stringify(pathToFileURL(secondModule).href)}\n`);
    await runtime.refresh();
    result.mount.refreshedRows = runtime.liveEntries().length;
    result.mount.verifyAfterRefresh = await runtime.verify(rowId, moduleUrl);
    await runtime.dispose();
    result.mount.disposed = true;
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
  return result;
}

try {
  process.stdout.write(JSON.stringify(await probe()));
} catch (error) {
  process.stdout.write(JSON.stringify({ version, error: { name: error?.constructor?.name ?? null, message: String(error?.message ?? error), stack: String(error?.stack ?? '') } }));
  process.exitCode = 1;
}
