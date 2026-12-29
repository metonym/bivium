// The commands: plan, run, why, check and graph (record is record.ts).
// main.ts imports this module once a command has parsed, so --help,
// --version and a usage error load none of it; each command imports what
// only it needs when it runs.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
} from "node:path";

import { type Args, json, type Out, usageError } from "./args.ts";
import { type Computed, computePlan, prepare, resultsOf } from "./compute.ts";
import type { ResolvedConfig, ResolvedSuite } from "./config.ts";
import { environment, githubOutputPath, inCI, nowMs } from "./env.ts";
import { BiviumError, didYouMean } from "./errors.ts";
import { duration } from "./human.ts";
import type { LocalRun } from "./local.ts";
import { formatSelection } from "./plan.ts";
import {
  durationsOf,
  loadTimings,
  longestFirst,
  type Sharding,
  shardPlan,
  timingsWarning,
} from "./shards.ts";
import {
  aligned,
  closingLine,
  createProgress,
  failLine,
  headerRow,
  isDumb,
  MEASURE,
  MISSING,
  type Paint,
  plural,
  RULE,
  SEPARATOR,
  SILENT,
  textWidth,
  truncatePath,
  truncateWords,
} from "./terminal.ts";
import type { FullRunCause, Selection, Shard, SuiteResults } from "./types.ts";

const WHITESPACE = /\s+/;
const CASES_VARIABLE = "BIVIUM_CASES";

type Env = Readonly<Record<string, string | undefined>>;

// The files go where `{files}` is, else at the end. The command splits on
// whitespace only: quotes don't group words.
export function commandFor(run: string, files: string[]): string[] {
  const words = run.split(WHITESPACE).filter(Boolean);
  const at = words.indexOf("{files}");
  if (at === -1) return [...words, ...files];
  return [...words.slice(0, at), ...files, ...words.slice(at + 1)];
}

// A full run must read differently from every test being reached: both
// select all.
function logSelection(
  label: string,
  selection: Selection,
  total: number,
  forced: boolean,
) {
  const files = total === 1 ? "file" : "files";
  let count: string;
  if (selection.mode === "some") {
    count = `${selection.files.length} of ${total} ${files}`;
  } else if (selection.mode === "none") count = "none";
  else if (forced) count = "all (full run)";
  else count = `all ${total} ${files} (each reaches a change)`;
  console.log(`${label}: ${count}`);
  if (selection.mode === "some") {
    for (const file of selection.files) console.log(`  ${file}`);
  }
}

async function logContext(
  base: string,
  config: ResolvedConfig,
  computed: Computed,
) {
  const mergeBase = (await computed.mergeBase()).slice(0, 7);
  const count = computed.changed.length;
  const changed = `${count} changed ${count === 1 ? "file" : "files"}`;
  const file = config.file ? `, config ${config.file}` : "";
  console.log(`Against ${base} (merge base ${mergeBase}): ${changed}${file}`);
}

// A line per test that runs only some of its `@depends-on-each` cases, for
// every suite or for one.
function caseNotes({ plan }: Computed, only?: string): string[] {
  return Object.entries(plan.cases).flatMap(([name, tests]) =>
    only === undefined || name === only
      ? Object.entries(tests).map(
          ([test, cases]) =>
            `${test} runs ${cases.length} of ${plural(plan.caseTotals.get(test) ?? cases.length, "case")}: ${cases.join(" ")}`,
        )
      : [],
  );
}

// A line per suite whose store was read, while it's only watched.
function resultNotes(results: Readonly<Record<string, SuiteResults>>) {
  return Object.entries(results).flatMap(([name, { selected, passed }]) =>
    selected === 0
      ? []
      : [
          `${name} results: ${passed.length} of ${plural(selected, "selected test")} already passed on the same inputs; all run (shadow)`,
        ],
  );
}

// One wording for the terminal and the text format, so the two say the
// same: with none timed, the split is by count whatever the config asks.
function shardSummaries(
  config: ResolvedConfig,
  sharding: Sharding,
): {
  name: string;
  summary: string;
  where: string;
  shards: Shard[];
  cold: boolean;
}[] {
  return config.suites.flatMap(({ name, shards: spec }) => {
    const shards = sharding.shards[name];
    const timings = sharding.timings[name];
    if (shards === undefined || timings === undefined) return [];
    const files = shards.reduce((sum, shard) => sum + shard.files.length, 0);
    const unique = new Set(shards.flatMap((shard) => shard.files)).size;
    const count = plural(shards.length, "shard");
    const cold = sharding.cold.has(name);
    if (files === 0) return [{ name, summary: count, where: "", shards, cold }];
    // With none timed, every file counts the same, so the split is by count
    // and a target can't be estimated.
    if (timings.timed === 0) {
      const summary = `${count} by file count${SEPARATOR}none timed in ${timings.file}`;
      return [{ name, summary, where: "", shards, cold }];
    }
    const target =
      typeof spec === "object"
        ? `${SEPARATOR}target ${duration(spec.targetMs)}, max ${spec.max}`
        : "";
    const timed = `${timings.timed} of ${plural(unique, "file")} timed`;
    return [
      {
        name,
        summary: `${count}${target}${SEPARATOR}${timed}`,
        where: ` in ${timings.file}`,
        shards,
        cold,
      },
    ];
  });
}

function logPlan(
  computed: Computed,
  sharded?: {
    config: ResolvedConfig;
    sharding: Sharding;
    results: Readonly<Record<string, SuiteResults>>;
  },
) {
  const { plan, narrowed } = computed;
  for (const reason of plan.reasons) console.log(`Full run: ${reason}`);
  for (const line of plan.packages) console.log(line);
  for (const line of plan.settings) console.log(line);
  for (const line of caseNotes(computed)) console.log(line);
  for (const line of plan.edits) console.log(line);
  for (const { narrower, result } of narrowed) {
    if ("note" in result && result.note) {
      console.log(`${narrower.name}: ${result.note}`);
    }
  }
  for (const [name, selection] of Object.entries(plan.suites)) {
    const total = plan.totals[name] ?? 0;
    logSelection(`${name} tests`, selection, total, plan.full.includes(name));
  }
  if (sharded === undefined) return;
  const { config, sharding, results } = sharded;
  for (const line of resultNotes(results)) console.log(line);
  for (const { name, summary, where, shards, cold } of shardSummaries(
    config,
    sharding,
  )) {
    console.log(`${name} shards: ${summary}${where}`);
    for (const { shard, files, estimatedMs } of shards) {
      const estimate = cold ? "" : `, ${duration(estimatedMs)}`;
      console.log(
        `  shard ${shard}: ${plural(files.length, "file")}${estimate}`,
      );
    }
  }
}

// More rows would push the verdict off a screen, so the rest are counted,
// and `--json` has each.
const SHOWN_SHARDS = 8;

function shardTables(
  paint: Paint,
  config: ResolvedConfig,
  sharding: Sharding,
  several: boolean,
) {
  return shardSummaries(config, sharding).flatMap(
    ({ name, summary, shards, cold }) => {
      const note = paint.dim(
        truncateWords(`${several ? `${name}: ` : ""}${summary}`, MEASURE),
      );
      if (shards.length === 0) return [];
      const rows = shards
        .slice(0, SHOWN_SHARDS)
        .map(({ shard, files, estimatedMs }) => [
          String(shard),
          String(files.length),
          cold ? MISSING : duration(estimatedMs),
        ]);
      const hidden = shards.length - rows.length;
      return [
        "",
        note,
        ...aligned(
          [headerRow(paint, ["shard", "files", "estimate"]), ...rows],
          [0, 1, 2],
          paint.dim,
        ),
        ...(hidden > 0
          ? [paint.dim(`  + ${plural(hidden, "more shard")}: --json for each`)]
          : []),
      ];
    },
  );
}

// On a terminal: a verdict per suite, then a count of the selected tests
// by directory. `--list`, a pipe and an agent get the files instead.
function verdictOf(
  name: string,
  selection: Selection,
  total: number,
  { plan, changed }: Computed,
  used: Set<FullRunCause>,
  paint: Paint,
): string {
  const suite = Object.keys(plan.suites).length > 1 ? ` (${name})` : "";
  if (selection.mode === "some") {
    return `${paint.bold(String(selection.files.length))} of ${plural(total, "test")} run for ${plural(changed.length, "changed file")}${suite}`;
  }
  if (selection.mode === "none") {
    const why =
      changed.length === 0 ? "nothing changed" : "no change reaches a test";
    return `no tests run${suite}: ${why}`;
  }
  const cause = plan.full.includes(name)
    ? plan.causes.find((candidate) => candidate.suites.includes(name))
    : undefined;
  if (cause !== undefined) used.add(cause);
  const why = plan.full.includes(name)
    ? (cause?.message ?? "a full run")
    : "each reaches a change";
  const every = total === 1 ? "the 1 test runs" : `all ${total} tests run`;
  return `${every}${suite}: ${why}`;
}

// The longest folder every file is in, so a repository of one `tests/`
// counts by what's under it.
function commonDir(files: readonly string[]): string {
  const [first = ""] = files;
  let prefix = first.slice(0, first.lastIndexOf("/") + 1);
  for (const file of files) {
    while (!file.startsWith(prefix)) {
      prefix = prefix.slice(0, prefix.lastIndexOf("/", prefix.length - 2) + 1);
    }
  }
  return prefix;
}

// A test in a folder under the common one counts under that folder; one
// right in it, under `<folder>/*`, so the row can't read as a subtotal.
function dirOf(file: string, prefix: string): string {
  const slash = file.indexOf("/", prefix.length);
  return slash === -1 ? `${prefix}*` : file.slice(0, slash + 1);
}

function countTable(paint: Paint, { plan }: Computed): string[] {
  const suites = Object.entries(plan.suites).flatMap(([name, selection]) =>
    selection.mode === "some" ? [{ name, files: selection.files }] : [],
  );
  const prefix = commonDir(suites.flatMap(({ files }) => files));
  const counts = new Map<string, number[]>();
  for (const [i, { files }] of suites.entries()) {
    for (const file of files) {
      const dir = dirOf(file, prefix);
      const row = counts.get(dir) ?? suites.map(() => 0);
      row[i] = (row[i] ?? 0) + 1;
      counts.set(dir, row);
    }
  }
  if (counts.size < 2) return [];
  const sum = (row: readonly number[]) => row.reduce((a, b) => a + b, 0);
  const rows = [...counts].sort(
    ([a, x], [b, y]) => sum(y) - sum(x) || (a < b ? -1 : 1),
  );
  // With several suites each column is named, since "tests" would be
  // ambiguous; with one, it's its tests.
  const several = Object.keys(plan.suites).length > 1;
  const heads = several ? suites.map(({ name }) => name) : ["tests"];
  const right = heads.map((_, i) => i + 1);
  return aligned(
    [
      headerRow(paint, ["directory", ...heads]),
      ...rows.map(([dir, row]) => [truncatePath(dir, 48), ...row.map(String)]),
      ["", ...heads.map(() => RULE)],
      [
        paint.dim(plural(rows.length, "directory", "directories")),
        ...suites.map(({ files }) => String(files.length)),
      ],
    ],
    right,
    paint.dim,
  );
}

async function showPlan(
  out: Out,
  base: string,
  config: ResolvedConfig,
  computed: Computed,
  sharding: Sharding,
  results: Readonly<Record<string, SuiteResults>>,
) {
  const { paint } = out;
  const { plan, narrowed } = computed;
  const used = new Set<FullRunCause>();
  const lines: string[] = [];
  let planned = 0;
  for (const [name, selection] of Object.entries(plan.suites)) {
    const total = plan.totals[name] ?? 0;
    lines.push(verdictOf(name, selection, total, computed, used, paint));
    if (selection.mode === "some") planned += selection.files.length;
    if (selection.mode === "all") planned += total;
  }
  const mergeBase = (await computed.mergeBase()).slice(0, 7);
  const notes = [
    [
      `since ${base} (merge base ${mergeBase})`,
      ...(config.file ? [`config ${config.file}`] : []),
    ].join(SEPARATOR),
    ...plan.causes
      .filter((cause) => !used.has(cause))
      .map((cause) => `full run: ${cause.message}`),
    ...plan.packages,
    ...plan.settings,
    ...caseNotes(computed),
    ...plan.edits,
    ...narrowed.flatMap(({ narrower, result }) =>
      "note" in result && result.note
        ? [`${narrower.name}: ${result.note}`]
        : [],
    ),
    ...resultNotes(results),
  ];
  lines.push(...notes.map((note) => paint.dim(truncateWords(note, MEASURE))));
  const table = countTable(paint, computed);
  if (table.length > 0) lines.push("", ...table);
  const several = Object.keys(plan.suites).length > 1;
  lines.push(...shardTables(paint, config, sharding, several));
  // `--list` names files only for a suite that runs some of its tests.
  const some = Object.values(plan.suites).some(({ mode }) => mode === "some");
  const cost = duration(nowMs() - out.startMs);
  lines.push(
    "",
    closingLine(
      paint,
      `Planned ${plural(planned, "test")}`,
      some ? `${cost}${SEPARATOR}--list for the files` : cost,
    ),
  );
  console.log(lines.join("\n"));
}

function githubOutput(): string {
  const output = githubOutputPath();
  if (!output) {
    throw usageError(
      "BV_NO_GITHUB_OUTPUT",
      "bivium plan: --github writes to $GITHUB_OUTPUT, which is not set (it is in a GitHub Actions step)",
    );
  }
  return output;
}

const LINE_BREAK = /[\r\n]/;
const LINE_ENDING = /\r?\n/;

// spec: GitHub reads `name=value` up to the line's end, and a value with a
// line break as `name<<delimiter`, its lines, then the delimiter alone.
// The delimiter is one no line of the value is, so a path can't end it.
export function outputEntry(name: string, value: string): string {
  if (!LINE_BREAK.test(value)) return `${name}=${value}\n`;
  const lines = new Set(value.split(LINE_ENDING));
  let delimiter = "BIVIUM_EOF";
  for (let i = 1; lines.has(delimiter); i++) delimiter = `BIVIUM_EOF_${i}`;
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

// The files joined by spaces, as `<suite>-tests` joins them, so a job
// passes `${{ matrix.files }}` where it passed the selection. Cases
// stay grouped by their test file, each list joined by spaces, so two
// sweeps on one shard never read as one merged list.
function matrixOf(
  shards: readonly {
    shard: number;
    files: string[];
    cases: Record<string, string[]>;
  }[],
) {
  return JSON.stringify(
    shards.map(({ shard, files, cases }) => ({
      shard,
      files: files.join(" "),
      cases: Object.fromEntries(
        Object.entries(cases).map(([test, list]) => [test, list.join(" ")]),
      ),
    })),
  );
}

function writeOutputs(
  output: string,
  config: ResolvedConfig,
  { plan }: Computed,
  sharding: Sharding,
) {
  const entries = config.suites.map((suite) => {
    const selection = plan.suites[suite.name];
    if (selection === undefined) {
      throw new BiviumError(
        "BV_INTERNAL",
        `bivium: plan: no selection for suite "${suite.name}".`,
      );
    }
    const cases = plan.caseLists.get(suite.name);
    const shards = sharding.shards[suite.name];
    return [
      outputEntry(suite.output, formatSelection(selection)),
      cases ? outputEntry(`${suite.name}-cases`, cases.join(" ")) : "",
      shards ? outputEntry(`${suite.name}-matrix`, matrixOf(shards)) : "",
      shards ? outputEntry(`${suite.name}-shards`, String(shards.length)) : "",
    ].join("");
  });
  appendFileSync(output, entries.join(""));
}

export function findSuite(
  config: ResolvedConfig,
  name: string | undefined,
): ResolvedSuite | undefined {
  if (name === undefined) return;
  const suite = config.suites.find((candidate) => candidate.name === name);
  if (suite) return suite;
  const names = config.suites.map((candidate) => candidate.name);
  throw usageError(
    "BV_UNKNOWN_SUITE",
    `bivium: no suite "${name}"${didYouMean(name, names)}; the config has ${names.join(", ")}`,
  );
}

// Resolves symlinks as far as the path exists, since the root is resolved
// (it comes from the working directory) and a path a shell built from $PWD
// may go through a link: /tmp and /var on macOS, a linked checkout.
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
}

// A path as the repository names it. One given relative to the current
// directory (./x, ../x, or from a subdirectory) or absolute is mapped onto
// the root, so a path a shell completed names the same file; a bare path
// that's in the graph as written stays repo-relative, as it always was.
// The path is tried as written first, then with symlinks resolved: a link
// above the repository (macOS's /tmp, a linked checkout) must resolve, but
// a link inside it (a test that's a symlink) must not, or it names its
// target instead.
function repoPath(root: string, arg: string, known: (path: string) => boolean) {
  const absolute = resolve(arg);
  const realRoot = real(root);
  const mappings = [
    relative(root, absolute),
    relative(realRoot, join(real(dirname(absolute)), basename(absolute))),
    relative(realRoot, real(absolute)),
  ]
    .map((path) => path.split("\\").join("/"))
    .filter((path) => !(path.startsWith("..") || isAbsolute(path)));
  const fromCwd = mappings.find(known) ?? mappings[0];
  if (isAbsolute(arg)) return fromCwd ?? arg;
  const asWritten = posix.normalize(arg.split("\\").join("/"));
  if (known(asWritten)) return asWritten;
  return fromCwd !== undefined && known(fromCwd) ? fromCwd : asWritten;
}

export async function inspect(
  command: "why" | "check",
  { flags, positional }: Args,
  out: Out,
): Promise<0 | 1> {
  const [{ check, failed, formatReport, summarize }, why] = await Promise.all([
    import("./check.ts"),
    import("./why.ts"),
  ]);
  const format = flags.get("--format") ?? "tree";
  if (format !== "json" && !why.isFormat(format)) {
    throw usageError(
      "BV_BAD_OPTION_VALUE",
      `bivium why: --format takes tree, chain, source or json${didYouMean(format, ["tree", "chain", "source", "json"])}`,
    );
  }
  const maxFlag = flags.get("--max-unknown");
  const max = maxFlag === undefined ? undefined : Number(maxFlag);
  if (max !== undefined && !Number.isInteger(max)) {
    throw usageError(
      "BV_BAD_OPTION_VALUE",
      "bivium check: --max-unknown takes a whole number",
    );
  }
  const [testArg] = positional;
  if (command === "why" && testArg === undefined) {
    throw usageError(
      "BV_MISSING_ARGUMENT",
      "bivium why: which test? bivium why <test> [file]",
    );
  }
  // A progress line, since check takes seconds on a large repository,
  // most of it otherwise silent.
  const progress =
    command === "check" &&
    out.io.stderr &&
    !isDumb(out.io.env) &&
    !out.agent &&
    !flags.has("--json")
      ? createProgress(out.io.writeError, out.errorPaint, nowMs)
      : SILENT;
  progress.step("building the graph", 0);
  try {
    const { root, base, config } = await prepare({
      cwd: flags.get("--cwd"),
      // What the graph can't read doesn't depend on the base.
      base: flags.get("--base") ?? (command === "check" ? "HEAD" : undefined),
      configFile: flags.get("--config"),
    });
    const computed = await computePlan(root, base, config, {
      ...(flags.has("--no-cache") && { cache: false }),
    });
    if (command === "check") {
      const report = await check(root, config, computed, (what, done) =>
        progress.step(what, done),
      );
      progress.clear();
      const ok = !failed(report, max);
      console.log(
        flags.has("--json")
          ? json({ ok, summary: summarize(report), ...report })
          : formatReport(report, max, {
              paint: out.paint,
              all: flags.has("--all"),
              elapsedMs: nowMs() - out.startMs,
            }),
      );
      return ok ? 0 : 1;
    }
    return await whyCommand(root, config, computed, flags, positional, out);
  } catch (error) {
    // An error prints on a line of its own, not after the bar.
    progress.clear();
    throw error;
  }
}

async function whyCommand(
  root: string,
  config: ResolvedConfig,
  computed: Computed,
  flags: Map<string, string>,
  [testArg, fileArg]: string[],
  out: Out,
): Promise<0> {
  const { explain, formatExplanation, isFormat } = await import("./why.ts");
  const format = flags.get("--format") ?? "tree";
  const inGraph = (path: string) => computed.graph.has(path);
  const isTest = (path: string) =>
    config.suites.some((suite) => suite.isTest(path));
  const test = repoPath(
    root,
    testArg ?? "",
    (path) => inGraph(path) && isTest(path),
  );
  const file =
    fileArg === undefined ? undefined : repoPath(root, fileArg, inGraph);
  if (!isTest(test) || !inGraph(test)) {
    const tests = [...computed.graph.keys()].filter(isTest);
    throw usageError(
      inGraph(test) ? "BV_UNKNOWN_TEST" : "BV_UNKNOWN_FILE",
      inGraph(test)
        ? `bivium why: ${test} is no suite's test: name a test first, as in bivium why <test> ${test}`
        : `bivium why: no test ${test}${didYouMean(test, tests)}`,
    );
  }
  if (file !== undefined && !inGraph(file)) {
    throw usageError(
      "BV_UNKNOWN_FILE",
      `bivium why: no file ${file}${didYouMean(file, computed.graph.keys())}`,
    );
  }
  const explanation = await explain(root, config, computed, test, file, {
    all: flags.has("--all"),
  });
  console.log(
    flags.has("--json") || format === "json"
      ? json(explanation)
      : formatExplanation(
          explanation,
          isFormat(format) ? format : "tree",
          out.paint,
        ),
  );
  return 0;
}

export async function graphCommand({ flags }: Args): Promise<number> {
  const top = Number(flags.get("--top") ?? "10");
  if (!Number.isInteger(top) || top < 0) {
    throw usageError(
      "BV_BAD_OPTION_VALUE",
      "bivium graph: --top takes a whole number",
    );
  }
  const { root, base, config } = await prepare({
    cwd: flags.get("--cwd"),
    // The graph doesn't depend on the base.
    base: "HEAD",
    configFile: flags.get("--config"),
  });
  const one = findSuite(config, flags.get("--suite"));
  const suites = one ? [one] : config.suites;
  const { graph } = await computePlan(root, base, config, {
    ...(flags.has("--no-cache") && { cache: false }),
  });
  const { formatGraph, graphReport } = await import("./fanin.ts");
  const report = graphReport(graph, suites);
  console.log(flags.has("--json") ? json(report) : formatGraph(report, top));
  return 0;
}

export async function runCommand(
  command: string,
  { flags, positional }: Args,
  out: Out,
): Promise<number> {
  // Checked before planning, so a failed step prints no plan.
  const output = flags.has("--github") ? githubOutput() : undefined;
  const { root, base, config } = await prepare({
    cwd: flags.get("--cwd"),
    base: positional[0],
    configFile: flags.get("--config"),
  });
  // invariant: loading checks the config has a suite, so the throw below
  // is only for the type checker.
  const suite = findSuite(config, flags.get("--suite")) ?? config.suites[0];
  if (suite === undefined) {
    throw new BiviumError("BV_CONFIG_INVALID", "bivium config: no suites");
  }
  if (command === "run" && !suite.run) {
    throw usageError(
      "BV_NO_RUN_COMMAND",
      `bivium run: suite "${suite.name}" has no run command: add suites.${suite.name}.run to the config`,
    );
  }
  const computed = await computePlan(root, base, config, {
    ...(flags.has("--no-cache") && { cache: false }),
    // Running one suite needs no narrower that narrows only others.
    ...(command === "run" && { suites: [suite.name] }),
    mergeBase: true,
  });

  if (command === "plan") {
    const sharding = await shardPlan(root, config, computed.plan);
    for (const suite of config.suites) {
      const problem = sharding.timings[suite.name]?.problem;
      if (problem !== undefined) {
        out.io.writeError(timingsWarning("plan", suite, problem));
      }
    }
    const results = await resultsOf(root, config, computed);
    for (const { file, problem } of Object.values(results)) {
      if (problem !== undefined) {
        out.io.writeError(
          `bivium plan: ${file}: ${problem}; read as empty. Delete it, or let bivium record write it anew\n`,
        );
      }
    }
    if (flags.has("--json")) {
      const { suites, cases, reasons, causes, totals, packages } =
        computed.plan;
      const narrowed = computed.narrowed.map((ran) => ({
        name: ran.narrower.name,
        result: ran.result,
      }));
      console.log(
        json({
          base,
          mergeBase: await computed.mergeBase(),
          config: config.file,
          changed: computed.changed,
          suites,
          cases,
          reasons,
          causes,
          totals,
          packages,
          narrowed,
          shards: sharding.shards,
          timings: sharding.timings,
          results,
        }),
      );
    } else if (out.io.stdout && !out.agent && !flags.has("--list")) {
      await showPlan(out, base, config, computed, sharding, results);
    } else {
      await logContext(base, config, computed);
      logPlan(computed, { config, sharding, results });
    }
    if (output !== undefined) writeOutputs(output, config, computed, sharding);
    return 0;
  }

  const human = out.io.stdout && !out.agent;
  // With no suite named, the first runs, and the line says which others
  // there are, so a person learns of them without being asked.
  const others = flags.has("--suite")
    ? []
    : config.suites.slice(1).map((s) => `--suite=${s.name}`);
  if (human) await showRun(out, base, config, computed, suite.name, others);
  else {
    await logContext(base, config, computed);
    logPlan(computed);
  }
  const selection = computed.plan.suites[suite.name];
  if (selection === undefined || selection.mode === "none") {
    if (human) {
      console.log(closingLine(out.paint, `Nothing to run for ${suite.name}`));
    } else {
      console.log(`No ${suite.name} tests affected against ${base}; skipping.`);
    }
    return 0;
  }
  const selected =
    selection.mode === "some"
      ? selection.files
      : (computed.plan.tests[suite.name] ?? []);
  const local =
    suite.results === "local" && !inCI(out.io.env)
      ? await import("./local.ts").then(({ localRun }) =>
          localRun(
            root,
            config,
            suite,
            computed,
            selected,
            !flags.has("--no-skip"),
          ),
        )
      : undefined;
  if (local?.problem !== undefined) {
    out.io.writeError(`bivium run: ${local.problem}\n`);
  }
  if (local !== undefined) {
    for (const line of skipNotes(suite.name, local, selected.length)) {
      console.log(human ? out.paint.dim(line) : line);
    }
    if (local.files.length === 0) {
      if (human) {
        console.log(closingLine(out.paint, `Nothing to run for ${suite.name}`));
      }
      return 0;
    }
  }
  // Longest first, so a runner that starts files in the order it's given
  // starts the slowest while the rest fill in around it.
  const listed = selection.mode === "some" || (local?.skipped ?? 0) > 0;
  let files: string[] = [];
  if (listed) {
    const { recorded, problem } = await loadTimings(root, suite);
    if (problem !== undefined) {
      out.io.writeError(timingsWarning("run", suite, problem));
    }
    const tests = computed.plan.tests[suite.name] ?? [];
    files = longestFirst(
      local?.files ?? selected,
      durationsOf(tests, recorded),
    );
  }
  // A full run names the suite's root, since a bare `bun test` or
  // `vitest run` runs every suite's tests, not this one's.
  const [program, ...args] = listed
    ? commandFor(suite.run ?? "", files)
    : suite.runAll !== undefined
      ? commandFor(suite.runAll, [])
      : commandFor(
          suite.run ?? "",
          suite.roots.filter((root) => root !== "."),
        );
  // A run of only whitespace names no program.
  if (program === undefined) {
    throw usageError(
      "BV_NO_RUN_COMMAND",
      `bivium run: suite "${suite.name}" has no run command: add suites.${suite.name}.run to the config`,
    );
  }
  if (human) {
    const bare = commandFor(suite.run ?? "", []);
    console.log(
      `${out.paint.dim(shownCommand([program, ...args], bare, files.length))}\n`,
    );
  }
  const run = async (env?: Env) => {
    const code = await runSuite(
      program,
      args,
      root,
      suite.name,
      out,
      human,
      env,
    );
    if (local !== undefined) await storeRun(local, code, out);
    return code;
  };
  const cases = local ? local.cases : computed.plan.caseLists.get(suite.name);
  if (cases === undefined) return await run();
  // An absolute path, since a worker may start in another directory.
  const dir = mkdtempSync(join(tmpdir(), "bivium-cases-"));
  try {
    const file = join(dir, "cases.txt");
    writeFileSync(file, `${cases.join("\n")}\n`);
    return await run({ ...environment(), [CASES_VARIABLE]: file });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function skipNotes(
  name: string,
  { skipped, skippedCases }: LocalRun,
  selected: number,
): string[] {
  const notes = [...skippedCases].map(
    ([test, cases]) =>
      `${test}: skipped ${cases.skipped} of ${plural(cases.selected, "case")} that passed on the same inputs`,
  );
  if (skipped > 0) {
    notes.push(
      `${name}: skipped ${skipped} of ${plural(selected, "file")} that passed on the same inputs; --no-skip runs them`,
    );
  }
  return notes;
}

// The run has ended with its own status, which a store that can't be
// written doesn't change. A stopped run stores nothing.
async function storeRun(local: LocalRun, code: number, out: Out) {
  if (code === 130 || code === 143) return;
  let problem: string | undefined;
  try {
    problem = await local.finish(code);
  } catch (error) {
    problem = `no pass is stored: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (problem !== undefined) out.io.writeError(`bivium run: ${problem}\n`);
}

type Ended = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: NodeJS.ErrnoException;
};

const SIGNAL_NAMES = { SIGINT: "Ctrl-C", SIGTERM: "SIGTERM" } as const;

// A runner started from a terminal gets Ctrl-C with bivium, as one job,
// so bivium passes it on only after this long, for a run stopped from
// outside, as by `kill -INT`: sooner, it would be a runner's second
// Ctrl-C, which quits most of them before they clean up.
const PASS_ON_MS = 1000;

// The runner owns the terminal while it runs: its own progress, colors
// and failures. bivium only waits, and then says how the run ended; on
// Ctrl-C or SIGTERM it waits for the runner to stop and says so, and a
// second Ctrl-C kills the runner and exits at once.
async function runSuite(
  program: string,
  args: string[],
  root: string,
  name: string,
  out: Out,
  human: boolean,
  env?: Env,
): Promise<number> {
  const { EXIT_INTERRUPTED, exitCodeOf, handleInterrupt } =
    await import("./live.ts");
  const started = nowMs();
  const child = spawn(program, args, {
    cwd: root,
    stdio: "inherit",
    ...(env && { env }),
  });
  const ended = new Promise<Ended>((resolve) => {
    // A program that doesn't exist fails to spawn, with no exit.
    child.once("error", (error) =>
      resolve({ code: null, signal: null, error }),
    );
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let stoppedBy: keyof typeof SIGNAL_NAMES | undefined;
  let closed: number | undefined;
  const close = (result: Ended): number => {
    if (closed !== undefined) return closed;
    // A runner that never started ran no test, so the run is broken,
    // not failed.
    if (result.error !== undefined) {
      console.error(
        result.error.code === "ENOENT"
          ? `bivium run: suite "${name}" runs ${program}, which isn't on PATH; run bivium through bunx, npx or a package script, which put node_modules/.bin on it`
          : `bivium run: suite "${name}" couldn't start ${program}: ${result.error.message}`,
      );
      closed = 2;
      return closed;
    }
    // Because Ctrl-C reaches the runner too, it may end, by the signal or
    // with 130, before bivium hears it, and that's an interrupted run, not
    // a failed one.
    const by =
      stoppedBy ??
      (result.signal === "SIGINT" || result.code === EXIT_INTERRUPTED
        ? "SIGINT"
        : undefined);
    closed =
      by === "SIGTERM"
        ? 143
        : by === "SIGINT"
          ? EXIT_INTERRUPTED
          : (result.code ?? 1);
    const took = duration(nowMs() - started);
    if (by !== undefined && !human) {
      out.io.writeError(
        `bivium run: ${name} stopped by ${SIGNAL_NAMES[by]} after ${took}\n`,
      );
    }
    if (!human) return closed;
    console.log(
      `\n${
        by !== undefined
          ? failLine(out.paint, `${name} stopped by ${SIGNAL_NAMES[by]}`, took)
          : closed === 0
            ? closingLine(out.paint, `${name} passed`, took)
            : failLine(
                out.paint,
                `${name} failed`,
                `${result.signal ?? `exit ${closed}`}${SEPARATOR}${took}`,
              )
      }`,
    );
    return closed;
  };
  const { signals } = out.io;
  if (signals === undefined) return close(await ended);
  // The exit is main's to make, so the output is flushed first; only a
  // second Ctrl-C exits at once.
  const interrupt = handleInterrupt({
    process: signals,
    exit: false,
    write: (text) => process.stdout.write(text),
    terminal: out.io.stdout,
    async onStop(signal) {
      stoppedBy = signal;
      if (signal === "SIGTERM") child.kill("SIGTERM");
      else {
        const pass = setTimeout(() => child.kill("SIGINT"), PASS_ON_MS);
        pass.unref();
      }
      close(await ended);
    },
    onQuit() {
      child.kill("SIGKILL");
      close({ code: null, signal: "SIGKILL" });
    },
  });
  try {
    const result = await ended;
    // Settled, since the Ctrl-C that stops the runner reaches bivium
    // too, and can come after the runner has ended; onStop then closes
    // the run.
    const signal = await interrupt.settle();
    if (signal === undefined) return close(result);
    await interrupt.stopped;
    return exitCodeOf(signal);
  } finally {
    interrupt.dispose();
  }
}

// The command as run, to copy; when it's too long for one line, the
// command without its files and how many, since a cut list of files would
// run something else, and where to find them, when that fits too.
function shownCommand(
  whole: readonly string[],
  bare: readonly string[],
  files: number,
): string {
  const line = `$ ${whole.join(" ")}`;
  if (textWidth(line) <= MEASURE) return line;
  const counted = `$ ${bare.join(" ")}${SEPARATOR}${plural(files, "file")}`;
  const pointed = `${counted}, as bivium plan --list names them`;
  return textWidth(pointed) <= MEASURE ? pointed : counted;
}

// On a terminal a run opens as plan does, so the two read alike, and
// names the suites it skipped, so no one has to be asked which to run.
async function showRun(
  out: Out,
  base: string,
  config: ResolvedConfig,
  computed: Computed,
  name: string,
  others: readonly string[],
) {
  const { paint } = out;
  const selection = computed.plan.suites[name];
  const total = computed.plan.totals[name] ?? 0;
  const used = new Set<FullRunCause>();
  const verdict =
    selection === undefined
      ? `no ${name} tests`
      : verdictOf(name, selection, total, computed, used, paint);
  const mergeBase = (await computed.mergeBase()).slice(0, 7);
  const context = [
    `since ${base} (merge base ${mergeBase})`,
    ...(config.file ? [`config ${config.file}`] : []),
  ].join(SEPARATOR);
  const lines = [
    verdict,
    paint.dim(context),
    ...caseNotes(computed, name).map((note) =>
      paint.dim(truncateWords(note, MEASURE)),
    ),
  ];
  if (others.length > 0) {
    lines.push(
      paint.dim(
        `running ${name}${SEPARATOR}${plural(others.length, "more suite")}: ${others.join(", ")}`,
      ),
    );
  }
  console.log(lines.join("\n"));
}
