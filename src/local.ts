// What `bivium run` skips and stores itself, for a suite with
// `results: "local"`: a test that passed here on the same inputs doesn't
// run again. CI runs every selected test, so a wrong skip can't merge.
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

import { type Computed, computePlan } from "./compute.ts";
import type { ResolvedConfig, ResolvedSuite } from "./config.ts";
import { nowMs } from "./env.ts";
import {
  createTestResolver,
  type Outcome,
  parseReport,
  realOrSelf,
} from "./reports.ts";
import {
  type InputKeys,
  inputKeys,
  loadStore,
  mergeStore,
  storeText,
  writeAtomically,
} from "./results.ts";
import { sorted } from "./sorted.ts";

export interface LocalRun {
  // The selected files to run, and the cases, when a sweep runs only some.
  files: string[];
  cases?: string[];
  // How many selected files are left out, and per sweep that runs, how
  // many of its selected cases are.
  skipped: number;
  skippedCases: Map<string, { skipped: number; selected: number }>;
  problem?: string;
  // Stores what the run proved. The text is why it could store nothing.
  finish: (code: number) => Promise<string | undefined>;
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function stampOf(path: string): Promise<string | undefined> {
  try {
    const { mtimeMs, size, ino } = await stat(path);
    return `${mtimeMs} ${size} ${ino}`;
  } catch {
    return undefined;
  }
}

function keysOf(
  { keys, cases }: InputKeys,
  test: string,
  ran: readonly string[] | undefined,
): Map<string, string> {
  const found = new Map<string, string>();
  const add = (name: string, key: string | undefined) => {
    if (key !== undefined) found.set(name, key);
  };
  if (ran === undefined) add(test, keys.get(test));
  else {
    for (const node of ran) {
      add(`${test}#${node}`, cases.get(test)?.get(node));
    }
  }
  return found;
}

export async function localRun(
  root: string,
  config: ResolvedConfig,
  suite: ResolvedSuite,
  computed: Computed,
  selected: readonly string[],
  skip: boolean,
): Promise<LocalRun> {
  const reportFile = suite.report ?? "";
  const report = resolve(root, reportFile);
  const [before, { store, problem }, stamp] = await Promise.all([
    inputKeys(config, suite, computed, selected, { localRoot: root }),
    loadStore(root, suite.localFile),
    stampOf(report),
  ]);
  const universes = computed.plan.caseUniverses[suite.name] ?? {};
  const some = computed.plan.cases[suite.name] ?? {};
  const files: string[] = [];
  const listed = new Set<string>();
  const skippedCases: LocalRun["skippedCases"] = new Map();
  let partial = false;
  for (const test of selected) {
    const universe = universes[test];
    if (universe === undefined) {
      if (!(skip && store.has(before.keys.get(test) ?? ""))) files.push(test);
      continue;
    }
    const wanted = some[test] ?? universe;
    const byCase = before.cases.get(test);
    const left = skip
      ? wanted.filter((node) => !store.has(byCase?.get(node) ?? ""))
      : wanted;
    if (left.length === 0) continue;
    files.push(test);
    for (const node of left) listed.add(node);
    partial ||= left.length < universe.length;
    if (left.length < wanted.length) {
      skippedCases.set(test, {
        skipped: wanted.length - left.length,
        selected: wanted.length,
      });
    }
  }
  // A sweep also runs the cases another one needs, because the list is
  // the suite's.
  const ranCases = (test: string) =>
    partial
      ? universes[test]?.filter((node) => listed.has(node))
      : universes[test];

  const outcomesOf = async (): Promise<ReadonlyMap<string, Outcome>> => {
    // An unchanged report is an earlier run's, since a command can end
    // before it writes one.
    const now = await stampOf(report);
    if (now === undefined || now === stamp) {
      throw new Error("the run command didn't write it");
    }
    const toTest = createTestResolver(
      [root, realOrSelf(root)],
      computed.plan.tests[suite.name] ?? [],
    );
    return parseReport(await readFile(report, "utf-8"), toTest).outcomes;
  };

  const finish = async (code: number): Promise<string | undefined> => {
    let outcomes: ReadonlyMap<string, Outcome> = new Map();
    let unread: string | undefined;
    try {
      outcomes = await outcomesOf();
    } catch (error) {
      unread = `${reportFile}: ${messageOf(error)}; no pass is stored`;
    }
    // A run that failed with no failure in its report proves nothing,
    // since what went wrong isn't known.
    const explained =
      code === 0 || [...outcomes.values()].some((one) => one === "failed");
    // Keyed again, since a file edited while the tests ran may have been
    // read before or after the edit.
    const after = await inputKeys(
      config,
      suite,
      await computePlan(root, "HEAD", config, { narrowers: false }),
      files,
      { localRoot: root },
    );
    const passed = new Map<string, string>();
    const failed: string[] = [];
    for (const test of files) {
      const outcome = outcomes.get(test);
      const ran = ranCases(test);
      const keys = keysOf(before, test, ran);
      if (outcome === "passed" && explained) {
        const still = keysOf(after, test, ran);
        for (const [name, key] of keys) {
          if (still.get(name) === key) passed.set(name, key);
        }
      } else if (outcome !== undefined || code !== 0) {
        failed.push(...keys.values());
      }
    }
    // Read again, since another run may have stored its own meanwhile.
    const latest = await loadStore(root, suite.localFile);
    await writeAtomically(
      resolve(root, suite.localFile),
      storeText(mergeStore(latest.store, passed, failed, nowMs())),
    );
    return unread;
  };

  return {
    files,
    ...(partial && { cases: sorted(listed) }),
    skipped: selected.length - files.length,
    skippedCases,
    ...(problem !== undefined && {
      problem: `${suite.localFile}: ${problem}; read as empty`,
    }),
    finish,
  };
}
