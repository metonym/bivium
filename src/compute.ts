import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join, posix, resolve } from "node:path";

import { mapLimit } from "./bounded.ts";
import { cacheDir, ExtractionCache } from "./cache.ts";
import {
  checkConfig,
  loadConfig,
  resolveConfig,
  type ResolvedConfig,
} from "./config.ts";
import {
  baseOf,
  isEditable,
  mayNarrow,
  type ScriptEdit,
  scriptEdit,
  sealsOf,
} from "./edits.ts";
import { BiviumError } from "./errors.ts";
import {
  type BlobIds,
  defaultBase,
  isRepoPath,
  readIfFile,
  readRevision,
  READS_IN_FLIGHT,
  type Revision,
} from "./git.ts";
import { matcher } from "./glob.ts";
import {
  affectedBy,
  baseBarrelNames,
  changedBarrelNames,
  type Graph,
  graphFrom,
  importersOf,
} from "./graph.ts";
import { type PackageDiff, readPackageDiff } from "./lockfile.ts";
import { classify, type Narrowed, type Plan, planTests } from "./plan.ts";
import {
  createResolver,
  type PackageJson,
  type Packages,
  toPackageJson,
} from "./resolve.ts";
import { extract, type Extraction, formatOf, SCANNED } from "./scan.ts";
import { type SettingChange, settingChanges } from "./settings.ts";
import { shardPlan } from "./shards.ts";
import { byCodeUnit } from "./sorted.ts";
import { readTsconfigs, type TsConfigs } from "./tsconfig.ts";
import type {
  Config,
  Globs,
  GraphView,
  PlanOptions,
  PlanResult,
  SuiteResults,
  Tree,
} from "./types.ts";

function hasCode(error: unknown, codes: readonly string[]): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

// perf[read sources]: reading in parallel takes a fifth of the time on
// a warm disk (46.5 against 227 ms for 5,883 files) and a tenth on a
// cold one. Every text is kept, so the heap gives no reason to read
// fewer at once: 256 at a time reads as fast as all at once, where 64
// took 8% longer on a repository's 4,500 files. A file the index lists
// but the working tree deleted is left out.
const SOURCE_READS_IN_FLIGHT = 256;

export async function readSources(
  root: string,
  files: string[],
): Promise<Map<string, string>> {
  const texts = await mapLimit(files, SOURCE_READS_IN_FLIGHT, (file) =>
    readIfFile(join(root, file)),
  );
  const sources = new Map<string, string>();
  for (const [i, file] of files.entries()) {
    const text = texts[i];
    if (text !== undefined) sources.set(file, text);
  }
  return sources;
}

// The root `package.json` comes apart from `sources`, since a root other
// than `.` leaves it out of them.
export function collectPackages(
  rootJson: string | undefined,
  sources: Map<string, string>,
): Packages {
  const packages: Packages = new Map();
  const parse = (text: string): PackageJson => {
    try {
      return toPackageJson(JSON.parse(text));
    } catch {
      return {};
    }
  };
  if (rootJson !== undefined) packages.set(".", parse(rootJson));
  for (const [path, text] of sources) {
    if (path === "package.json" || !path.endsWith("/package.json")) continue;
    packages.set(posix.dirname(path), parse(text));
  }
  return packages;
}

export interface Computed {
  plan: Plan;
  graph: Graph;
  changed: string[];
  mergeBase: () => Promise<string>;
  barrelNames: string[];
  narrowed: Narrowed[];
  packages: Packages;
  tsconfigs: TsConfigs;
  unparsedTsconfigs: { file: string; reason: string }[];
  // What each scanned file declares, globs as written: `check` reports a
  // dead glob by its source text, which the graph's RegExps lose.
  extractions: Map<string, Extraction>;
  // Every file the repository lists, which a declared glob can match.
  listed: string[];
  // Of those, the ones git doesn't track.
  untracked: ReadonlySet<string>;
  // Every `tsconfig.json` read, and the files their `extends` name.
  tsconfigFiles: string[];
  // The blob ids of what's planned.
  ids: BlobIds;
  // Files the lexer couldn't read, which the regex extractor read instead.
  fallbacks: Map<string, string>;
  extracted: { cached: number; read: number };
  // The plan for only some of the changes, on the same graph: what each
  // changed file selects alone.
  planFor: (changed: readonly string[]) => Plan;
}

interface ComputeOptions {
  // `false` for none, a directory, or (the default) the config's `cache`,
  // else `node_modules/.cache/bivium`.
  cache?: boolean | string;
  // The suites the caller will use. A narrower for none of them doesn't
  // run, and its suites keep the coarse selection.
  suites?: readonly string[];
  // The caller will ask for the merge base: find it alongside git's other
  // calls rather than on first use.
  mergeBase?: boolean;
  // A commit to plan in place of the working tree, and a cache shared by
  // many such plans, which the caller saves.
  replay?: { revision: Revision; cache: ExtractionCache };
  // `false` to skip the narrowers, so each narrowed change selects what
  // the graph reaches.
  narrowers?: boolean;
  // Each narrower's `cache`, by its name, for a caller that plans many
  // times in one process. Default: new ones.
  narrowCaches?: NarrowCaches;
}

export type NarrowCaches = Map<string, Map<string, unknown>>;

// A link to a file counts, since `stat` follows links.
async function readKind(path: string): Promise<"file" | "other" | "missing"> {
  try {
    return (await stat(path)).isFile() ? "file" : "other";
  } catch (error) {
    if (hasCode(error, ["ENOENT", "ENOTDIR"])) return "missing";
    throw error;
  }
}

// The files of `revision` the working tree has, and the extractions of the
// ones the scanner reads. A file the index vouches for (`blobs`) comes
// from the cache when it can; other scanned files, and `package.json`
// files, are read. Leaves are never read: one git doesn't vouch for is
// only checked to exist.
export async function extractRevision(
  root: string,
  revision: Revision,
  cache: ExtractionCache,
): Promise<{
  files: string[];
  extractions: Map<string, Extraction>;
  manifests: Map<string, string>;
  extracted: Computed["extracted"];
}> {
  const extractions = new Map<string, Extraction>();
  const texts = new Map<string, string>();
  const missing = new Set<string>();
  const tasks: (() => Promise<void>)[] = [];
  let cached = 0;
  const read = async (file: string) => {
    const text = await revision.readHead(file);
    if (text === undefined) missing.add(file);
    return text;
  };
  for (const file of revision.files) {
    if (SCANNED.test(file)) {
      const format = formatOf(file);
      const oid = revision.blobs.get(file);
      const hit = oid === undefined ? undefined : cache.get(oid, format);
      if (hit) {
        extractions.set(file, hit);
        cached++;
        continue;
      }
      tasks.push(() =>
        read(file).then((source) => {
          if (source === undefined) return;
          const extraction = extract(format, source);
          extractions.set(file, extraction);
          if (oid !== undefined) cache.set(oid, format, extraction);
        }),
      );
    } else if (file.endsWith("/package.json")) {
      tasks.push(() =>
        read(file).then((source) => {
          if (source !== undefined) texts.set(file, source);
        }),
      );
    } else if (!revision.present.has(file)) {
      tasks.push(() =>
        readKind(join(root, file)).then((kind) => {
          if (kind !== "file") missing.add(file);
        }),
      );
    }
  }
  await mapLimit(tasks, READS_IN_FLIGHT, (task) => task());
  const files = revision.files.filter((file) => !missing.has(file));
  // Rebuilt in file order, since reads finish in any.
  const manifests = new Map<string, string>();
  for (const file of files) {
    const text = texts.get(file);
    if (text !== undefined) manifests.set(file, text);
  }
  return {
    files,
    extractions,
    manifests,
    extracted: { cached, read: extractions.size - cached },
  };
}

export function graphView(graph: Graph, config: ResolvedConfig): GraphView {
  const nodes = [...graph.keys()];
  return {
    nodes: () => nodes,
    importers: (node) => importersOf(graph, node),
    dependents: (from) => affectedBy(graph, from, { includeUnknown: false }),
    tests: (name) => {
      const suite = config.suites.find((candidate) => candidate.name === name);
      if (!suite) {
        throw new BiviumError("BV_UNKNOWN_SUITE", `bivium: no suite "${name}"`);
      }
      return nodes.filter(suite.isTest);
    },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// A tree's id for some files hashes their paths and blob ids, so it's the
// same wherever they are.
function treeOf(
  commit: string | undefined,
  read: Tree["read"],
  ids: BlobIds,
): Tree {
  return {
    commit,
    read,
    // A path that isn't a RepoPath is in no tree, so it has no id.
    oid: (path) =>
      isRepoPath(path) ? ids.oid(path) : Promise.resolve(undefined),
    id: async (globs: Globs) => {
      const matches = matcher(globs);
      const paths = (await ids.paths()).filter(matches).sort(byCodeUnit);
      const oids = await mapLimit(paths, READS_IN_FLIGHT, ids.oid);
      const hash = createHash("sha1");
      for (const [i, path] of paths.entries()) {
        const oid = oids[i];
        if (oid !== undefined) hash.update(`${path}\0${oid}\n`);
      }
      return hash.digest("hex");
    },
  };
}

// A config's narrowers are a handful, so all run at once; each bounds
// its own reads.
const NARROWERS_AT_ONCE = 8;

async function runNarrowers(
  root: string,
  revision: Revision,
  graph: Graph,
  config: ResolvedConfig,
  suites: readonly string[] | undefined,
  packages: PackageDiff | undefined,
  settings: ReadonlyMap<string, SettingChange>,
  caches: NarrowCaches,
): Promise<Narrowed[]> {
  const { relevant } = classify(
    graph,
    revision.changed,
    config,
    packages,
    settings,
  );
  const wanted = config.narrowers.filter(
    (narrower) =>
      relevant.some(narrower.match) &&
      (suites === undefined ||
        narrower.suites.some((name) => suites.includes(name))),
  );
  if (wanted.length === 0) return [];
  const view = graphView(graph, config);
  const base = treeOf(
    await revision.mergeBase(),
    revision.readBase,
    revision.baseIds,
  );
  const head = treeOf(revision.head, revision.readHead, revision.headIds);
  return mapLimit(
    wanted,
    NARROWERS_AT_ONCE,
    async (narrower): Promise<Narrowed> => {
      const changed = relevant.filter(narrower.match);
      let cache = caches.get(narrower.name);
      if (cache === undefined) {
        cache = new Map();
        caches.set(narrower.name, cache);
      }
      try {
        const result = await narrower.narrow({
          root,
          base,
          head,
          changed,
          graph: view,
          cache,
        });
        return { narrower, result };
      } catch (error) {
        return { narrower, result: { all: `failed: ${messageOf(error)}` } };
      }
    },
  );
}

export async function computePlan(
  root: string,
  base: string,
  config: ResolvedConfig,
  {
    cache: cacheOption = config.cache,
    suites,
    mergeBase = false,
    replay,
    narrowers = true,
    narrowCaches = new Map(),
  }: ComputeOptions = {},
): Promise<Computed> {
  const dir = replay ? undefined : cacheDir(root, cacheOption);
  const [revision, cache] = await Promise.all([
    replay?.revision ??
      readRevision(root, base, config.roots, {
        blobs: dir !== undefined,
        mergeBase,
      }),
    replay?.cache ?? ExtractionCache.open(dir),
  ]);
  const rootJson = revision.readHead("package.json").catch(() => undefined);
  // A changed script that wasn't added or deleted, and whose hunks only
  // add lines or touch lines a comment could hold, may narrow what it
  // seeds (`edits.ts`). Its base version comes from its hunks, so it needs
  // no git call of its own; its text is read while the graph builds.
  const editable = revision.changed.filter(
    (file) =>
      isEditable(file) &&
      !revision.layout.has(file) &&
      mayNarrow(file, revision.hunks.get(file)),
  );
  // A failed read narrows nothing, so its files stay whole changes.
  const editPending = mapLimit(editable, READS_IN_FLIGHT, (file) =>
    revision.readHead(file),
  ).catch(() => []);
  // A narrower that may run needs the merge base once the graph is built,
  // which would hold back the call's callback: ask for it now.
  if (
    narrowers &&
    revision.changed.some((file) =>
      config.narrowers.some((narrower) => narrower.match(file)),
    )
  ) {
    // The call handles its own rejection (see mergeBaseOf in git.ts).
    void revision.mergeBase();
  }
  // A file an `extends` names is read only if git lists it, so that a
  // change to it is a change (an ignored `.svelte-kit/tsconfig.json` isn't).
  let listed: Set<string> | undefined;
  const readTsconfig = async (file: string, extended: boolean) => {
    if (extended) {
      listed ??= new Set(revision.listed);
      if (!listed.has(file)) return;
    }
    return revision.readHead(file);
  };
  const [{ files, extractions, manifests, extracted }, ts, packageDiff] =
    await Promise.all([
      extractRevision(root, revision, cache),
      readTsconfigs(
        [
          "tsconfig.json",
          ...revision.files.filter((file) => file.endsWith("/tsconfig.json")),
        ],
        readTsconfig,
      ),
      readPackageDiff(
        revision.changed,
        revision.listed,
        revision.readBase,
        revision.readHead,
      ),
    ]);
  const { tsconfigs } = ts;
  // Changed barrels need their base version; fetched while the graph builds.
  const basePending = new Map(
    revision.changed
      .filter((file) => config.isBarrel(file) && extractions.get(file)?.barrel)
      .map((file) => [file, revision.readBase(file)] as const),
  );
  const packages = collectPackages(await rootJson, manifests);
  const graph = graphFrom(files, extractions, {
    config,
    packages,
    tsconfigs,
  });
  // A replay shares one cache across its commits, and a save per commit
  // would write the whole file each time, so its caller saves it once.
  const saved = replay ? Promise.resolve() : cache.save();
  const settings = await settingChanges({
    changed: revision.changed,
    files,
    tsconfigs: ts.sources,
    packages: packages.keys(),
    accounted: new Set(packageDiff?.files.keys()),
    base: revision.readBase,
    head: revision.readHead,
  });

  const moved = await mapLimit(
    [...basePending],
    READS_IN_FLIGHT,
    async ([file, pending]) => {
      const head = graph.get(file)?.barrel;
      if (!head) return [];
      const before = baseBarrelNames(
        file,
        await pending,
        { config, packages, tsconfigs },
        graph,
      );
      const names = before
        ? changedBarrelNames(before, head)
        : [...head.keys()];
      return names.map((name) => `${file}#${name}`);
    },
  );
  const barrelNames = moved.flat();

  const edits = new Map<string, ScriptEdit>();
  const heads = await editPending;
  for (const [i, file] of editable.entries()) {
    const after = heads[i];
    const hunks = revision.hunks.get(file);
    const before =
      after === undefined || !hunks ? undefined : baseOf(after, hunks);
    const extraction = extractions.get(file);
    // A file the lexer couldn't read is one the regex read for the graph.
    if (before === undefined || after === undefined || !extraction) continue;
    if (extraction.fallback !== undefined) continue;
    // perf[plan, util and barrel changed]: a barrel's edit already
    // narrows, by the names that moved, so it isn't read again: 1 ms a
    // plan for the bench's 35 KB barrel.
    if (extraction.barrel) continue;
    const edit = scriptEdit(file, before, after);
    if (edit.runtime || edit.types) edits.set(file, edit);
  }
  const seals =
    edits.size === 0
      ? undefined
      : sealsOf(graph, edits, extractions, () =>
          createResolver({
            files: new Set(files),
            config,
            packages,
            tsconfigs,
          }),
        );

  const narrowed = narrowers
    ? await runNarrowers(
        root,
        revision,
        graph,
        config,
        suites,
        packageDiff,
        settings,
        narrowCaches,
      )
    : [];
  const options = {
    barrelNames,
    layout: revision.layout,
    narrowed,
    packages: packageDiff,
    settings,
    edits,
    ...(seals && { seals }),
  };
  const planned = planTests(graph, revision.changed, config, options);
  // A file alone seeds only its own barrel names, and runs only the
  // narrowers that match it.
  const planFor = (changed: readonly string[]): Plan => {
    const only = new Set(changed);
    return planTests(graph, [...changed], config, {
      ...options,
      barrelNames: barrelNames.filter((name) =>
        only.has(name.slice(0, name.lastIndexOf("#"))),
      ),
      narrowed: narrowed.filter(({ narrower }) => changed.some(narrower.match)),
    });
  };
  await saved;
  return {
    plan: planned,
    graph,
    changed: revision.changed,
    mergeBase: revision.mergeBase,
    barrelNames,
    narrowed,
    packages,
    tsconfigs,
    unparsedTsconfigs: ts.unparsed,
    extractions,
    listed: revision.listed,
    untracked: revision.untracked,
    tsconfigFiles: [...ts.sources.values()].flat(),
    ids: revision.headIds,
    fallbacks: new Map(
      [...extractions].flatMap(([file, extraction]) =>
        extraction.fallback === undefined ? [] : [[file, extraction.fallback]],
      ),
    ),
    extracted,
    planFor,
  };
}

// Loaded only for a config that asks, since a plan without it needs none.
export async function resultsOf(
  root: string,
  config: ResolvedConfig,
  computed: Computed,
): Promise<Record<string, SuiteResults>> {
  if (config.suites.every((suite) => suite.results === undefined)) return {};
  const { readResults } = await import("./results.ts");
  return readResults(root, config, computed);
}

interface Prepared {
  root: string;
  base: string;
  config: ResolvedConfig;
}

// The repository, base ref and config to plan with. A loaded config's own
// file is one of the selector's files: a change to it can't be trusted to
// select itself.
export async function prepare({
  cwd = process.cwd(),
  base,
  config,
  configFile,
}: {
  // `undefined`, as an option the CLI wasn't given: the default.
  cwd?: string | undefined;
  base?: string | undefined;
  config?: Config;
  configFile?: string | undefined;
}): Promise<Prepared> {
  const root = resolve(cwd);
  let resolved: ResolvedConfig;
  if (config) {
    resolved = resolveConfig(checkConfig(config));
  } else {
    const loaded = await loadConfig(root, configFile);
    const isSelf = loaded.config.isSelf;
    resolved = {
      ...loaded.config,
      file: loaded.file,
      isSelf: (path) => path === loaded.file || isSelf(path),
    };
  }
  return {
    root,
    base: base ?? resolved.base ?? (await defaultBase(root)),
    config: resolved,
  };
}

/**
 * Picks the tests of each suite that the working tree's changes against
 * `base` can affect.
 */
export function plan<Suite extends string>(
  options: PlanOptions<Suite> & { config: Config<Suite> },
): Promise<PlanResult<Suite>>;
export function plan(options?: PlanOptions): Promise<PlanResult>;
/**
 * Picks the tests of each suite that the changes against `base`
 * can affect.
 */
export async function plan(options: PlanOptions = {}): Promise<PlanResult> {
  const { root, base, config } = await prepare(options);
  const computed = await computePlan(root, base, config, {
    ...(options.cache !== undefined && { cache: options.cache }),
    mergeBase: true,
  });
  const { shards, timings } = await shardPlan(root, config, computed.plan);
  const results = await resultsOf(root, config, computed);
  return {
    suites: computed.plan.suites,
    cases: computed.plan.cases,
    reasons: computed.plan.reasons,
    causes: computed.plan.causes,
    totals: computed.plan.totals,
    packages: computed.plan.packages,
    base,
    mergeBase: await computed.mergeBase(),
    changed: computed.changed,
    narrowed: computed.narrowed.map(({ narrower, result }) => ({
      name: narrower.name,
      result,
    })),
    shards,
    timings,
    results,
  };
}
