import {
  inRoot,
  type ResolvedConfig,
  type ResolvedNarrower,
  type ResolvedSuite,
} from "./config.ts";
import type { ScriptEdit } from "./edits.ts";
import type { Matcher } from "./glob.ts";
import {
  affectedBy,
  DECLARATION,
  type Graph,
  reaches,
  type Sealed,
  type Seals,
  walksByTypes,
} from "./graph.ts";
import { type PackageDiff, packageSeeds } from "./lockfile.ts";
import type { SettingChange } from "./settings.ts";
import { sorted } from "./sorted.ts";
import type { FullRunCause, NarrowResult, Selection } from "./types.ts";

export interface Plan {
  suites: Record<string, Selection>;
  // Why a suite falls back to a full run, as sentences and as data.
  reasons: string[];
  causes: FullRunCause[];
  totals: Record<string, number>;
  // Every test of each suite, which a sharded full run splits.
  tests: Record<string, string[]>;
  full: string[];
  // What a lockfile or `package.json` change seeded or left out, a line per
  // changed package.
  packages: string[];
  // What each changed `tsconfig.json` or `package.json` governs, a line per
  // file, and the files it seeds → the file, for `why`.
  settings: string[];
  settingCauses: Map<string, string>;
  // What the walk started from, and each narrowed suite's narrowers: enough
  // to walk again and explain a selection.
  seeds: string[];
  quiet: string[];
  layout: ReadonlySet<string>;
  // `pkg:` seed → the package change it stands for.
  packageCauses: Map<string, string>;
  narrowings: Map<string, Narrowing[]>;
  // Per suite, each selected test that runs only some of its
  // `@depends-on-each` cases → those cases, and how many it has.
  cases: Record<string, Record<string, string[]>>;
  caseTotals: Map<string, number>;
  // Per suite, when one of its tests runs only some cases: every case its
  // selected tests run, the list `run` hands the command.
  caseLists: Map<string, string[]>;
  // Per suite, each selected sweep test → every case it has, recorded
  // or not: what splitting its cases across shards must partition.
  caseUniverses: Record<string, Record<string, string[]>>;
  // The changed scripts whose edit only some dependents can observe, a
  // line per file, and the seal on each walk.
  edits: string[];
  sealed: Seals;
}

export interface Narrowed {
  narrower: ResolvedNarrower;
  result: NarrowResult;
}

interface PlanTestsOptions {
  // Barrel-name nodes (`src/index.js#Button`) whose target moved.
  barrelNames?: string[];
  layout?: ReadonlySet<string>;
  narrowed?: Narrowed[];
  // What the changed lockfiles and `package.json` files changed.
  // `undefined` when no lockfile or `package.json` changed.
  packages?: PackageDiff | undefined;
  // What each changed `tsconfig.json` or `package.json` the package diff
  // doesn't account for can affect.
  settings?: ReadonlyMap<string, SettingChange>;
  // The changed scripts whose edit narrows (`edits.ts`), and the
  // dependents that can observe each.
  edits?: ReadonlyMap<string, ScriptEdit>;
  seals?: Seals | undefined;
}

// A CI step output is one string, so a selection is `all`, `none`, or its
// files joined by spaces.
export function formatSelection(selection: Selection): string {
  return selection.mode === "some" ? selection.files.join(" ") : selection.mode;
}

function select(affected: Set<string>, tests: string[]): Selection {
  const files = tests.filter((file) => affected.has(file));
  if (files.length === 0) return { mode: "none" };
  if (files.length === tests.length) return { mode: "all" };
  return { mode: "some", files };
}

interface Narrowing {
  matched: string[];
  narrower: ResolvedNarrower;
  seeds: readonly string[];
}

interface Changes {
  // Changed files the graph places: the walk's seeds.
  relevant: string[];
  // Changed ignored files the graph has. No test can observe one except
  // through an edge to it, so they seed the walk without selecting the
  // tests that depend on every change, and the orphan rule skips them.
  quiet: string[];
  // Changed lockfiles and `package.json` files whose package diff stands in
  // for them. Each seeds the walk, for the files that read it, but isn't
  // subject to the orphan rule: the packages it changed are how it's wired.
  packageFiles: string[];
  // Changed `tsconfig.json` and `package.json` files whose effect is the
  // files they govern: they seed those, and aren't subject to the orphan
  // rule either.
  settingFiles: string[];
  causes: FullRunCause[];
}

export function classify(
  graph: Graph,
  changed: string[],
  config: ResolvedConfig,
  packages?: PackageDiff,
  settings?: ReadonlyMap<string, SettingChange>,
): Changes {
  const causes: FullRunCause[] = [];
  const all = config.suites.map((suite) => suite.name);
  const runAll = (cause: Omit<FullRunCause, "suites">) =>
    causes.push({ ...cause, suites: all });
  const relevant: string[] = [];
  const quiet: string[] = [];
  const packageFiles: string[] = [];
  const settingFiles: string[] = [];
  for (const file of changed) {
    // `ignore` means "no test observes it", never "not a node": a file some
    // test reaches still selects that test.
    const read = graph.has(file);
    const ignored = config.isIgnored(file);
    if (!read && ignored) continue;
    const wired = config.suites.filter((suite) => suite.isWiring(file));
    const diffed = packages?.files.has(file) ?? false;
    if (config.isSelf(file)) {
      runAll({
        kind: "self",
        file,
        message: `${file}: test selector changed`,
      });
      continue;
    }
    for (const suite of wired) {
      causes.push({
        kind: "wiring",
        suites: [suite.name],
        file,
        message: `${file}: wires the ${suite.name} suite`,
      });
    }
    // A wired lockfile still changes packages the other suites import.
    if (wired.length > 0 && !diffed) continue;
    if (diffed) {
      const reason = packages?.files.get(file);
      if (reason === undefined) {
        packageFiles.push(file);
      } else {
        runAll({ kind: "lockfile", file, message: `${file}: ${reason}` });
      }
    } else if (read || config.roots.some((root) => inRoot(file, root))) {
      if (ignored) quiet.push(file);
      else (settings?.has(file) ? settingFiles : relevant).push(file);
    } else {
      runAll({
        kind: "outside",
        file,
        message: `${file}: outside the dependency graph`,
      });
    }
  }
  return { relevant, quiet, packageFiles, settingFiles, causes };
}

// What a suite's narrowers select: the walk from the matched files stops
// at their opaque nodes, which their seeds stand in for, and the other
// seeds walk as usual. Cut to the coarse walk, so a narrower can
// only narrow.
function narrowedWalk(
  graph: Graph,
  seeds: string[],
  {
    quiet,
    layout,
    types,
    sealed,
    cut,
  }: {
    quiet: string[];
    layout: ReadonlySet<string>;
    types: boolean;
    sealed: Sealed;
    cut: Matcher | undefined;
  },
  coarse: Set<string>,
  narrowings: Narrowing[],
): Set<string> {
  const matched = new Set(narrowings.flatMap((narrowing) => narrowing.matched));
  const fine = affectedBy(
    graph,
    seeds.filter((seed) => !matched.has(seed)),
    { quiet, layout, types, sealed, ...(cut && { opaque: cut }) },
  );
  for (const narrowing of narrowings) {
    const { opaque } = narrowing.narrower;
    const walk = affectedBy(graph, [...narrowing.matched, ...narrowing.seeds], {
      opaque: cut ? (node) => opaque(node) || cut(node) : opaque,
      layout,
      types,
    });
    for (const node of walk) fine.add(node);
  }
  return new Set([...fine].filter((node) => coarse.has(node)));
}

// Whether the orphan rule runs `suite` for a change to `file`, which isn't
// ignored: a changed config or helper file under its `root` that no test
// imports is wired in some other way (an undeclared setup file,
// webServer, …). `typed` when only type-only edges reach a test of a suite
// that runs code. `check` asks the same of every file under a root.
export function orphanOf(
  graph: Graph,
  config: ResolvedConfig,
  suite: ResolvedSuite,
  file: string,
): { typed: boolean } | undefined {
  if (!suite.roots.some((root) => inRoot(file, root))) return undefined;
  // The walk stops at the first test or page it reaches. A page is opened
  // by a test's goto(), which the graph reads, so a page no test reaches,
  // and the files only such pages load, are wired to no test at all; so
  // are a non-input, which the runner never reads, and the files only
  // non-inputs load. A suite that runs code is reached only at runtime: a
  // file a test just type-imports may still be one the runner loads. A
  // declaration file never is.
  const wired = (path: string) =>
    suite.isTest(path) || suite.isPage(path) || suite.isNonInput(path);
  if (
    reaches(graph, [file], wired, {
      includeUnknown: false,
      types: suite.types || DECLARATION.test(file),
    })
  ) {
    return undefined;
  }
  const deleted = !graph.has(file);
  if (deleted && suite.isTest(file)) return undefined;
  // An importer left pointing at a deleted import-only file can't resolve
  // it, so it runs as unknown anyway.
  if (deleted && config.isImportOnly(file)) return undefined;
  const typed =
    !suite.types &&
    reaches(graph, [file], suite.isTest, { includeUnknown: false });
  return { typed };
}

interface Cases {
  some: Record<string, string[]>;
  totals: Map<string, number>;
  universes: Record<string, string[]>;
  list?: string[];
}

// Every case a sweep test has, because shards splitting its
// cases must partition cases no run has recorded yet too.
export function sweepUniverse(
  graph: Graph,
  nodes: readonly string[],
  test: string,
): string[] | undefined {
  const patterns = graph.get(test)?.cases;
  if (!patterns) return undefined;
  const all = nodes.filter(
    (node) =>
      node !== test &&
      !node.startsWith("pkg:") &&
      !node.includes("#") &&
      patterns.some((re) => re.test(node)),
  );
  return all.length > 0 ? all : undefined;
}

// A test that declares `@depends-on-each` runs only the cases a change
// reaches when nothing else of it does: not its own file, an unknown, or a
// dependency it has other than through a case. The walk that asks treats
// its cases as walls, and seeds every unknown node, since the plan's walk
// puts those on any change. A test missing from `some` runs every case.
// The list is per suite, and two tests may share a case, so it holds every
// case of a test that runs them all: a list too long, never too short.
function selectCases(
  graph: Graph,
  nodes: readonly string[],
  selected: readonly string[],
  reached: ReadonlySet<string>,
  reachedOtherwise: (test: string, cases: ReadonlySet<string>) => boolean,
): Cases {
  const some: Record<string, string[]> = {};
  const totals = new Map<string, number>();
  const universes: Record<string, string[]> = {};
  const listed = new Set<string>();
  for (const test of selected) {
    const deps = graph.get(test);
    if (!deps) continue;
    const all = sweepUniverse(graph, nodes, test);
    if (all === undefined) continue;
    universes[test] = all;
    const hits =
      deps.unknown.length === 0 && !reachedOtherwise(test, new Set(all))
        ? all.filter((node) => reached.has(node))
        : all;
    if (hits.length > 0 && hits.length < all.length) {
      some[test] = hits;
      totals.set(test, all.length);
    }
    for (const node of hits.length > 0 ? hits : all) listed.add(node);
  }
  return Object.keys(some).length > 0
    ? { some, totals, universes, list: sorted(listed) }
    : { some, totals, universes };
}

// `graph` must be the head revision's: a changed file it lacks counts
// as deleted.
export function planTests(
  graph: Graph,
  changed: string[],
  config: ResolvedConfig,
  {
    barrelNames = [],
    layout = new Set<string>(),
    narrowed = [],
    packages,
    settings,
    edits,
    seals,
  }: PlanTestsOptions = {},
): Plan {
  const { relevant, quiet, packageFiles, settingFiles, causes } = classify(
    graph,
    changed,
    config,
    packages,
    settings,
  );
  const settingCauses = new Map<string, string>();
  const settingNotes: string[] = [];
  for (const file of settingFiles) {
    const change = settings?.get(file);
    if (!change) continue;
    settingNotes.push(change.note);
    for (const seed of change.seeds) {
      if (!settingCauses.has(seed)) {
        settingCauses.set(seed, `governed by ${file}, which changed`);
      }
    }
  }
  const bumped =
    packages && packageFiles.length > 0
      ? packageSeeds(graph, config, packages, packageFiles)
      : { seeds: new Map<string, string>(), notes: [], reasons: [], wired: [] };
  const all = config.suites.map((suite) => suite.name);
  for (const unused of bumped.reasons) {
    causes.push({ kind: "package", suites: all, ...unused });
  }
  for (const { suite, ...cause } of bumped.wired) {
    causes.push({ kind: "wiring", suites: [suite], ...cause });
  }
  const seeds = [
    ...relevant,
    ...settingFiles,
    ...settingCauses.keys(),
    ...barrelNames,
    ...packageFiles,
    ...bumped.seeds.keys(),
  ];
  const { notes: editNotes, sealed } = sealedSeeds(
    relevant.filter((file) => !settingCauses.has(file)),
    edits,
    seals,
  );
  const affected = walksByTypes(graph, seeds, {
    quiet,
    layout,
    seals: sealed,
  });
  const sealedFor = (types: boolean) => (types ? sealed.types : sealed.runtime);
  const nodes = [...graph.keys()];
  const tests = new Map(
    config.suites.map((suite) => [suite.name, nodes.filter(suite.isTest)]),
  );

  for (const suite of config.suites) {
    for (const file of relevant) {
      const orphan = orphanOf(graph, config, suite, file);
      if (!orphan) continue;
      const { typed } = orphan;
      causes.push({
        kind: "orphan",
        suites: [suite.name],
        file,
        message: `${file}: no ${suite.name} test imports it${typed ? " (only type imports reach it: list it in the suite's `nonInputs` if nothing loads it at runtime)" : ""}`,
      });
    }
  }

  const narrowings = new Map<string, Narrowing[]>();
  for (const { narrower, result } of narrowed) {
    const matched = relevant.filter(narrower.match);
    if (matched.length === 0) continue;
    if ("all" in result) {
      causes.push({
        kind: "narrower",
        suites: narrower.suites,
        narrower: narrower.name,
        message: `${narrower.name}: ${result.all}`,
      });
      continue;
    }
    for (const name of narrower.suites) {
      const list = narrowings.get(name) ?? [];
      list.push({ matched, narrower, seeds: result.seeds });
      narrowings.set(name, list);
    }
  }

  const full = new Set(causes.flatMap((cause) => cause.suites));
  const suites: Record<string, Selection> = {};
  const cases: Record<string, Record<string, string[]>> = {};
  const caseUniverses: Record<string, Record<string, string[]>> = {};
  const caseTotals = new Map<string, number>();
  const caseLists = new Map<string, string[]>();
  let unknown: string[] | undefined;
  for (const suite of config.suites) {
    cases[suite.name] = {};
    caseUniverses[suite.name] = {};
    if (full.has(suite.name)) {
      suites[suite.name] = { mode: "all" };
      const universes: Record<string, string[]> = {};
      for (const test of tests.get(suite.name) ?? []) {
        const universe = sweepUniverse(graph, nodes, test);
        if (universe !== undefined) universes[test] = universe;
      }
      caseUniverses[suite.name] = universes;
      continue;
    }
    const shared = affected(suite.types);
    // A non-input is a dead end for its suite: the runner never reads it,
    // so nothing reaches a test through it. The walk without the cut is
    // shared by the suites alike in `types`, and is this suite's when it
    // reaches none of its non-inputs.
    const cut = [...shared].some(suite.isNonInput)
      ? suite.isNonInput
      : undefined;
    const coarse = cut
      ? affectedBy(graph, seeds, {
          quiet,
          layout,
          types: suite.types,
          sealed: sealedFor(suite.types),
          opaque: cut,
        })
      : shared;
    const narrowing = narrowings.get(suite.name);
    const reached = narrowing
      ? narrowedWalk(
          graph,
          seeds,
          {
            quiet,
            layout,
            types: suite.types,
            sealed: sealedFor(suite.types),
            cut,
          },
          coarse,
          narrowing,
        )
      : coarse;
    const suiteTests = tests.get(suite.name) ?? [];
    const selection = select(reached, suiteTests);
    suites[suite.name] = selection;
    if (selection.mode === "none") continue;
    const chosen = selectCases(
      graph,
      nodes,
      selection.mode === "some" ? selection.files : suiteTests,
      reached,
      (test, walls) => {
        unknown ??= nodes.filter(
          (node) => (graph.get(node)?.unknown.length ?? 0) > 0,
        );
        return reaches(
          graph,
          [...seeds, ...(seeds.length > 0 ? unknown : [])],
          (node) => node === test,
          {
            quiet,
            layout,
            types: suite.types,
            sealed: sealedFor(suite.types),
            includeUnknown: false,
            opaque: (node) => walls.has(node) || (cut?.(node) ?? false),
          },
        );
      },
    );
    cases[suite.name] = chosen.some;
    caseUniverses[suite.name] = chosen.universes;
    for (const [test, total] of chosen.totals) caseTotals.set(test, total);
    if (chosen.list) caseLists.set(suite.name, chosen.list);
  }
  return {
    suites,
    reasons: causes.map((cause) => cause.message),
    causes,
    totals: Object.fromEntries(
      config.suites.map((suite) => [
        suite.name,
        tests.get(suite.name)?.length ?? 0,
      ]),
    ),
    tests: Object.fromEntries(tests),
    full: [...full],
    packages: bumped.notes,
    settings: settingNotes,
    settingCauses,
    seeds,
    quiet,
    layout,
    packageCauses: bumped.seeds,
    narrowings,
    cases,
    caseTotals,
    caseLists,
    caseUniverses,
    edits: editNotes,
    sealed,
  };
}

// The seals of the changed files that seed only as themselves: a file
// some other change seeds too (a setting governs it) stays unsealed.
function sealedSeeds(
  files: readonly string[],
  edits: ReadonlyMap<string, ScriptEdit> | undefined,
  seals: Seals | undefined,
): { notes: string[]; sealed: Seals } {
  const notes: string[] = [];
  const kept = (all: Sealed | undefined) => {
    const seal = new Map<string, ReadonlySet<string>>();
    for (const file of files) {
      const observers = all?.get(file);
      if (observers) seal.set(file, observers);
    }
    return seal;
  };
  const sealed = { runtime: kept(seals?.runtime), types: kept(seals?.types) };
  for (const file of files) {
    const edit = edits?.get(file);
    const shown = edit?.runtime ?? edit?.types;
    if (!shown) continue;
    notes.push(
      shown.kind === "comments"
        ? `${file}: only comments or line breaks changed`
        : `${file}: only adds ${shown.names.length === 1 ? "the export" : "the exports"} ${shown.names.join(", ")}`,
    );
  }
  return { notes, sealed };
}
