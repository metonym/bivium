// `bivium record`: a run's reports, merged into a suite's timings file,
// the one `plan` splits shards by and `run` orders files by.
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, posix, resolve } from "node:path";

import { type Args, json, type Out, usageError } from "./args.ts";
import { findSuite } from "./commands.ts";
import { prepare } from "./compute.ts";
import { BiviumError, type BiviumErrorCode } from "./errors.ts";
import { listFiles } from "./git.ts";
import { duration } from "./human.ts";
import { parseReport, type ReportDurations, type ToTest } from "./reports.ts";
import { loadTimings } from "./shards.ts";
import { byCodeUnit } from "./sorted.ts";
import {
  closingLine,
  MEASURE,
  plural,
  SEPARATOR,
  textWidth,
  truncatePath,
} from "./terminal.ts";

// Half, so a run 30% off its usual time moves the entry only 15%, while a
// file that really got slower is 75% of the way there after two runs.
const MEASURED_WEIGHT = 0.5;

const WINDOWS_DRIVE = /^[A-Za-z]:\//;
const PARENTS = /^(?:\.\.\/)+/;

const toPosix = (path: string) => path.split("\\").join("/");

// A report spells a path relative to where its runner ran, which the job
// that merges reports can't know. So a path is a test as written (a runner
// started at the repository root), or, absolute and under the root,
// relative to it. Otherwise it's the test it's the tail of: the longest
// tail of an absolute path from another checkout (another machine's
// workspace), or the one test that ends with a relative path (a runner
// started in a package's folder). A tail two tests end with places
// neither. The report's own folder says nothing: CI downloads it anywhere.
function createTestResolver(
  roots: readonly string[],
  tests: readonly string[],
): ToTest {
  const known = new Set(tests);
  const rootPrefixes = [...new Set(roots.map(toPosix))].map(
    (root) => `${root.replace(/\/+$/, "")}/`,
  );
  let byTail: Map<string, string | null> | undefined;
  const tailIndex = () => {
    if (byTail !== undefined) return byTail;
    const index = new Map<string, string | null>();
    for (const test of tests) {
      let at = 0;
      for (;;) {
        const tail = test.slice(at);
        index.set(tail, index.has(tail) ? null : test);
        const slash = test.indexOf("/", at);
        if (slash === -1) break;
        at = slash + 1;
      }
    }
    byTail = index;
    return index;
  };
  return (spelled) => {
    const path = toPosix(spelled);
    if (path.startsWith("/") || WINDOWS_DRIVE.test(path)) {
      const root = rootPrefixes.find((prefix) => path.startsWith(prefix));
      if (root !== undefined) {
        const inside = posix.normalize(path.slice(root.length));
        return known.has(inside) ? inside : undefined;
      }
      for (
        let at = path.indexOf("/");
        at !== -1;
        at = path.indexOf("/", at + 1)
      ) {
        const tail = path.slice(at + 1);
        if (known.has(tail)) return tail;
      }
      return undefined;
    }
    const normal = posix.normalize(path);
    if (known.has(normal)) return normal;
    return tailIndex().get(normal.replace(PARENTS, "")) ?? undefined;
  };
}

interface Merged {
  timings: Map<string, number>;
  recorded: number;
  added: number;
  kept: number;
  dropped: number;
}

// Each measured test moves from its recorded value toward what was
// measured; a test the reports don't have keeps its value, and an entry
// for a file that's no test of the suite goes. Whole milliseconds, as
// `bun test --update-timings` writes, and at least 1: a file at 0 adds
// nothing to a shard's time, so a split would stack every such file on
// one shard.
function mergeTimings(
  old: ReadonlyMap<string, number>,
  measured: ReadonlyMap<string, number>,
  tests: readonly string[],
): Merged {
  const merged: Merged = {
    timings: new Map(),
    recorded: 0,
    added: 0,
    kept: 0,
    dropped: 0,
  };
  const inSuite = new Set(tests);
  for (const path of old.keys()) if (!inSuite.has(path)) merged.dropped++;
  for (const test of tests) {
    const before = old.get(test);
    const ms = measured.get(test);
    if (ms === undefined) {
      if (before === undefined) continue;
      merged.timings.set(test, before);
      merged.kept++;
      continue;
    }
    const next =
      before === undefined ? ms : before + MEASURED_WEIGHT * (ms - before);
    merged.timings.set(test, Math.max(1, Math.round(next)));
    merged.recorded++;
    if (before === undefined) merged.added++;
  }
  return merged;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// Echoed from a report, so quoted and cut short: it's data, never words
// an agent could take as an instruction.
function quoted(text: string): string {
  return JSON.stringify(text.length > 60 ? `${text.slice(0, 59)}…` : text);
}

interface Problem {
  code: BiviumErrorCode;
  message: string;
}

const READS =
  "record reads JUnit XML (bun test --reporter=junit, Vitest's junit reporter, jest-junit) and Playwright's JSON reporter";

function readReport(
  file: string,
  suite: string,
  toTest: ToTest,
): ReportDurations | Problem {
  let text: string;
  try {
    text = readFileSync(resolve(file), "utf-8");
  } catch (error) {
    const why = hasCode(error, "ENOENT")
      ? "no such file"
      : hasCode(error, "EISDIR")
        ? "a directory, not a report"
        : messageOf(error);
    return {
      code: "BV_REPORT_UNREADABLE",
      message: `bivium record: ${file}: ${why}`,
    };
  }
  let report: ReportDurations;
  try {
    report = parseReport(text, toTest);
  } catch (error) {
    return {
      code: "BV_REPORT_UNRECOGNIZED",
      message: `bivium record: ${file}: ${messageOf(error)}; ${READS}`,
    };
  }
  const [first] = report.unmatched;
  if (report.durationsMs.size === 0 && first !== undefined) {
    return {
      code: "BV_REPORT_NO_TESTS",
      message: `bivium record: ${file} names no test of suite "${suite}" (it names ${quoted(first)}${report.unmatched.length > 1 ? `, ${report.unmatched.length - 1} more` : ""}): a path is repository-relative, absolute, or the end of a test's path; for jest-junit, set addFileAttribute: "true"`,
    };
  }
  return report;
}

// Each file from the shard that ran it. A file runs in only one shard, so
// two reports with it ran it twice, and the slower run is the
// safer estimate.
function longest(reports: readonly ReportDurations[]): Map<string, number> {
  const measured = new Map<string, number>();
  for (const { durationsMs } of reports) {
    for (const [test, ms] of durationsMs) {
      measured.set(test, Math.max(ms, measured.get(test) ?? 0));
    }
  }
  return measured;
}

// spec: the file `bun test --timings` reads, entries in path order, so
// the same run always writes the same bytes.
function timingsText(timings: ReadonlyMap<string, number>): string {
  const files = Object.fromEntries(
    [...timings].sort(([a], [b]) => byCodeUnit(a, b)),
  );
  return `${JSON.stringify({ version: 1, files }, null, 2)}\n`;
}

// Written beside the file and renamed over it, so a reader never sees half
// of one, and a failed write leaves the old one whole.
async function writeAtomically(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, text);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

const SHOWN_UNMATCHED = 3;
// The fewest columns a cut path keeps, so its file name still shows.
const MIN_PATH = 16;

// The root as the file system names it, since a report's absolute paths
// come from a runner that resolved links: macOS's /tmp and /var are.
function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export async function recordCommand(
  { flags, positional }: Args,
  out: Out,
): Promise<0> {
  const [name, ...files] = positional;
  if (name === undefined) {
    throw usageError(
      "BV_MISSING_ARGUMENT",
      "bivium record: which suite? bivium record <suite> <report…>",
    );
  }
  if (files.length === 0) {
    throw usageError(
      "BV_MISSING_ARGUMENT",
      `bivium record: which reports? bivium record ${name} <report…>`,
    );
  }
  const { root, config } = await prepare({
    cwd: flags.get("--cwd"),
    // Recording doesn't depend on a base.
    base: "HEAD",
    configFile: flags.get("--config"),
  });
  const suite = findSuite(config, name);
  if (suite === undefined) {
    throw new BiviumError("BV_INTERNAL", "bivium record: no suite named");
  }
  const tests = (await listFiles(root, config.roots)).filter(suite.isTest);
  const toTest = createTestResolver([root, realOrSelf(root)], tests);
  // Every report is read before any error, so one run names every bad one.
  const reports: ReportDurations[] = [];
  const problems: Problem[] = [];
  for (const file of files) {
    const read = readReport(file, suite.name, toTest);
    if ("code" in read) problems.push(read);
    else reports.push(read);
  }
  const [problem] = problems;
  if (problem !== undefined) {
    throw new BiviumError(
      problem.code,
      problems.map(({ message }) => message).join("\n"),
    );
  }
  const before = await loadTimings(root, suite);
  if (before.problem !== undefined) {
    out.io.writeError(
      `bivium record: ${suite.timings}: ${before.problem}; writing it anew\n`,
    );
  }
  const merged = mergeTimings(before.recorded, longest(reports), tests);
  await writeAtomically(
    resolve(root, suite.timings),
    timingsText(merged.timings),
  );
  const unmatched = [...new Set(reports.flatMap((r) => r.unmatched))].sort(
    byCodeUnit,
  );
  if (unmatched.length > 0) {
    const shown = unmatched.slice(0, SHOWN_UNMATCHED).map(quoted).join(", ");
    const more = unmatched.length - SHOWN_UNMATCHED;
    out.io.writeError(
      `bivium record: left out ${plural(unmatched.length, "path")} no test of suite "${suite.name}" has: ${shown}${more > 0 ? `, ${more} more` : ""}\n`,
    );
  }
  const totalMs = [...merged.timings.values()].reduce((a, b) => a + b, 0);
  const summary = {
    tests: tests.length,
    recorded: merged.recorded,
    new: merged.added,
    kept: merged.kept,
    dropped: merged.dropped,
    totalMs,
  };
  if (flags.has("--json")) {
    console.log(
      json({
        ok: true,
        suite: suite.name,
        timings: suite.timings,
        reports: reports.map((report, i) => ({
          file: files[i] ?? "",
          format: report.format,
          tests: report.durationsMs.size,
        })),
        summary,
        unmatched,
      }),
    );
    return 0;
  }
  const what = `Recorded ${merged.recorded} of ${plural(tests.length, `${suite.name} test`)}`;
  const counts = `${merged.added} new, ${merged.dropped} dropped${SEPARATOR}${duration(totalMs)} in `;
  if (!out.io.stdout || out.agent) {
    console.log(`${what}${SEPARATOR}${counts}${suite.timings}`);
    return 0;
  }
  // On a terminal the line fits the measure, so the path is cut from
  // the left.
  const room = MEASURE - textWidth(`✓ ${what}${SEPARATOR}${counts}`);
  const path = truncatePath(suite.timings, Math.max(room, MIN_PATH));
  console.log(closingLine(out.paint, what, `${counts}${path}`));
  return 0;
}
