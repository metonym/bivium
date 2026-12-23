import { type Barrel, parseBarrel } from "./barrel.ts";
import { inRoot, type ResolvedConfig, type ResolvedSuite } from "./config.ts";
import { globToRegExp, matcher } from "./glob.ts";
import {
  createResolver,
  owner,
  type PackageJson,
  type Packages,
} from "./resolve.ts";
import {
  extract,
  type Extraction,
  finish,
  formatOf,
  gotoUrl,
  SCANNED,
} from "./scan.ts";
import { QUERY, type Scan, UNDECLARED_READS } from "./syntax.ts";
import type { TsConfigs } from "./tsconfig.ts";

// Static file-level dependency graph. A node is a repo-relative file, a
// barrel name (`src/index.js#Button`), or an external package
// (`pkg:svelte`, `pkg:node:fs`). The graph must never miss an edge, so a
// file whose dependencies it can't read lists why in `unknown`, and counts
// as depending on every change.
export interface FileDeps {
  // Nodes this one imports.
  files: Set<string>;
  // Globs of files this one depends on, transitively.
  patterns: RegExp[];
  // Globs of files read as text; only a direct change to one counts.
  reads: RegExp[];
  // Globs of files whose names it lists (`@lists`): only adding or deleting
  // one counts.
  lists?: RegExp[];
  // The `patterns` an `@depends-on-each` spells, for a plan to pass the
  // test the matches a change reaches. The walk follows them as patterns.
  cases?: RegExp[];
  // Why this file's dependencies can't be known; non-empty = everything.
  unknown: string[];
  // For a barrel whose names bind precisely: name → files it exports.
  barrel?: Map<string, string[]>;
  // For `why` alone, which names each edge: the `files` only a `goto()`
  // opens, and the `patterns` an `@depends-on` or the config's `edges`
  // spells (the rest are `import.meta.glob`s). The walk ignores them.
  pages?: Set<string>;
  patternKinds?: Map<RegExp, "depends-on" | "edges">;
  // The `files` that are a suite's setup files, for a test.
  setup?: Set<string>;
  // The `files` only type-only edges reach: `import type`, `export type …
  // from`, JSDoc types, and any edge to or from a declaration file. A walk
  // for a suite that can't observe types skips them.
  types?: Set<string>;
}

export type Graph = Map<string, FileDeps>;

interface BuildOptions {
  config: ResolvedConfig;
  packages: Packages;
  tsconfigs?: TsConfigs | undefined;
}

const leaf = (): FileDeps => ({
  files: new Set(),
  patterns: [],
  reads: [],
  unknown: [],
});

const LEADING_DOT_SLASH = /^\.\//;
const JS_SPECIFIER = /\.[cm]?jsx?$/;
// Nothing that runs loads a declaration file (`x.d.ts`, `x.d.mts`,
// `x.d.cts`, or `x.d.css.ts` for any extension), so an edge to or from one
// is type-only.
export const DECLARATION: RegExp = /\.d(?:\.[^/.]+)?\.[cm]?ts$/;

function addPattern(
  deps: FileDeps,
  pattern: RegExp,
  kind: "glob" | "depends-on" | "edges",
) {
  deps.patterns.push(pattern);
  if (kind === "glob") return;
  deps.patternKinds ??= new Map();
  deps.patternKinds.set(pattern, kind);
}

function addCause(deps: FileDeps, cause: string): void {
  if (!deps.unknown.includes(cause)) deps.unknown.push(cause);
}

function addPages(deps: FileDeps, pages: readonly string[]): void {
  for (const page of pages) {
    if (!deps.files.has(page)) {
      deps.pages ??= new Set();
      deps.pages.add(page);
    }
    deps.files.add(page);
  }
}

const NON_LITERAL_GOTO = "non-literal goto(";

// The causes a `hermetic` file vouches for: what it reads or imports this
// way is never a file of the repository.
const HERMETIC_CAUSES = new Set([
  UNDECLARED_READS,
  "non-literal dynamic import",
]);

// Webpack's `sideEffects` globs: one without a `/` matches at any depth;
// one with a `/` is relative to the package's directory.
function sideEffectful(
  owning: [string, PackageJson] | undefined,
): (path: string) => boolean {
  const sideEffects = owning?.[1].sideEffects;
  if (sideEffects === false) return () => false;
  if (!Array.isArray(sideEffects)) return () => true;
  const dir = owning?.[0] ?? ".";
  return matcher(
    sideEffects.map((glob) => {
      if (!glob.includes("/")) return `**/${glob}`;
      const path = glob.replace(LEADING_DOT_SLASH, "");
      return dir === "." ? path : `${dir}/${path}`;
    }),
  );
}

function gotoSuite(
  config: ResolvedConfig,
  path: string,
): ResolvedSuite | undefined {
  return config.suites.find(
    (suite) =>
      suite.urls.length > 0 && suite.roots.some((root) => inRoot(path, root)),
  );
}

function mapUrl(suite: ResolvedSuite, url: string): string[] | undefined {
  for (const { key, targets } of suite.urls) {
    const star = key.indexOf("*");
    if (star === -1) {
      if (url === key) return targets;
      continue;
    }
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (url.startsWith(prefix) && url.endsWith(suffix)) {
      const match = url.slice(prefix.length, url.length - suffix.length);
      return targets.map((target) => target.replaceAll("*", match));
    }
  }
  return undefined;
}

export function gotoPage(
  config: ResolvedConfig,
  path: string,
  argument: string,
): string[] | undefined {
  const suite = gotoSuite(config, path);
  const url = gotoUrl(argument);
  return suite === undefined || url === undefined
    ? undefined
    : mapUrl(suite, url.replace(QUERY, ""));
}

export function buildGraph(
  sources: Map<string, string>,
  options: BuildOptions,
): Graph {
  const extractions = new Map<string, Extraction>();
  for (const [path, source] of sources) {
    if (SCANNED.test(path)) {
      extractions.set(path, extract(formatOf(path), source));
    }
  }
  return graphFrom(sources.keys(), extractions, options);
}

// The graph of `files`, from the extractions of the ones the scanner reads
// (`SCANNED`); the rest are leaves, never read. Resolution runs every
// time: it depends on which files exist.
export function graphFrom(
  files: Iterable<string>,
  extractions: Map<string, Extraction>,
  { config, packages, tsconfigs }: BuildOptions,
): Graph {
  const graph: Graph = new Map();
  const paths = [...files];
  const exists = new Set(paths);
  const resolve = createResolver({
    files: exists,
    config,
    packages,
    tsconfigs,
  });
  const scans = new Map<string, Scan>();
  const barrels = new Map<string, Barrel>();
  for (const path of paths) {
    const extraction = extractions.get(path);
    if (!extraction) continue;
    const gotos = gotoSuite(config, path) !== undefined;
    scans.set(path, finish(path, extraction, { gotos }));
    if (extraction.barrel && config.isBarrel(path)) {
      barrels.set(path, extraction.barrel);
    }
  }

  // A named import binds to a barrel name only when the owning package
  // declares `sideEffects`: otherwise importing one name runs every module.
  const named = new Map<string, Map<string, string[]>>();
  const effects = new Map<string, string[]>();
  const nameUnknown = new Map<string, string[]>();
  for (const [path, barrel] of barrels) {
    const effectful = sideEffectful(owner(packages, path));
    if (effectful(path)) continue;
    const resolveTarget = (specifier: string) => {
      const resolved = resolve(path, specifier);
      return resolved && "files" in resolved ? resolved.files : undefined;
    };
    // A re-exported module with side effects runs on any import from the
    // barrel, so every name's node depends on it.
    const always: string[] = [];
    for (const specifier of [...barrel.names.values(), ...barrel.stars]) {
      for (const file of resolveTarget(specifier) ?? []) {
        if (effectful(file) && !always.includes(file)) always.push(file);
      }
    }
    const names = new Map<string, string[]>();
    for (const [name, specifier] of barrel.names) {
      const targets = resolveTarget(specifier);
      if (!targets) {
        nameUnknown.set(`${path}#${name}`, [`unresolved "${specifier}"`]);
      }
      names.set(name, targets ?? []);
    }
    named.set(path, names);
    effects.set(path, always);
  }

  const external = new Set<string>();
  for (const path of paths) {
    const found = scans.get(path);
    if (!found) {
      graph.set(path, leaf());
      continue;
    }
    const deps = leaf();
    // Nodes some import that runs reaches, and nodes only types reach.
    const valued = new Set<string>();
    const typed = new Set<string>();
    const declaration = DECLARATION.test(path);
    for (const { specifier, names, type } of found.imports) {
      const resolved = resolve(path, specifier);
      const add = (node: string) => {
        deps.files.add(node);
        const erased = type === true || declaration || DECLARATION.test(node);
        (erased ? typed : valued).add(node);
      };
      if (resolved === undefined) {
        // `import` and `vi.mock()` of one specifier are one cause.
        addCause(deps, `unresolved "${specifier}"`);
      } else if ("pkg" in resolved) {
        add(`pkg:${resolved.pkg}`);
        external.add(`pkg:${resolved.pkg}`);
      } else {
        // `./x.js` with only `x.d.ts` there: what runs is a file the graph
        // doesn't have, such as a build's ignored output.
        if (
          type !== true &&
          !declaration &&
          JS_SPECIFIER.test(specifier.replace(QUERY, "")) &&
          resolved.files.every((file) => DECLARATION.test(file))
        ) {
          addCause(deps, `only declarations for "${specifier}"`);
        }
        const nodes = resolved.files.flatMap((file) => {
          const barrel = names && named.get(file);
          if (!barrel || !names) return [file];
          // Unknown names (types, typos) fall back to the whole barrel.
          return names.map((name) =>
            barrel.has(name) ? `${file}#${name}` : file,
          );
        });
        for (const node of nodes) add(node);
      }
    }
    for (const node of typed) {
      if (valued.has(node)) continue;
      deps.types ??= new Set();
      deps.types.add(node);
    }
    deps.unknown.push(
      ...(config.isHermetic(path)
        ? found.unknown.filter((cause) => !HERMETIC_CAUSES.has(cause))
        : found.unknown),
    );
    for (const glob of found.globs) {
      addPattern(deps, globToRegExp(glob), "glob");
    }

    const suite = found.gotos.length > 0 ? gotoSuite(config, path) : undefined;
    if (suite) {
      for (const argument of found.gotos) {
        const url = gotoUrl(argument);
        // Its `@depends-on` names what the file needs that the graph
        // can't read, the pages it opens included.
        if (url === undefined && found.dependsOn.length === 0) {
          deps.unknown.push(`${NON_LITERAL_GOTO}${argument})`);
        }
        if (url === undefined || url === "about:blank") continue;
        const mapped = mapUrl(suite, url.replace(QUERY, ""));
        // The page must exist; what else it loads (layouts) counts when
        // it does.
        if (mapped === undefined) deps.unknown.push(`goto("${url}")`);
        else if (exists.has(mapped[0] ?? "")) {
          addPages(
            deps,
            mapped.filter((file) => exists.has(file)),
          );
        } else deps.unknown.push(`missing fixture "${url}"`);
      }
    }

    for (const glob of found.dependsOn) {
      addPattern(deps, globToRegExp(glob), "depends-on");
    }
    if (found.dependsOnEach.length > 0) {
      deps.cases = found.dependsOnEach.map(globToRegExp);
    }
    for (const glob of found.reads) deps.reads.push(globToRegExp(glob));
    if (found.lists.length > 0) deps.lists = found.lists.map(globToRegExp);
    const names = named.get(path);
    if (names) deps.barrel = names;
    graph.set(path, deps);
  }

  for (const [path, names] of named) {
    for (const [name, targets] of names) {
      const id = `${path}#${name}`;
      graph.set(id, {
        ...leaf(),
        files: new Set([...targets, ...(effects.get(path) ?? [])]),
        unknown: nameUnknown.get(id) ?? [],
      });
    }
  }
  for (const id of external) graph.set(id, leaf());
  // Every test of a suite depends on its setup files, as the runner loads
  // them first.
  for (const suite of config.suites) {
    const setup = [...paths.filter(suite.isSetup), ...suite.setupPackages];
    if (setup.length === 0) continue;
    for (const node of suite.setupPackages) {
      if (!graph.has(node)) graph.set(node, leaf());
    }
    for (const path of paths) {
      const deps = suite.isTest(path) ? graph.get(path) : undefined;
      if (!deps) continue;
      for (const file of setup) {
        if (file === path) continue;
        // The runner loads it, whatever else the test imports it as.
        deps.types?.delete(file);
        deps.files.add(file);
        deps.setup ??= new Set();
        deps.setup.add(file);
      }
    }
  }
  // Generated files depend on their inputs, whether they're tracked or
  // only referenced.
  for (const deps of [...graph.values()]) {
    for (const file of deps.files) {
      if (!graph.has(file) && isGenerated(config, file))
        graph.set(file, leaf());
    }
  }
  for (const [path, deps] of graph) {
    // An `edges` or `reads` key that names the file says what it reads, as
    // its own `@depends-on` or `@reads` would, and an `edges` key also what
    // pages it opens. One with a wildcard gives many files one input (each
    // test its snapshot) and vouches for none of their other reads.
    let depends = false;
    let declared = false;
    for (const edge of config.generated) {
      const inputs = edge.targets(path);
      if (!inputs) continue;
      depends ||= edge.exact;
      for (const input of inputs) addPattern(deps, input, "edges");
    }
    for (const read of config.reads) {
      const globs = read.targets(path);
      if (!globs) continue;
      declared ||= read.exact;
      deps.reads.push(...globs);
    }
    if (depends || declared) {
      deps.unknown = deps.unknown.filter(
        (cause) =>
          cause !== UNDECLARED_READS &&
          !(depends && cause.startsWith(NON_LITERAL_GOTO)),
      );
    }
  }
  return graph;
}

function isGenerated(config: ResolvedConfig, path: string) {
  return config.generated.some(({ pattern }) => pattern.test(path));
}

export function changedBarrelNames(
  before: Map<string, string[]>,
  after: Map<string, string[]>,
): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  const key = (files?: string[]) => files?.join("\0");
  return [...names].filter(
    (name) => key(before.get(name)) !== key(after.get(name)),
  );
}

// Names of the barrel at `path` as they were in `source` (its base
// version), resolved against the head graph. `undefined` when it wasn't a
// barrel, so every head name counts as changed.
export function baseBarrelNames(
  path: string,
  source: string | undefined,
  { config, packages, tsconfigs }: BuildOptions,
  graph: Graph,
): Map<string, string[]> | undefined {
  const barrel = source === undefined ? undefined : parseBarrel(path, source);
  if (!barrel) return undefined;
  const resolve = createResolver({
    files: new Set(graph.keys()),
    config,
    packages,
    tsconfigs,
  });
  const names = new Map<string, string[]>();
  for (const [name, specifier] of barrel.names) {
    const resolved = resolve(path, specifier);
    names.set(name, resolved && "files" in resolved ? resolved.files : []);
  }
  return names;
}

interface PatternGroup {
  re: RegExp;
  nodes: string[];
  kinds: Via["kind"][];
}

// Patterns by source, each tested once per path however many nodes declare
// it: an `edges` key that matches every test gives every test the same
// input. A pattern without a wildcard is a lookup.
interface Patterns {
  literal: Map<string, PatternGroup[]>;
  wild: PatternGroup[];
}

interface ReverseIndex {
  dependents: Map<string, string[]>;
  // `dependents` without the type-only edges, built when a walk asks.
  runtime?: Map<string, string[]>;
  globbers: Patterns;
  readers: Patterns;
  listers: Patterns;
  unknown: string[];
}

const indexes = new WeakMap<Graph, ReverseIndex>();

const REGEX_SYNTAX = "[](){}|*+?.^$";

function literalOf(re: RegExp): string | undefined {
  const { source } = re;
  if (!source.startsWith("^") || !source.endsWith("$")) return undefined;
  let path = "";
  for (let i = 1; i < source.length - 1; i++) {
    const char = source.charAt(i);
    if (char === "\\") path += source[++i];
    else if (REGEX_SYNTAX.includes(char)) return undefined;
    else path += char;
  }
  return path;
}

function patterns(): Patterns & {
  add: (re: RegExp, node: string, kind: Via["kind"]) => void;
} {
  const literal = new Map<string, PatternGroup[]>();
  const wild: PatternGroup[] = [];
  const bySource = new Map<string, PatternGroup>();
  return {
    literal,
    wild,
    add: (re, node, kind) => {
      let group = bySource.get(re.source);
      if (!group) {
        group = { re, nodes: [], kinds: [] };
        bySource.set(re.source, group);
        const path = literalOf(re);
        if (path === undefined) wild.push(group);
        else {
          const list = literal.get(path);
          list ? list.push(group) : literal.set(path, [group]);
        }
      }
      // A node that declares a pattern twice keeps the first kind.
      if (group.nodes.at(-1) === node) return;
      group.nodes.push(node);
      group.kinds.push(kind);
    },
  };
}

function reverseIndex(graph: Graph): ReverseIndex {
  const cached = indexes.get(graph);
  if (cached) return cached;
  const dependents = new Map<string, string[]>();
  const globbers = patterns();
  const readers = patterns();
  const listers = patterns();
  const unknown: string[] = [];
  for (const [path, deps] of graph) {
    for (const file of deps.files) {
      const list = dependents.get(file);
      list ? list.push(path) : dependents.set(file, [path]);
    }
    for (const re of deps.patterns) {
      globbers.add(re, path, deps.patternKinds?.get(re) ?? "glob");
    }
    for (const re of deps.reads) readers.add(re, path, "reads");
    for (const re of deps.lists ?? []) listers.add(re, path, "lists");
    if (deps.unknown.length > 0) unknown.push(path);
  }
  const index: ReverseIndex = {
    dependents,
    globbers,
    readers,
    listers,
    unknown,
  };
  indexes.set(graph, index);
  return index;
}

function runtimeDependents(
  graph: Graph,
  index: ReverseIndex,
): Map<string, string[]> {
  if (index.runtime) return index.runtime;
  const runtime = new Map<string, string[]>();
  for (const [path, deps] of graph) {
    for (const file of deps.files) {
      if (deps.types?.has(file)) continue;
      const list = runtime.get(file);
      list ? list.push(path) : runtime.set(file, [path]);
    }
  }
  index.runtime = runtime;
  return runtime;
}

export function reaches(
  graph: Graph,
  changed: Iterable<string>,
  match: (path: string) => boolean,
  options: Omit<WalkOptions, "until" | "parents"> = {},
): boolean {
  const reached = affectedBy(graph, changed, { ...options, until: match });
  for (const path of reached) if (match(path)) return true;
  return false;
}

// Walks from `changed` as a suite with each `types` setting would, each
// at most once.
export function walksByTypes(
  graph: Graph,
  changed: Iterable<string>,
  {
    seals,
    ...options
  }: Omit<WalkOptions, "types" | "sealed"> & { seals?: Seals } = {},
): (types: boolean) => Set<string> {
  const seeds = [...changed];
  const walks = new Map<boolean, Set<string>>();
  return (types) => {
    let walk = walks.get(types);
    if (!walk) {
      walk = affectedBy(graph, seeds, {
        ...options,
        types,
        ...(seals && { sealed: types ? seals.types : seals.runtime }),
      });
      walks.set(types, walk);
    }
    return walk;
  };
}

export function importersOf(graph: Graph, node: string): readonly string[] {
  return reverseIndex(graph).dependents.get(node) ?? [];
}

// How the walk reached a node, by what spells the edge: an import, a page
// a `goto()` opens, a module an HTML page loads (`script[src]`,
// `link[href]`, `iframe[src]` or an inline script's import), a barrel name
// a named import binds (`name`) and the file that exports it (`export`),
// an `import.meta.glob`, an `@depends-on`, the config's `edges`, a file it
// reads as text (`@reads` or the config's `reads`), or its unknown
// dependencies, so it depends on any change. Only `why` reads the kind:
// every kind is followed the same way.
export interface Via {
  from: string;
  kind:
    | "import"
    | "type"
    | "setup"
    | "goto"
    | "html"
    | "name"
    | "export"
    | "glob"
    | "depends-on"
    | "edges"
    | "reads"
    | "lists"
    | "unknown";
}

function fileKind(graph: Graph, dependent: string, node: string): Via["kind"] {
  if (dependent.includes("#")) return "export";
  const deps = graph.get(dependent);
  if (deps?.setup?.has(node)) return "setup";
  if (deps?.types?.has(node)) return "type";
  if (deps?.pages?.has(node)) return "goto";
  if (node.includes("#")) return "name";
  return dependent.endsWith(".html") ? "html" : "import";
}

// Seed → the only dependents it reaches, since no other can observe its
// edit (`edits.ts`).
export type Sealed = ReadonlyMap<string, ReadonlySet<string>>;

// A suite that runs code and one that checks types each need their own,
// since JSDoc is a type.
export interface Seals {
  runtime: Sealed;
  types: Sealed;
}

export interface WalkOptions {
  includeUnknown?: boolean;
  // Seeds no unknown node depends on: ignored files, which no test can
  // observe except through an edge the graph has.
  quiet?: Iterable<string>;
  // Whether to follow type-only edges: `false` for a suite that runs code.
  types?: boolean;
  // The seeds that add or delete a path: only they seed the files that
  // list them (`@lists`). Without it, every seed does, as for a reach.
  layout?: ReadonlySet<string>;
  // Whether `changed` seeds the files that read them as text. An unknown
  // node isn't a change, so what it puts on every change skips its readers.
  readers?: boolean;
  opaque?: (path: string) => boolean;
  // Seeds that reach only the dependents listed, until the walk reaches
  // one some other way: then its change is one any dependent can observe.
  // Their readers, globs and unknown nodes count as usual.
  sealed?: Sealed;
  // Stops the walk at the first node it matches, for a caller that only
  // asks whether one is reached.
  until?: (path: string) => boolean;
  // Filled with how each node other than a seed was first reached. The walk
  // is breadth-first, so following them back is a shortest chain.
  parents?: Map<string, Via>;
}

function leadsTo(
  parents: ReadonlyMap<string, Via>,
  from: string,
  to: string,
): boolean {
  for (let node: string | undefined = from; node !== undefined;) {
    if (node === to) return true;
    node = parents.get(node)?.from;
  }
  return false;
}

// Every node that transitively depends on one of `changed` or `quiet`
// (inclusive). Files with unknown dependencies count as depending on any
// change but a quiet one, unless `includeUnknown` is false. The walk
// doesn't enter `opaque` nodes.
export function affectedBy(
  graph: Graph,
  changed: Iterable<string>,
  {
    includeUnknown = true,
    quiet = [],
    types = true,
    layout,
    readers: seedReaders = true,
    opaque,
    sealed,
    until,
    parents,
  }: WalkOptions = {},
): Set<string> {
  const index = reverseIndex(graph);
  const { globbers, readers, listers, unknown } = index;
  const dependents = types ? index.dependents : runtimeDependents(graph, index);
  const affected = new Set<string>();
  const queue: string[] = [];
  let done = false;
  // The sealed seeds, until another change reaches one.
  let closed: Set<string> | undefined;
  const visit = (path: string, via?: Via) => {
    if (affected.has(path)) {
      // Walked again, now without the seal, and explained by the change
      // that broke it, unless that one came through the seed itself.
      if (closed?.delete(path)) {
        queue.push(path);
        if (via && parents && !leadsTo(parents, via.from, path)) {
          parents.set(path, via);
        }
      }
      return;
    }
    if (opaque?.(path)) return;
    affected.add(path);
    queue.push(path);
    if (via && parents) parents.set(path, via);
    if (until?.(path)) done = true;
  };
  const visitGroup = (group: PatternGroup, from: string) => {
    const { nodes, kinds } = group;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const kind = kinds[i];
      if (node === undefined || kind === undefined) {
        throw new Error("bivium: graph: a pattern group lost a node's kind.");
      }
      visit(node, parents && { from, kind });
    }
  };

  const visitMatches = (groups: Patterns, path: string) => {
    for (const group of groups.literal.get(path) ?? []) {
      visitGroup(group, path);
    }
    for (const group of groups.wild) {
      if (group.re.test(path)) visitGroup(group, path);
    }
  };

  const changedPaths = [...changed];
  for (const path of changedPaths) visit(path);
  if (sealed && sealed.size > 0) {
    closed = new Set(changedPaths.filter((path) => sealed.has(path)));
  }
  // A file unknown nodes depend on: the first seed that isn't quiet.
  const first = queue[0];
  for (const path of quiet) {
    visit(path);
    changedPaths.push(path);
  }
  // Text reads only see the files themselves, not what they import, and a
  // listing sees a path come or go, not what's in it.
  if (seedReaders) {
    for (const path of changedPaths) visitMatches(readers, path);
    for (const path of changedPaths) {
      if (!layout || layout.has(path)) visitMatches(listers, path);
    }
  }
  if (includeUnknown && first !== undefined) {
    for (const path of unknown) visit(path, { from: first, kind: "unknown" });
  }
  // Once a group's nodes are visited, a later match adds nothing, so a
  // walk visits each group once and stops testing its pattern.
  const { literal } = globbers;
  let active = globbers.wild;
  let spent: Set<PatternGroup> | undefined;
  const spend = (group: PatternGroup, from: string) => {
    visitGroup(group, from);
    spent ??= new Set();
    spent.add(group);
  };
  for (let at = 0; at < queue.length && !done; at++) {
    const path = queue[at];
    if (path === undefined) {
      throw new Error("bivium: graph: walked off the queue.");
    }
    const only = closed?.has(path) ? sealed?.get(path) : undefined;
    for (const dependent of dependents.get(path) ?? []) {
      if (only && !only.has(dependent)) continue;
      visit(
        dependent,
        parents && { from: path, kind: fileKind(graph, dependent, path) },
      );
    }
    const exact = literal.size > 0 ? literal.get(path) : undefined;
    if (exact) {
      for (const group of exact) {
        if (!spent?.has(group)) spend(group, path);
      }
    }
    let matched = false;
    for (const group of active) {
      if (!group.re.test(path)) continue;
      spend(group, path);
      matched = true;
    }
    if (matched) active = active.filter((group) => !spent?.has(group));
  }
  return affected;
}
