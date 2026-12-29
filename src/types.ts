// The public types, in one module that imports nothing, so the build can
// emit them as one declaration file.

export type Globs = string | readonly string[];

/** A test suite: its files, how to run them, and how they're wired. */
export interface SuiteConfig {
  tests: Globs;
  /**
   * The command `bivium run` runs. `{files}` is replaced by the selected
   * files; without it, they're appended. When every test is selected,
   * `{files}` is the suite's `root`, or nothing without one.
   */
  run?: string;
  /**
   * The command for a full run of the suite, when every test is selected
   * and `run` with the suite's root wouldn't run exactly this suite.
   * Default: `run`, with the root for `{files}`.
   */
  runAll?: string;
  /**
   * Where the orphan rule applies: a changed file under one of these paths
   * that no test of the suite reaches is wired some other way (a setup
   * file, a runner config), so the whole suite runs. Also where `goto()`
   * calls are read. Paths, not globs. Default: the whole repository.
   */
  root?: string | readonly string[];
  /**
   * URL pattern → the page a `page.goto()` of it opens: `{ "/*":
   * "e2e/fixtures/*" }`. A list names the page first, then what else it
   * loads that no import says, such as a router's layouts; the page must
   * exist, and the rest are edges where they do.
   */
  urls?: Readonly<Record<string, string | readonly string[]>>;
  /**
   * Pages only a `goto()` opens. A changed file that only such pages load,
   * and that no test opens, is wired to no test.
   */
  pages?: Globs;
  /**
   * Files whose change runs the whole suite: a second harness, a
   * runner config. So does a new version of a package they load.
   */
  wiring?: Globs;
  /**
   * Files the runner loads before every test (Vitest and Jest `setupFiles`,
   * Mocha `--require`, Playwright `globalSetup`): every test of the suite
   * depends on them, and on what they import. `pkg:<name>` is a package it
   * loads by name, as Bun's `preload` can.
   */
  setup?: Globs;
  /**
   * Files the runner never reads, such as type-check inputs. For this
   * suite they're dead ends: a change to one selects none of its tests,
   * nor does a change that reaches them only through one, whoever imports
   * it, a setup file included. Exempt from the orphan rule.
   */
  nonInputs?: Globs;
  /**
   * Whether the suite's tests can observe types. `false` for a suite that
   * runs code (Vitest, Jest, Playwright, `bun test`): a change that reaches
   * its tests only through type-only edges (`import type`, `export type …
   * from`, JSDoc types, declaration files) selects none of them. For the
   * orphan rule only a declaration file counts as reached that way: list a
   * types-only module under `root` in `nonInputs`. Default:
   * `true`, for a type-checking suite (`tsc`, `vitest --typecheck`).
   */
  types?: boolean;
  /**
   * The step output `bivium plan --github` writes the selection
   * to. Default: `<name>-tests`.
   */
  output?: string;
  /**
   * The suite's recorded test durations, in the format of `bun test
   * --timings`: `{ "version": 1, "files": { "<path>": <ms> } }`, keyed by
   * repository path. Shards balance by them, and `bivium run` passes the
   * files longest first. A missing file, or one that doesn't parse (with a
   * warning), counts every test the same. A change to it selects nothing.
   * Default: `.bivium/timings/<name>.json`.
   */
  timings?: string;
  /**
   * Splits the selection into shards for a CI matrix, balanced by
   * `timings`: a count, or the fewest shards whose slowest one is
   * estimated at most `targetMs`, up to `max`. Never more shards than
   * selected files. Default: no shards.
   */
  shards?: number | ShardTarget;
  /**
   * `"shadow"` keeps a store of which tests passed on which inputs, in
   * `.bivium/results/<name>.json`: `bivium record` writes it, and
   * `bivium plan` says how many selected tests it has a pass of. Every
   * selected test still runs. `"local"` does that, and `bivium run`
   * outside CI also stores its own passes, from `report`, in
   * `.bivium/local/<name>.json`, and skips a test it has a pass of.
   * Default: no store.
   */
  results?: "shadow" | "local";
  /**
   * The report `run`'s command writes, a repository path: JUnit XML or
   * Playwright's JSON. `results: "local"` reads it.
   */
  report?: string;
}

/** How many shards: the fewest that keep each within `targetMs`. */
export interface ShardTarget {
  /** The longest a shard may take, by `timings`. */
  targetMs: number;
  /** The most shards to split into, up to 256. */
  max: number;
}

/** A `bivium.config.ts`. `Suite` is the union of the suite names. */
export interface Config<Suite extends string = string> {
  suites: Readonly<Record<Suite, SuiteConfig>>;
  /** Plugins that narrow what a change to some files selects. */
  narrowers?: readonly Narrower<NoInfer<Suite>>[];
  /**
   * Paths (directories or files, not globs) the graph reads. A changed file
   * outside them that isn't ignored runs everything. Default: the
   * whole repository.
   */
  roots?: string | readonly string[];
  /**
   * Files no test can observe except through an edge (docs, stories). A
   * change to one selects only the tests that reach it: it never runs a
   * suite by the orphan rule, and doesn't select the tests whose
   * dependencies are unknown.
   */
  ignore?: Globs;
  /**
   * Specifier prefix → path, as the bundler aliases it: `{ "my-package":
   * "src" }`. Tried before `package.json` `exports`.
   */
  alias?: Readonly<Record<string, string>>;
  /**
   * Generated file glob → its inputs, which it depends on transitively, as
   * with `@depends-on`: `{ "dist/*.css": ["styles/**"] }`. In an input,
   * `$1`, `$2`… stand for what the key's wildcards (`*`, `**`, `?`, `{…}`,
   * numbered from the left) matched: `{ "dist/*.css": "styles/$1.scss" }`.
   */
  edges?: Readonly<Record<string, Globs>>;
  /**
   * File glob → the files it reads as text, as with `@reads`: only a direct
   * change to one of them counts, not a change to what it imports, and
   * their unknown dependencies don't spread to it. Values take `$1`… as in
   * `edges`: `{ "tests/*.test.ts": "tests/__snapshots__/$1.test.ts.snap" }`.
   */
  reads?: Readonly<Record<string, Globs>>;
  /**
   * The selector's own files, which can't be trusted to select themselves.
   * The config file is always one.
   */
  self?: Globs;
  /**
   * Files only an import reaches. Deleting one never orphans a suite: an
   * importer left pointing at it doesn't resolve, so it runs anyway.
   */
  importOnly?: Globs;
  /**
   * Files whose disk reads and non-literal imports reach no file of the
   * repository: a library's `fs` calls on the paths its caller passes, a
   * test that reads only the temporary files it writes. Those add no
   * unknown; an `@depends-on` or `@reads` still declares what one does read.
   */
  hermetic?: Globs;
  /**
   * Modules that may bind named imports as barrels. Default: every module
   * made only of re-exports.
   */
  barrels?: Globs;
  /**
   * Packages to treat as external though no `package.json` declares them:
   * ones a dependency installs. Any other undeclared bare specifier
   * is unknown.
   */
  external?: readonly string[];
  /**
   * Packages no test uses except by importing them: linters, formatters,
   * type packages and other tools CI runs on its own (`@biomejs/biome`,
   * `knip`, `@types/*`). Globs over package names. A lockfile change selects
   * the importers of each package it changes, and of each package that
   * depends on one; a changed package that reaches a declared or imported
   * package no test imports runs everything, unless that package is here.
   * With `loadedByName` set, only packages with a `bin` need listing.
   */
  inert?: Globs;
  /**
   * Packages a test may load other than by an import bivium sees: a test
   * environment, a plugin a config names by string (`jsdom`, `happy-dom`,
   * `ts-jest`). Globs over package names. Setting it, even to `[]`, says
   * every other package without an executable is loaded only by imports, so
   * a lockfile change that reaches one no test imports selects nothing
   * beyond its importers. A package with a `bin` in the lockfile is always
   * taken to be one a test may run. Default: unset, and any package may be.
   */
  loadedByName?: Globs;
  /** Suffixes tried after a specifier, in order. */
  extensions?: readonly string[];
  /**
   * Globs `bivium check` allows to be dead: an `@depends-on`, `@reads`,
   * `@lists` or `import.meta.glob` pattern in `file`, or an `edges` or
   * `reads` key or value or a suite's `setup` when `file` is the config's,
   * as written there, that matches no file or matches files a change to
   * which selects nothing (ignored, and not in the graph). Each needs a
   * reason, and an entry that matches no dead glob fails the check, so the
   * list stays current.
   */
  deadGlobs?: readonly { file: string; glob: string; reason: string }[];
  /**
   * Nodes `bivium check` allows to have unknown dependencies, each with a
   * reason. With this set, even to `[]`, `check` fails on an unknown node
   * some test reaches that isn't listed, and on a listed node that's no
   * longer unknown, so a new unknown can't hide behind one that went away.
   */
  knownUnknowns?: readonly { file: string; reason: string }[];
  /** The default base ref. */
  base?: string;
  /**
   * The extraction cache's directory, or `false` for none. Default:
   * `node_modules/.cache/bivium`, or `.bivium/cache` without `node_modules`.
   */
  cache?: boolean | string;
}

/** A suite's selected tests. */
export type Selection =
  { mode: "all" } | { mode: "none" } | { mode: "some"; files: string[] };

/** One shard of a suite's selection, its files longest first. */
export interface Shard {
  /** Its number, from 1. */
  shard: number;
  files: string[];
  /**
   * The sweep cases this shard runs, by the test file each belongs
   * to, when a test's cases were split across shards. Two sweeps can
   * share a universe, so a flat list would merge theirs into one.
   * Empty when no test's cases were split.
   */
  cases: Record<string, string[]>;
  /** The sum of its files' recorded durations, the median for the rest. */
  estimatedMs: number;
}

/** What a suite's shards were balanced by. */
export interface ShardTimings {
  /** The suite's `timings` file, repository-relative. */
  file: string;
  /** How many of the files split have a recorded duration. */
  timed: number;
  /**
   * What a file with no recorded duration counts as: the median of the
   * suite's recorded ones, or 1 when it has none.
   */
  medianMs: number;
  /**
   * What's wrong with a timings file that doesn't parse, which is then
   * read as empty, so the split is by count.
   */
  problem?: string;
}

/** What a suite's result store has of its selection. */
export interface SuiteResults {
  /** The suite's store, repository-relative. */
  file: string;
  /** How many tests are selected. */
  selected: number;
  /**
   * The selected tests that already passed on the same inputs. They
   * still run.
   */
  passed: string[];
  /** What's wrong with a store that doesn't parse, then read as empty. */
  problem?: string;
}

/** Why some suites run in full, for a program to act on. */
export interface FullRunCause<Suite extends string = string> {
  /**
   * `self`: the selector's own file changed. `wiring`: a suite's `wiring`
   * file, or a package one loads. `outside`: a file outside the roots.
   * `lockfile`: a lockfile added, deleted, unreadable, or with changed
   * settings. `package`: a changed package no test imports.
   * `orphan`: a file under a suite's `root` no test of it reaches.
   * `narrower`: a narrower that couldn't decide.
   */
  kind:
    | "self"
    | "wiring"
    | "outside"
    | "lockfile"
    | "package"
    | "orphan"
    | "narrower";
  /** The suites it runs in full. */
  suites: Suite[];
  /** The changed file, when one is the cause. */
  file?: string;
  /** For `package`: the package no test imports. */
  package?: string;
  /** For `narrower`: its name. */
  narrower?: string;
  /** The sentence `reasons` has for it. */
  message: string;
}

/** Options for {@link plan}. */
export interface PlanOptions<Suite extends string = string> {
  /** The repository. Default: the current directory. */
  cwd?: string;
  /**
   * The ref to compare the working tree with. Default: the config's `base`,
   * else the upstream default branch.
   */
  base?: string;
  /** The config. Default: the `bivium.config.*` file in `cwd`. */
  config?: Config<Suite>;
  /** Overrides the config's `cache`: a directory, or `false` for none. */
  cache?: boolean | string;
}

/** What {@link plan} selected. */
export interface PlanResult<Suite extends string = string> {
  /** Each suite's tests: `all`, `none`, or the files that can be affected. */
  suites: Record<Suite, Selection>;
  /**
   * Per suite, each selected test that needs only some of its
   * `@depends-on-each` cases → those cases: the matches a change reaches. A
   * test not listed runs every case, and a full run lists none.
   */
  cases: Record<Suite, Record<string, string[]>>;
  /** Why a suite runs in full. */
  reasons: string[];
  /** The same, as data: one per reason, in order. */
  causes: FullRunCause<Suite>[];
  /** How many test files each suite has. */
  totals: Record<Suite, number>;
  /**
   * A line per package a lockfile or `package.json` change changed, and that
   * selects through its importers or nothing: `bun.lock: svelte 5.1.0 →
   * 5.2.0`.
   */
  packages: string[];
  base: string;
  /**
   * The merge base of `base` and `HEAD`, which the working tree is
   * compared with.
   */
  mergeBase: string;
  /** The files changed since the merge base, untracked ones included. */
  changed: string[];
  /** What each narrower that ran returned. */
  narrowed: { name: string; result: NarrowResult }[];
  /**
   * Each suite with `shards` → its selection split into shards, balanced
   * by its `timings`; a selection of all lists every test, and none
   * gives no shards.
   */
  shards: Partial<Record<Suite, Shard[]>>;
  /** Each suite with `shards` → what its shards were balanced by. */
  timings: Partial<Record<Suite, ShardTimings>>;
  /** Each suite with `results` → what its store has of the selection. */
  results: Partial<Record<Suite, SuiteResults>>;
}

/** A tree a narrower reads files from. */
export interface Tree {
  /** The commit, or `undefined` for the working tree. */
  commit: string | undefined;
  /** A file's text in this tree, or `undefined` if it has none. */
  read(path: string): Promise<string | undefined>;
  /**
   * A file's git blob id in this tree, or `undefined` if it has none: the
   * same in every tree where the file has the same content.
   */
  oid(path: string): Promise<string | undefined>;
  /**
   * An id for the files `globs` match in this tree: the same in every tree
   * where they have the same paths and content, so it keys work done
   * on them.
   */
  id(globs: Globs): Promise<string>;
}

/** The working tree's dependency graph, read-only. */
export interface GraphView<Suite extends string = string> {
  /**
   * Every node: repository files, barrel names (`src/index.js#Button`) and
   * packages (`pkg:svelte`).
   */
  nodes(): readonly string[];
  /** The nodes that import `node` directly. */
  importers(node: string): readonly string[];
  /**
   * Every node that depends on one of `nodes`, transitively and including
   * them, not counting files whose dependencies are unknown.
   */
  dependents(nodes: Iterable<string>): ReadonlySet<string>;
  tests(suite: Suite): readonly string[];
}

/** What a narrower is given. `Cached` is what it keeps in `cache`. */
export interface NarrowContext<
  Suite extends string = string,
  Cached = unknown,
> {
  /** The repository's root directory. */
  root: string;
  /** The merge base, which the working tree is compared with. */
  base: Tree;
  /** The working tree. */
  head: Tree;
  /** The changed files the narrower matches. */
  changed: readonly string[];
  graph: GraphView<Suite>;
  /**
   * The narrower's own, for the process: what it keeps here, such as a
   * compile keyed by a tree's `id`, a later call gets back. A `cost`
   * replay shares it across its commits, where one commit's head is the
   * next one's base.
   */
  cache: Map<string, Cached>;
}

/**
 * Finer seeds for the matched files, with an optional line for the CLI to
 * print, or why the narrower can't tell: its suites then run in full.
 */
export type NarrowResult =
  { seeds: readonly string[]; note?: string } | { all: string };

/**
 * Replaces the coarse seeds of some changed files with finer ones from a
 * semantic diff: a stylesheet change seeded with the sources that render a
 * changed rule, instead of every page that loads the stylesheet.
 *
 * The matched files still seed the walk, but it stops at the `opaque`
 * nodes they reach the tests through; the narrower's seeds stand in for
 * those. A narrower can only narrow: its selection is cut to what the
 * coarse walk selects. One that can't decide returns `{ all: reason }`,
 * and one that throws counts as that.
 */
export interface Narrower<Suite extends string = string, Cached = unknown> {
  /** Names it in reasons: `css/: …`. */
  name: string;
  /** The changed files it narrows. */
  match: Globs;
  /** The generated nodes its seeds stand in for, such as `dist/*.css`. */
  opaque: Globs;
  /** The suites it narrows. Default: every suite. */
  suites?: readonly Suite[];
  narrow(
    context: NarrowContext<Suite, Cached>,
  ): NarrowResult | Promise<NarrowResult>;
}
