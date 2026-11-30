import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join, posix, resolve } from "node:path";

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
  readIfFile,
  readRevision,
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

// perf: reading in parallel takes 1/3 of the time on a warm disk and
// 1/10 on a cold one. A file the index lists but the working tree
// deleted is left out.
export async function readSources(
  root: string,
  files: string[],
): Promise<Map<string, string>> {
  const texts = await Promise.all(
    files.map((file) => readIfFile(join(root, file))),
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

// Reads in flight at once. More don't read faster, and every read started
// holds its file's text until it's extracted: with all of them started at
// once, a cold plan of 7,000 files needed three times the heap.
const READS_IN_FLIGHT = 64;

async function inParallel(
  tasks: readonly (() => Promise<void>)[],
  limit: number,
): Promise<void> {
  let next = 0;
  const worker = (): Promise<void> => {
    const task = tasks[next++];
    return task === undefined ? Promise.resolve() : task().then(worker);
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, worker),
  );
}

// A link to a file counts, since `stat` follows links.
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (hasCode(error, ["ENOENT", "ENOTDIR"])) return false;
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
        isFile(join(root, file)).then((found) => {
          if (!found) missing.add(file);
        }),
      );
    }
  }
  await inParallel(tasks, READS_IN_FLIGHT);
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
    oid: ids.oid,
    id: async (globs: Globs) => {
      const matches = matcher(globs);
      const paths = (await ids.paths()).filter(matches).sort(byCodeUnit);
      const oids = await Promise.all(paths.map(ids.oid));
      const hash = createHash("sha1");
      for (const [i, path] of paths.entries()) {
        const oid = oids[i];
        if (oid !== undefined) hash.update(`${path}\0${oid}\n`);
      }
      return hash.digest("hex");
    },
  };
}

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
  return Promise.all(
    wanted.map(async (narrower): Promise<Narrowed> => {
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
    }),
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
  const editPending = Promise.all(
    editable.map((file) => revision.readHead(file)),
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

  const moved = await Promise.all(
    [...basePending].map(async ([file, pending]) => {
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
    }),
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
    // perf: a barrel's edit already narrows, by the names that moved, so
    // it isn't read again: 1 ms a plan for the bench's 35 KB barrel.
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
    fallbacks: new Map(
      [...extractions].flatMap(([file, extraction]) =>
        extraction.fallback === undefined ? [] : [[file, extraction.fallback]],
      ),
    ),
    extracted,
    planFor,
  };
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
  };
}
