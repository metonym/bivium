import { spawn } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
} from "node:path";

import { version } from "../package.json" with { type: "json" };
import { check, failed, formatReport, summarize } from "./check.ts";
import { type Computed, computePlan, prepare } from "./compute.ts";
import type { ResolvedConfig } from "./config.ts";
import { agentVariable, githubOutputPath, nowMs } from "./env.ts";
import { BiviumError, type BiviumErrorCode, didYouMean } from "./errors.ts";
import { formatGraph, graphReport } from "./fanin.ts";
import { usage } from "./help.ts";
import { duration } from "./human.ts";
import {
  EXIT_INTERRUPTED,
  exitCodeOf,
  handleInterrupt,
  type SignalTarget,
} from "./live.ts";
import { formatSelection } from "./plan.ts";
import {
  aligned,
  closingLine,
  createPaint,
  createProgress,
  failLine,
  fitTerminal,
  headerRow,
  isDumb,
  MEASURE,
  type Paint,
  PLAIN,
  plural,
  RULE,
  SEPARATOR,
  SILENT,
  textWidth,
  truncatePath,
  truncateWords,
  wantsColor,
} from "./terminal.ts";
import type { FullRunCause, Selection } from "./types.ts";
import { explain, formatExplanation, isFormat } from "./why.ts";

const WHITESPACE = /\s+/;
const VALUED = new Set([
  "--config",
  "--cwd",
  "--suite",
  "--base",
  "--format",
  "--max-unknown",
  "--top",
]);
const COMMON = ["--config", "--cwd", "--no-cache", "--color", "--no-color"];
const FLAGS: Record<string, readonly string[]> = {
  plan: [...COMMON, "--json", "--github", "--list"],
  run: [...COMMON, "--suite"],
  why: [...COMMON, "--base", "--json", "--format", "--all"],
  check: [...COMMON, "--base", "--max-unknown", "--json", "--all"],
  graph: [...COMMON, "--suite", "--top", "--json"],
};
const POSITIONAL: Record<string, number> = {
  plan: 1,
  run: 1,
  why: 2,
  check: 0,
  graph: 0,
};

interface Args {
  flags: Map<string, string>;
  positional: string[];
}

/** Where output goes, and what the environment says about it. */
export interface Io {
  // Whether stdout and stderr are terminals.
  stdout: boolean;
  stderr: boolean;
  env: Readonly<Record<string, string | undefined>>;
  writeError: (text: string) => void;
  // The process, so a run stops on Ctrl-C and SIGTERM; without it, a
  // signal does what it does by default.
  signals?: SignalTarget;
}

// A caller in the same process, such as a test, gets what a pipe gets,
// so its output doesn't depend on where the process's own stdout goes:
// no color, no progress line, the plan as a list.
const PIPED: Io = {
  stdout: false,
  stderr: false,
  env: {},
  writeError: () => {},
};

// How this run prints, settled once so every command agrees: the paint
// for each stream, whether a coding agent reads it, and when it started,
// for the closing line's cost.
interface Out {
  io: Io;
  paint: Paint;
  errorPaint: Paint;
  agent: boolean;
  startMs: number;
}

// The person's ask, the later flag winning, since a wrapper may add one
// and the caller another: --color, --no-color.
function colorAsked(argv: readonly string[]): boolean | undefined {
  let forced: boolean | undefined;
  for (const arg of argv) {
    if (arg === "--color" || arg === "--color=true") forced = true;
    if (arg === "--no-color" || arg === "--no-color=true") forced = false;
  }
  return forced;
}

function outFor(io: Io, argv: readonly string[], startMs: number): Out {
  const agent = agentVariable(io.env) !== undefined;
  const forced = colorAsked(argv);
  return {
    io,
    paint: wantsColor(forced, io.stdout, io.env, agent) ? createPaint() : PLAIN,
    errorPaint: wantsColor(forced, io.stderr, io.env, agent)
      ? createPaint()
      : PLAIN,
    agent,
    startMs,
  };
}

// invariant: a change that drops or retypes a field of a JSON output must
// bump this.
const SCHEMA_VERSION = 1;

function usageError(code: BiviumErrorCode, message: string): BiviumError {
  return new BiviumError(code, message);
}

// An unknown flag is an error: a misspelled --github would skip the
// outputs CI reads, and a step that reads none runs nothing.
function unknownOption(command: string, flag: string): BiviumError {
  const known = FLAGS[command] ?? [];
  const others = Object.keys(FLAGS).filter(
    (other) => other !== command && FLAGS[other]?.includes(flag),
  );
  const hint =
    others.length > 0
      ? ` (${others.join(" and ")} ${others.length === 1 ? "takes" : "take"} it)`
      : didYouMean(flag, known);
  return usageError(
    "BV_UNKNOWN_OPTION",
    `bivium ${command}: unknown option ${flag}${hint}`,
  );
}

function parseArgs(command: string, argv: string[]): Args {
  const known = FLAGS[command] ?? [];
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    // A lone "-" is a value (stdin, by convention), never an option.
    if (!arg.startsWith("-") || arg === "-") {
      positional.push(arg);
      continue;
    }
    // A single-dash option other than -h and -v (handled before this) is
    // unknown, never a base ref.
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (!known.includes(flag)) throw unknownOption(command, flag);
    if (!VALUED.has(flag)) {
      // A switch also takes =true or =false, since some callers always send
      // a value.
      const on = equals === -1 ? "true" : arg.slice(equals + 1);
      if (on !== "true" && on !== "false") {
        throw usageError(
          "BV_BAD_OPTION_VALUE",
          `bivium ${command}: ${flag} is a switch: give it alone, or as ${flag}=true or ${flag}=false`,
        );
      }
      if (on === "true") flags.set(flag, "");
      continue;
    }
    const value = equals === -1 ? argv[++i] : arg.slice(equals + 1);
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw usageError("BV_BAD_OPTION_VALUE", `bivium: ${flag} needs a value`);
    }
    flags.set(flag, value);
  }
  if (positional.length > (POSITIONAL[command] ?? 0)) {
    throw usageError(
      "BV_UNEXPECTED_ARGUMENT",
      `bivium ${command}: unexpected ${positional.at(-1)}`,
    );
  }
  return { flags, positional };
}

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

function logPlan({ plan, narrowed }: Computed) {
  for (const reason of plan.reasons) console.log(`Full run: ${reason}`);
  for (const line of plan.packages) console.log(line);
  for (const line of plan.settings) console.log(line);
  for (const { narrower, result } of narrowed) {
    if ("note" in result && result.note) {
      console.log(`${narrower.name}: ${result.note}`);
    }
  }
  for (const [name, selection] of Object.entries(plan.suites)) {
    const total = plan.totals[name] ?? 0;
    logSelection(`${name} tests`, selection, total, plan.full.includes(name));
  }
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
    ...narrowed.flatMap(({ narrower, result }) =>
      "note" in result && result.note
        ? [`${narrower.name}: ${result.note}`]
        : [],
    ),
  ];
  lines.push(...notes.map((note) => paint.dim(truncateWords(note, MEASURE))));
  const table = countTable(paint, computed);
  if (table.length > 0) lines.push("", ...table);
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

function writeOutputs(
  output: string,
  config: ResolvedConfig,
  { plan }: Computed,
) {
  const lines = config.suites.map((suite) => {
    const selection = plan.suites[suite.name];
    if (selection === undefined) {
      throw new BiviumError(
        "BV_INTERNAL",
        `bivium: plan: no selection for suite "${suite.name}".`,
      );
    }
    return `${suite.output}=${formatSelection(selection)}\n`;
  });
  appendFileSync(output, lines.join(""));
}

function json(value: object): string {
  return JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...value }, null, 2);
}

function findSuite(config: ResolvedConfig, name: string | undefined) {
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

async function inspect(
  command: "why" | "check",
  { flags, positional }: Args,
  out: Out,
): Promise<0 | 1> {
  const format = flags.get("--format") ?? "tree";
  if (format !== "json" && !isFormat(format)) {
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

async function graphCommand({ flags }: Args): Promise<number> {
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
  const report = graphReport(graph, suites);
  console.log(flags.has("--json") ? json(report) : formatGraph(report, top));
  return 0;
}

async function runCommand(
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
    if (flags.has("--json")) {
      const { suites, reasons, causes, totals, packages } = computed.plan;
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
          reasons,
          causes,
          totals,
          packages,
          narrowed,
        }),
      );
    } else if (out.io.stdout && !out.agent && !flags.has("--list")) {
      await showPlan(out, base, config, computed);
    } else {
      await logContext(base, config, computed);
      logPlan(computed);
    }
    if (output !== undefined) writeOutputs(output, config, computed);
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
  // A full run names the suite's root, since a bare `bun test` or
  // `vitest run` runs every suite's tests, not this one's.
  const [program, ...args] =
    selection.mode === "some"
      ? commandFor(suite.run ?? "", selection.files)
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
    const files = selection.mode === "some" ? selection.files.length : 0;
    const bare = commandFor(suite.run ?? "", []);
    console.log(
      `${out.paint.dim(shownCommand([program, ...args], bare, files))}\n`,
    );
  }
  return await runSuite(program, args, root, suite.name, out, human);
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
): Promise<number> {
  const started = nowMs();
  const child = spawn(program, args, { cwd: root, stdio: "inherit" });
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
  const lines = [verdict, paint.dim(context)];
  if (others.length > 0) {
    lines.push(
      paint.dim(
        `running ${name}${SEPARATOR}${plural(others.length, "more suite")}: ${others.join(", ")}`,
      ),
    );
  }
  console.log(lines.join("\n"));
}

// The command: the first argument that's neither an option nor an
// option's value, so options can come before it.
function commandAt(argv: string[]) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("-")) return i;
    if (VALUED.has(arg)) i++;
  }
  return -1;
}

const COMMANDS = Object.keys(FLAGS);
const EVERY_FLAG = [
  ...new Set([...Object.values(FLAGS).flat(), "--help", "--version"]),
];

// A flag no command takes, given with no command, as `bivium --confgi`,
// is named as a typo, since asking which command would hide it.
function unknownFlag(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined || !arg.startsWith("-") || arg === "-") continue;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (!EVERY_FLAG.includes(flag)) return flag;
    if (VALUED.has(arg)) i++;
  }
  return undefined;
}

// Whether the caller asked for JSON, so an error is printed as JSON too.
function wantsJson(argv: string[]) {
  return argv.some(
    (arg, i) =>
      arg === "--json" ||
      arg === "--json=true" ||
      arg === "--format=json" ||
      (arg === "--format" && argv[i + 1] === "json"),
  );
}

function fail(argv: string[], error: BiviumError): 2 {
  console.error(error.message);
  if (wantsJson(argv)) {
    const { kind, code, message } = error;
    console.log(json({ error: { kind, code, message } }));
  }
  return 2;
}

export async function main(argv: string[], io: Io = PIPED): Promise<number> {
  const out = outFor(io, argv, nowMs());
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      fitTerminal(usage(out.paint), out.io.stdout, process.stdout.columns),
    );
    return 0;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(version);
    return 0;
  }
  const at = commandAt(argv);
  const command = at === -1 ? undefined : argv[at];
  if (command === "help") {
    console.log(
      fitTerminal(usage(out.paint), out.io.stdout, process.stdout.columns),
    );
    return 0;
  }
  const typo = command === undefined ? unknownFlag(argv) : undefined;
  if (typo !== undefined) {
    return fail(
      argv,
      usageError(
        "BV_UNKNOWN_OPTION",
        `bivium: unknown option ${typo}${didYouMean(typo, EVERY_FLAG)}`,
      ),
    );
  }
  if (command === undefined) {
    return fail(
      argv,
      usageError(
        "BV_MISSING_ARGUMENT",
        `bivium: which command? ${COMMANDS.join(", ")} (bivium --help for usage)`,
      ),
    );
  }
  if (!(command in FLAGS)) {
    return fail(
      argv,
      usageError(
        "BV_UNKNOWN_COMMAND",
        `bivium: unknown command "${command}"${didYouMean(command, COMMANDS)}; the commands are ${COMMANDS.join(", ")} (bivium --help for usage)`,
      ),
    );
  }
  const rest = [...argv.slice(0, at), ...argv.slice(at + 1)];
  try {
    const args = parseArgs(command, rest);
    if (command === "why" || command === "check")
      return await inspect(command, args, out);
    if (command === "graph") return await graphCommand(args);
    return await runCommand(command, args, out);
  } catch (error) {
    if (error instanceof BiviumError) return fail(argv, error);
    // Anything else is a bug or an environment problem bivium didn't name.
    const message = error instanceof Error ? error.message : String(error);
    return fail(
      argv,
      new BiviumError("BV_INTERNAL", message, { cause: error }),
    );
  }
}
