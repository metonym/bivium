// `bivium cost`: which files' edits ran the most tests, from replaying a
// window of history through the selection `plan` makes, each commit
// against its first parent.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { pathToFileURL } from "node:url";

import { type Args, json, type Out, usageError } from "./args.ts";
import { mapLimit } from "./bounded.ts";
import { cacheDir, ExtractionCache } from "./cache.ts";
import { findSuite } from "./commands.ts";
import {
  type Computed,
  computePlan,
  type NarrowCaches,
  prepare,
} from "./compute.ts";
import { CONFIG_FILES, loadConfigFile, type ResolvedConfig } from "./config.ts";
import { nowMs } from "./env.ts";
import { BiviumError } from "./errors.ts";
import {
  type GitOid,
  READS_IN_FLIGHT,
  readTree,
  type RepoPath,
  type TreeEntry,
} from "./git.ts";
import {
  type BlobReader,
  commitRevision,
  createBlobReader,
  type HistoryWindow,
  nextTree,
  readDiffs,
  readWindow,
} from "./history.ts";
import { duration } from "./human.ts";
import type { Plan } from "./plan.ts";
import { extract, formatOf } from "./scan.ts";
import { durationsOf, loadTimings } from "./shards.ts";
import { byCodeUnit } from "./sorted.ts";
import {
  aligned,
  closingLine,
  createProgress,
  headerRow,
  isDumb,
  MEASURE,
  type Paint,
  plural,
  SEPARATOR,
  SILENT,
  textWidth,
  truncatePath,
  truncateWords,
} from "./terminal.ts";
import type { Selection } from "./types.ts";

const DEFAULT_LIMIT = 20;
// The fewest columns a cut path keeps, so its file name still shows.
const MIN_PATH = 16;
// More would push the table off a screen; `--json` has every
// skipped commit.
const SHOWN_REASONS = 2;

interface FileCost {
  // The replayed commits that changed it.
  changes: number;
  // The tests its changes reached, a test that several changed files of
  // one commit reach counted for each.
  tests: number;
  // Its part of the test runs and of their recorded time: a test that
  // several changed files of one commit reach is split equally among them.
  runs: number;
  ms: number;
  // Whether a narrower would have narrowed one of its changes, had it run.
  bounded: boolean;
}

interface Skipped {
  commit: string;
  message: string;
}

const EMPTY: ReadonlySet<string> = new Set();

function selectedBy(
  selection: Selection | undefined,
  all: readonly string[],
): ReadonlySet<string> {
  if (selection === undefined || selection.mode === "none") return EMPTY;
  return new Set(selection.mode === "some" ? selection.files : all);
}

// A full run is charged to the files its causes name, and to a
// narrower's matched files when it couldn't decide, since that cause
// names no file.
function causesOf(
  { plan, changed, narrowed }: Computed,
  suite: string,
): string[] {
  const files = new Set<string>();
  for (const cause of plan.causes) {
    if (!cause.suites.includes(suite)) continue;
    if (cause.file !== undefined) files.add(cause.file);
    const ran = narrowed.find(
      ({ narrower }) => narrower.name === cause.narrower,
    );
    if (ran === undefined) continue;
    for (const file of changed.filter(ran.narrower.match)) files.add(file);
  }
  return [...files];
}

// Each test a commit's plan selects is credited to the changed files that
// reach it: those whose plan alone, on the same graph, selects it. A test
// no file selects alone, which only several changes together reach, goes
// to every file that could select anything. A full run goes to the files
// that caused it. The credit is split equally, so the files' costs add up
// to what the commit's plan ran.
function addCosts(
  costs: Map<string, FileCost>,
  computed: Computed,
  config: ResolvedConfig,
  suites: readonly string[],
  msOf: (suite: string, all: readonly string[]) => (test: string) => number,
  isBounded: (file: string) => boolean,
) {
  const { plan, changed, graph, planFor } = computed;
  const costOf = (file: string) => {
    let cost = costs.get(file);
    if (cost === undefined) {
      cost = { changes: 0, tests: 0, runs: 0, ms: 0, bounded: false };
      costs.set(file, cost);
    }
    return cost;
  };
  for (const file of changed) {
    const cost = costOf(file);
    cost.changes++;
    if (isBounded(file)) cost.bounded = true;
  }
  // invariant: an ignored file the graph lacks reaches nothing, since the
  // plan's classify drops it, so it's never credited with a test.
  const reaching = changed.filter(
    (file) => graph.has(file) || !config.isIgnored(file),
  );
  const candidates = reaching.length > 0 ? reaching : changed;
  const alone = new Map<string, Plan>();
  const planOf = (file: string) => {
    let found = alone.get(file);
    if (found === undefined) {
      found = planFor([file]);
      alone.set(file, found);
    }
    return found;
  };
  for (const suite of suites) {
    const selection = plan.suites[suite];
    if (selection === undefined || selection.mode === "none") continue;
    const all = plan.tests[suite] ?? [];
    const tests = selection.mode === "some" ? selection.files : all;
    const ms = msOf(suite, all);
    const caused = plan.full.includes(suite) ? causesOf(computed, suite) : [];
    let creditedTo: (test: string) => readonly string[];
    if (caused.length > 0) creditedTo = () => caused;
    else if (candidates.length <= 1) creditedTo = () => candidates;
    else {
      const reached = candidates.map(
        (file) => [file, selectedBy(planOf(file).suites[suite], all)] as const,
      );
      creditedTo = (test) => {
        const files = reached.flatMap(([file, set]) =>
          set.has(test) ? [file] : [],
        );
        return files.length > 0 ? files : candidates;
      };
    }
    for (const test of tests) {
      const files = creditedTo(test);
      const testMs = ms(test);
      for (const file of files) {
        const cost = costOf(file);
        cost.tests++;
        cost.runs += 1 / files.length;
        cost.ms += testMs / files.length;
      }
    }
  }
}

// A relative import of a config loaded from git would resolve against the
// cache directory it's written to, so it's pointed at the working tree's
// file instead.
function withAbsoluteImports(text: string, path: string, root: string): string {
  if (path.endsWith(".json")) return text;
  const dir = dirname(join(root, path));
  let rewritten = text;
  for (const { specifier } of extract(formatOf(path), text).imports) {
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
    const url = JSON.stringify(pathToFileURL(resolve(dir, specifier)).href);
    for (const quote of ['"', "'"]) {
      rewritten = rewritten.split(`${quote}${specifier}${quote}`).join(url);
    }
  }
  return rewritten;
}

type Loaded = { config: ResolvedConfig } | { message: string };

// Each commit's config, by its blob: the working tree's when the text is
// the same, else that version, written under the cache directory so its
// package imports resolve from the repository's node_modules.
function createConfigLoader(
  root: string,
  current: ResolvedConfig,
  named: boolean,
  reader: BlobReader,
) {
  const file = current.file ?? "";
  // A config outside the repository isn't in its history, so every
  // commit plans with it.
  const outside = file === "" || isAbsolute(file);
  const currentText = outside
    ? undefined
    : (() => {
        try {
          return readFileSync(join(root, file), "utf-8");
        } catch {
          return undefined;
        }
      })();
  const dir = join(
    cacheDir(root, current.cache === false ? undefined : current.cache) ?? root,
    "configs",
  );
  const loaded = new Map<string, Promise<Loaded>>();
  const load = async (path: string, oid: GitOid): Promise<Loaded> => {
    const text = await reader.read(oid);
    if (text === undefined) {
      return { message: `bivium config: ${path}: unreadable` };
    }
    if (path === file && text === currentText) return { config: current };
    mkdirSync(dir, { recursive: true });
    const temporary = join(
      dir,
      `${oid}-${basename(path, extname(path))}${extname(path)}`,
    );
    try {
      writeFileSync(temporary, withAbsoluteImports(text, path, root));
      const { config } = await loadConfigFile(temporary, path);
      const { isSelf } = config;
      return {
        config: {
          ...config,
          file: path,
          isSelf: (other) => other === path || isSelf(other),
        },
      };
    } catch (error) {
      if (error instanceof BiviumError && error.kind === "config") {
        return { message: error.message };
      }
      throw error;
    } finally {
      rmSync(temporary, { force: true });
    }
  };
  return (tree: ReadonlyMap<string, TreeEntry>): Promise<Loaded> => {
    if (outside) return Promise.resolve({ config: current });
    const path = named ? file : CONFIG_FILES.find((name) => tree.has(name));
    const entry = path === undefined ? undefined : tree.get(path);
    if (path === undefined || entry === undefined) {
      return Promise.resolve({
        message: named
          ? `bivium: no config found at ${file}`
          : `bivium: no config found: looked for ${CONFIG_FILES.join(", ")}`,
      });
    }
    const key = `${path}\0${entry.oid}`;
    let found = loaded.get(key);
    if (found === undefined) {
      found = load(path, entry.oid);
      loaded.set(key, found);
    }
    return found;
  };
}

function parseLimit(value: string | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 0) {
    throw usageError(
      "BV_BAD_OPTION_VALUE",
      "bivium cost: --limit takes a whole number (0 for every file)",
    );
  }
  return limit;
}

interface Row {
  file: string;
  changes: number;
  testsPerChange: number;
  testRuns: number;
  costMs?: number;
  shareRatio: number;
  // With narrowers skipped, for a file one would have narrowed: its
  // counts are the most its changes could have selected.
  upperBound?: true;
}

const rounded = (value: number, places: number) => {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
};

function rowsOf(costs: ReadonlyMap<string, FileCost>, timed: boolean): Row[] {
  const measure = (cost: FileCost) => (timed ? cost.ms : cost.runs);
  let total = 0;
  for (const cost of costs.values()) total += measure(cost);
  return [...costs]
    .sort(
      ([a, x], [b, y]) =>
        measure(y) - measure(x) || y.changes - x.changes || byCodeUnit(a, b),
    )
    .map(([file, cost]) => ({
      file,
      changes: cost.changes,
      testsPerChange: rounded(cost.tests / cost.changes, 2),
      testRuns: rounded(cost.runs, 3),
      ...(timed && { costMs: Math.round(cost.ms) }),
      shareRatio: total === 0 ? 0 : rounded(measure(cost) / total, 4),
      ...(cost.bounded && { upperBound: true as const }),
    }));
}

function percent(ratio: number): string {
  if (ratio > 0 && ratio < 0.005) return "<1%";
  return `${Math.round(ratio * 100)}%`;
}

function count(value: number): string {
  if (Number.isInteger(value) || value >= 100) return String(Math.round(value));
  return value.toFixed(1);
}

function isoDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function windowText(after: HistoryWindow["after"]): string {
  return after.kind === "date"
    ? `since ${isoDate(after.seconds)}`
    : `since ${after.commit.slice(0, 7)}`;
}

// Many skipped commits share a reason (every one before the config was
// added), so each reason is said once, with how many.
function skipNotes(skipped: readonly Skipped[]): string[] {
  const byMessage = new Map<string, number>();
  for (const { message } of skipped) {
    byMessage.set(message, (byMessage.get(message) ?? 0) + 1);
  }
  const notes = [...byMessage]
    .slice(0, SHOWN_REASONS)
    .map(([message, n]) => `skipped ${n}: ${message}`);
  const more = byMessage.size - SHOWN_REASONS;
  if (more > 0) notes.push(`+ ${plural(more, "more reason")}: --json for each`);
  return notes;
}

interface Report {
  window: HistoryWindow;
  replayed: number;
  skipped: Skipped[];
  rows: Row[];
  timed: boolean;
  by: string;
  narrowers: boolean;
  limit: number;
  elapsedMs: number;
}

// Without narrowers, a change one would have narrowed counts every test
// the graph reaches, so the files it matched read high.
function boundNote(rows: readonly Row[]): string {
  const bounded = rows.filter((row) => row.upperBound).length;
  if (bounded === 0) return "narrowers skipped: no change matched one";
  return bounded === 1
    ? "narrowers skipped: the count for the 1 file they narrow is an upper bound"
    : `narrowers skipped: counts for the ${bounded} files they narrow are upper bounds`;
}

function formatReport(
  {
    window,
    replayed,
    skipped,
    rows,
    timed,
    by,
    narrowers,
    limit,
    elapsedMs,
  }: Report,
  paint: Paint,
  terminal: boolean,
): string {
  const commits = window.commits.length;
  const costly = rows.filter((row) => row.shareRatio > 0);
  const total = rows.reduce(
    (sum, row) => sum + (timed ? (row.costMs ?? 0) : row.testRuns),
    0,
  );
  const totalText = timed
    ? `${duration(total)} of tests`
    : plural(Math.round(total), "test run");
  const over = plural(replayed, "commit");
  const [top] = costly;
  let verdict: string;
  if (commits === 0)
    verdict = `no commits to replay ${windowText(window.after)}`;
  else if (top === undefined) verdict = `no tests selected over ${over}`;
  else {
    const rest = ` leads at ${percent(top.shareRatio)} of ${totalText} over ${over}`;
    const room = MEASURE - textWidth(rest);
    const file = terminal
      ? truncatePath(top.file, Math.max(room, MIN_PATH))
      : top.file;
    verdict = `${paint.bold(file)}${rest}`;
  }
  const context = [
    windowText(window.after),
    skipped.length > 0
      ? `${replayed} of ${plural(commits, "commit")} replayed, ${skipped.length} skipped`
      : `${plural(replayed, "commit")} replayed`,
    by,
  ].join(SEPARATOR);
  const notes = [
    context,
    ...(narrowers ? [] : [boundNote(rows)]),
    ...skipNotes(skipped),
  ].map((note) => paint.dim(terminal ? truncateWords(note, MEASURE) : note));
  const lines = [verdict, ...notes];
  const shown = limit === 0 ? costly : costly.slice(0, limit);
  if (shown.length > 0) {
    const cells = (file: string, row: Row) => [
      file,
      String(row.changes),
      row.testsPerChange.toFixed(1),
      timed ? duration(row.costMs ?? 0) : count(row.testRuns),
      percent(row.shareRatio),
    ];
    const header = headerRow(paint, [
      "file",
      "changes",
      "tests/change",
      timed ? "time" : "runs",
      "share",
    ]);
    const right = [1, 2, 3, 4];
    let table = aligned(
      [header, ...shown.map((row) => cells(row.file, row))],
      right,
    );
    const widest = Math.max(...table.map(textWidth));
    if (terminal && widest > MEASURE) {
      const fileWidth = Math.max(...shown.map((row) => textWidth(row.file)));
      const room = Math.max(fileWidth - (widest - MEASURE), MIN_PATH);
      table = aligned(
        [
          header,
          ...shown.map((row) => cells(truncatePath(row.file, room), row)),
        ],
        right,
      );
    }
    lines.push("", ...table);
    const hidden = costly.length - shown.length;
    if (hidden > 0) {
      lines.push(
        paint.dim(
          `  + ${plural(hidden, "more file")}: --limit 0 for all, --json for each`,
        ),
      );
    }
  }
  const what = `Replayed ${replayed} of ${plural(commits, "commit")}`;
  const done = terminal
    ? closingLine(paint, what, duration(elapsedMs))
    : `${what}${SEPARATOR}${duration(elapsedMs)}`;
  lines.push("", done);
  return lines.join("\n");
}

export async function costCommand({ flags }: Args, out: Out): Promise<0> {
  const limit = parseLimit(flags.get("--limit"));
  const narrowers = !flags.has("--no-narrowers");
  const { root, config } = await prepare({
    cwd: flags.get("--cwd"),
    // The window's commits are each planned against their parent.
    base: "HEAD",
    configFile: flags.get("--config"),
  });
  const one = findSuite(config, flags.get("--suite"));
  const suites = one ? [one] : config.suites;
  const names = suites.map((suite) => suite.name);
  const timings = await mapLimit(suites, READS_IN_FLIGHT, (suite) =>
    loadTimings(root, suite),
  );
  for (const [i, { problem }] of timings.entries()) {
    const suite = suites[i];
    if (problem === undefined || suite === undefined) continue;
    out.io.writeError(
      `bivium cost: ${suite.timings}: ${problem}; counting test runs\n`,
    );
  }
  // Seconds and counts don't add, so durations rank only when every suite
  // counted has them.
  const untimed = suites.filter(
    (_, i) =>
      (timings[i]?.recorded.size ?? 0) === 0 ||
      timings[i]?.problem !== undefined,
  );
  const timed = untimed.length === 0;
  const by = timed
    ? "by recorded durations"
    : `by count: no durations for ${untimed.map((suite) => suite.name).join(", ")}`;
  const recordedBy = new Map(
    suites.map((suite, i) => [suite.name, timings[i]?.recorded ?? new Map()]),
  );
  const msOf = (suite: string, all: readonly string[]) => {
    if (!timed) return () => 1;
    const recorded: ReadonlyMap<string, number> =
      recordedBy.get(suite) ?? new Map();
    const { medianMs } = durationsOf(all, recorded);
    return (test: string) => Math.max(1, recorded.get(test) ?? medianMs);
  };

  const window = await readWindow(root, flags.get("--since"), nowMs());
  const asJson = flags.has("--json");
  const progress =
    out.io.stderr && !isDumb(out.io.env) && !out.agent && !asJson
      ? createProgress(out.io.writeError, out.errorPaint, nowMs)
      : SILENT;
  const cache = await ExtractionCache.open(
    cacheDir(root, flags.has("--no-cache") ? false : config.cache),
  );
  const costs = new Map<string, FileCost>();
  const skipped: Skipped[] = [];
  // One commit's head is the next one's base, so a narrower that keys its
  // work by a tree's id finds it here.
  const narrowCaches: NarrowCaches = new Map();
  try {
    using reader = createBlobReader(root);
    const configAt = createConfigLoader(
      root,
      config,
      flags.has("--config"),
      reader,
    );
    const total = window.commits.length;
    const [first] = window.commits;
    progress.step("reading the history", 0);
    const [diffs, oldest] = await Promise.all([
      readDiffs(root, total),
      first === undefined ? new Map() : readTree(root, first.parent),
    ]);
    let tree: ReadonlyMap<RepoPath, TreeEntry> = oldest;
    for (const [i, replay] of window.commits.entries()) {
      progress.step(
        `replaying ${replay.commit.slice(0, 7)} (${i + 1} of ${total})`,
        i / total,
      );
      const diff = diffs.get(replay.commit) ?? { raw: [], patch: "" };
      // invariant: each commit's parent is the one replayed before it.
      tree = nextTree(tree, diff.raw);
      const loaded = await configAt(tree);
      if ("message" in loaded) {
        skipped.push({ commit: replay.commit, message: loaded.message });
        continue;
      }
      const revision = await commitRevision(
        replay,
        tree,
        diff,
        loaded.config.roots,
        reader,
      );
      const computed = await computePlan(root, replay.parent, loaded.config, {
        replay: { revision, cache },
        ...(one && { suites: names }),
        narrowers,
        narrowCaches,
      });
      const counted = loaded.config.narrowers.filter((narrower) =>
        narrower.suites.some((name) => names.includes(name)),
      );
      const isBounded = (file: string) =>
        !narrowers && counted.some((narrower) => narrower.match(file));
      addCosts(costs, computed, loaded.config, names, msOf, isBounded);
    }
    await cache.save();
  } finally {
    progress.clear();
  }
  const rows = rowsOf(costs, timed);
  const replayed = window.commits.length - skipped.length;
  if (asJson) {
    const { after } = window;
    const totalRuns = rows.reduce((sum, row) => sum + row.testRuns, 0);
    const totalMs = rows.reduce((sum, row) => sum + (row.costMs ?? 0), 0);
    console.log(
      json({
        ok: true,
        window: {
          since: flags.get("--since") ?? "30 days ago",
          ...(after.kind === "date"
            ? { after: new Date(after.seconds * 1000).toISOString() }
            : { revision: after.commit }),
          commits: window.commits.length,
        },
        replayed,
        skipped,
        suites: names,
        by: timed ? "durations" : "count",
        narrowers: narrowers ? "ran" : "skipped",
        total: {
          testRuns: rounded(totalRuns, 3),
          ...(timed && { costMs: totalMs }),
        },
        files: rows,
      }),
    );
    return 0;
  }
  const terminal = out.io.stdout && !out.agent;
  console.log(
    formatReport(
      {
        window,
        replayed,
        skipped,
        rows,
        timed,
        by,
        narrowers,
        limit,
        elapsedMs: nowMs() - out.startMs,
      },
      out.paint,
      terminal,
    ),
  );
  return 0;
}
