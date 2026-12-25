// The result store: a key per test that passed, over everything the graph
// says it depends on, so a later plan knows which selected tests already
// passed on the same inputs. In shadow mode it only counts them: every
// selected test still runs, and `record` names a stored pass that failed.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { arch, platform } from "node:os";
import { resolve } from "node:path";

import { mapLimit } from "./bounded.ts";
import type { Computed } from "./compute.ts";
import type { ResolvedConfig, ResolvedSuite } from "./config.ts";
import { inRoot } from "./config.ts";
import { runtime } from "./env.ts";
import { isRepoPath, READS_IN_FLIGHT } from "./git.ts";
import type { FileDeps } from "./graph.ts";
import { isPackageFile } from "./lockfile.ts";
import { byCodeUnit } from "./sorted.ts";
import type { SuiteResults } from "./types.ts";

// Bumped when what a key covers changes, so no older pass matches.
const KEY_VERSION = 1;
const DAY_MS = 86_400_000;
const KEPT_DAYS = 90;
const MOST_ENTRIES = 10_000;

export interface StoredPass {
  test: string;
  // Milliseconds since the epoch.
  at: number;
}

export type Store = Map<string, StoredPass>;

interface Step {
  to: string[];
  reads: string[];
  lists: string[];
  unknown: boolean;
}

interface Reached {
  nodes: Set<string>;
  reads: Set<string>;
  lists: Set<string>;
  unknown: boolean;
}

// Every node a test depends on, by the edges the plan walks backward:
// type-only ones only for a suite that observes types, none into a
// non-input, a file read as text without what it imports, and a listed
// file by its name alone.
function createWalk(computed: Computed, suite: ResolvedSuite) {
  const { graph } = computed;
  const files = [...graph.keys()].filter(
    (node) => !node.startsWith("pkg:") && !node.includes("#"),
  );
  const matched = new Map<string, string[]>();
  const matches = (globs: readonly RegExp[]) =>
    globs.flatMap((glob) => {
      let found = matched.get(glob.source);
      if (found === undefined) {
        found = files.filter((file) => glob.test(file));
        matched.set(glob.source, found);
      }
      return found;
    });
  const steps = new Map<string, Step>();
  const read = (deps: FileDeps): Step => ({
    to: [...deps.files]
      .filter((file) => suite.types || !deps.types?.has(file))
      .concat(matches(deps.patterns))
      .filter((node) => !suite.isNonInput(node)),
    reads: matches(deps.reads),
    lists: matches(deps.lists ?? []),
    unknown: deps.unknown.length > 0,
  });
  return (from: readonly string[]): Reached => {
    const reached: Reached = {
      nodes: new Set(from),
      reads: new Set(),
      lists: new Set(),
      unknown: false,
    };
    // A Set's iterator also visits what's added while it runs.
    for (const node of reached.nodes) {
      let step = steps.get(node);
      if (step === undefined) {
        const deps = graph.get(node);
        step = deps
          ? read(deps)
          : { to: [], reads: [], lists: [], unknown: false };
        steps.set(node, step);
      }
      for (const next of step.to) reached.nodes.add(next);
      for (const file of step.reads) reached.reads.add(file);
      for (const file of step.lists) reached.lists.add(file);
      reached.unknown ||= step.unknown;
    }
    return reached;
  };
}

// Lockfiles the package diff doesn't parse.
const OTHER_LOCKFILE = /(?:^|\/)(?:yarn\.lock|bun\.lockb)$/;

// The files that can change any test's result though no test reaches them,
// which a key must hold or a pass from before a runner config changed
// would still match: the ones whose change runs the whole suite, and the
// settings the graph was resolved with.
function sharedInputs(
  config: ResolvedConfig,
  suite: ResolvedSuite,
  { graph, listed, tsconfigFiles }: Computed,
  walk: (from: readonly string[]) => Reached,
  reached: ReadonlySet<string>,
): Set<string> {
  const settings = new Set(tsconfigFiles);
  const shared = listed.filter((file) => {
    if (
      isPackageFile(file) ||
      settings.has(file) ||
      config.isSelf(file) ||
      suite.isWiring(file)
    ) {
      return true;
    }
    if (config.isIgnored(file) || suite.isNonInput(file)) return false;
    return (
      OTHER_LOCKFILE.test(file) ||
      !graph.has(file) ||
      (!reached.has(file) &&
        !suite.isPage(file) &&
        suite.roots.some((root) => inRoot(file, root)))
    );
  });
  const wiring = walk(shared.filter((file) => suite.isWiring(file)));
  return new Set([...shared, ...wiring.nodes, ...wiring.reads]);
}

export interface InputKeys {
  // Test → its key. A test that reaches a file whose dependencies can't be
  // read has none, since its inputs aren't all known.
  keys: Map<string, string>;
  // Whether an untracked file is one of the shared inputs. No key holds
  // it, since a CI job that records has untracked reports of its own.
  untracked: boolean;
}

export async function inputKeys(
  config: ResolvedConfig,
  suite: ResolvedSuite,
  computed: Computed,
  tests: readonly string[],
): Promise<InputKeys> {
  const walk = createWalk(computed, suite);
  const wanted = new Set(tests);
  const walks = new Map<string, Reached>();
  const reached = new Set<string>();
  // Every test's walk, since a file only an unselected test reaches isn't
  // a shared input.
  for (const test of computed.plan.tests[suite.name] ?? []) {
    const from = walk([test]);
    for (const node of from.nodes) reached.add(node);
    for (const file of from.reads) reached.add(file);
    if (wanted.has(test) && !from.unknown) walks.set(test, from);
  }
  const shared = sharedInputs(config, suite, computed, walk, reached);
  const paths = new Set(shared);
  for (const { nodes, reads } of walks.values()) {
    for (const node of nodes) paths.add(node);
    for (const file of reads) paths.add(file);
  }
  const ids = new Map<string, string>();
  await mapLimit([...paths], READS_IN_FLIGHT, async (path) => {
    // A package or a barrel's name has no blob, since it's no file: the
    // lockfile, or the files the name leads to, are keyed instead.
    const isFile =
      !path.startsWith("pkg:") && !path.includes("#") && isRepoPath(path);
    ids.set(path, (isFile && (await computed.ids.oid(path))) || "");
  });
  const line = (kind: string) => (path: string) =>
    `${kind} ${path}\0${ids.get(path) ?? ""}`;
  const hash = (lines: readonly string[]) =>
    createHash("sha1").update(lines.join("\n")).digest("hex");
  const isUntracked = (path: string) => computed.untracked.has(path);
  const environment = hash([
    `${KEY_VERSION} ${runtime()} ${platform()} ${arch()}`,
    `${suite.name}\0${suite.run ?? ""}\0${suite.runAll ?? ""}`,
    ...[...shared]
      .filter((path) => !isUntracked(path))
      .sort(byCodeUnit)
      .map(line("shared")),
  ]);
  const keys = new Map<string, string>();
  for (const [test, { nodes, reads, lists }] of walks) {
    keys.set(
      test,
      hash([
        environment,
        test,
        ...[...nodes].sort(byCodeUnit).map(line("file")),
        ...[...reads].sort(byCodeUnit).map(line("read")),
        ...[...lists].sort(byCodeUnit).map((path) => `list ${path}`),
      ]),
    );
  }
  return { keys, untracked: [...shared].some(isUntracked) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStore(text: string): Store | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.entries)) {
    return undefined;
  }
  const store: Store = new Map();
  for (const [key, entry] of Object.entries(value.entries)) {
    if (!isRecord(entry) || typeof entry.test !== "string") return undefined;
    const at = typeof entry.at === "string" ? Date.parse(entry.at) : NaN;
    if (Number.isNaN(at)) return undefined;
    store.set(key, { test: entry.test, at });
  }
  return store;
}

// A missing store is a first run. A bad one is read as empty, with the
// problem to warn of, since a store that skips nothing is always right.
export async function loadStore(
  root: string,
  suite: ResolvedSuite,
): Promise<{ store: Store; problem?: string }> {
  let text: string;
  try {
    text = await readFile(resolve(root, suite.resultsFile), "utf-8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { store: new Map() };
    }
    const why = error instanceof Error ? error.message : String(error);
    return { store: new Map(), problem: `unreadable: ${why}` };
  }
  const store = parseStore(text);
  return store === undefined
    ? { store: new Map(), problem: "not a version 1 result store" }
    : { store };
}

export function storeText(store: Store): string {
  const entries = [...store]
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(
      ([key, { test, at }]) =>
        [key, { test, at: new Date(at).toISOString() }] as const,
    );
  const body = { version: 1, entries: Object.fromEntries(entries) };
  return `${JSON.stringify(body, null, 2)}\n`;
}

// A failure takes its key back out, since inputs that both pass and fail
// say nothing. What's old, or past the cap, goes, so the file stays small.
export function mergeStore(
  before: Store,
  passed: ReadonlyMap<string, string>,
  failed: Iterable<string>,
  nowMs: number,
): Store {
  const merged: Store = new Map(before);
  for (const key of failed) merged.delete(key);
  for (const [test, key] of passed) merged.set(key, { test, at: nowMs });
  const oldest = nowMs - KEPT_DAYS * DAY_MS;
  return new Map(
    [...merged]
      .filter(([, { at }]) => at >= oldest)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, MOST_ENTRIES),
  );
}

export async function readResults(
  root: string,
  config: ResolvedConfig,
  computed: Computed,
): Promise<Record<string, SuiteResults>> {
  const found: Record<string, SuiteResults> = {};
  for (const suite of config.suites) {
    if (suite.results === undefined) continue;
    const { store, problem } = await loadStore(root, suite);
    const selection = computed.plan.suites[suite.name];
    const selected =
      selection === undefined || selection.mode === "none"
        ? []
        : selection.mode === "some"
          ? selection.files
          : (computed.plan.tests[suite.name] ?? []);
    const { keys, untracked } =
      store.size === 0 || selected.length === 0
        ? { keys: new Map<string, string>(), untracked: false }
        : await inputKeys(config, suite, computed, selected);
    found[suite.name] = {
      file: suite.resultsFile,
      selected: selected.length,
      passed: untracked
        ? []
        : selected.filter((test) => store.has(keys.get(test) ?? "")),
      ...(problem !== undefined && { problem }),
    };
  }
  return found;
}
