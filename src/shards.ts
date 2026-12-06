// Splitting a selection into CI shards by recorded durations: LPT, the
// longest file first onto the shard with the least time so far (Graham,
// 1969), within 4/3 - 1/(3m) of the best split on m shards.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { mapLimit } from "./bounded.ts";
import type { ResolvedConfig, ResolvedSuite } from "./config.ts";
import { READS_IN_FLIGHT } from "./git.ts";
import type { Plan } from "./plan.ts";
import { byCodeUnit } from "./sorted.ts";
import type { Shard, ShardTarget, ShardTimings } from "./types.ts";

const TIMINGS_SHAPE = `{ "version": 1, "files": { "<path>": <ms> } }`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Timings {
  recorded: Map<string, number>;
  // What's wrong with a file that's there but unreadable, which is then
  // read as empty.
  problem?: string;
}

// compat: the shape `bun test --update-timings` writes, so one file serves
// both; Bun rejects any other version.
export function parseTimings(text: string): Timings {
  const invalid = (what: string) => ({
    recorded: new Map<string, number>(),
    problem: `${what} (expected ${TIMINGS_SHAPE})`,
  });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return invalid(error instanceof Error ? error.message : "not JSON");
  }
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.files)) {
    return invalid("not a version 1 timings file");
  }
  const recorded = new Map<string, number>();
  for (const [path, ms] of Object.entries(value.files)) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
      return invalid(`${JSON.stringify(path)} has no duration in milliseconds`);
    }
    recorded.set(path, ms);
  }
  return { recorded };
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

// A missing file is a cold start, since the first run has none: every
// file then counts the same, and the split is by count. A bad one is read
// as missing, with the problem to warn of, since a split by count still
// runs every selected test.
export async function loadTimings(
  root: string,
  suite: ResolvedSuite,
): Promise<Timings> {
  let text: string;
  try {
    text = await readFile(resolve(root, suite.timings), "utf-8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { recorded: new Map() };
    const why = error instanceof Error ? error.message : String(error);
    return { recorded: new Map(), problem: `unreadable: ${why}` };
  }
  return parseTimings(text);
}

// The stderr line for a bad timings file: what's wrong, what the command
// did instead, and how to fix it.
export function timingsWarning(
  command: string,
  suite: ResolvedSuite,
  problem: string,
): string {
  const instead =
    command === "run"
      ? "passing the files in path order"
      : "splitting by file count";
  return `bivium ${command}: ${suite.timings}: ${problem}; ${instead}. Delete it, or rewrite it with bun test --timings=${suite.timings} --update-timings\n`;
}

interface Durations {
  recorded: ReadonlyMap<string, number>;
  // What a file with no recorded duration counts as.
  medianMs: number;
  // Whether no test of the suite has a recorded duration.
  cold: boolean;
}

// The median of the suite's recorded tests, so a deleted test's stale
// entry doesn't count, and 1 with none, so a cold split is by count.
export function durationsOf(
  tests: readonly string[],
  recorded: ReadonlyMap<string, number>,
): Durations {
  const known = tests.flatMap((test) => {
    const ms = recorded.get(test);
    return ms === undefined ? [] : [ms];
  });
  if (known.length === 0) return { recorded, medianMs: 1, cold: true };
  known.sort((a, b) => a - b);
  const middle = known.length >> 1;
  const upper = known[middle] ?? 1;
  const medianMs =
    known.length % 2 === 1 ? upper : ((known[middle - 1] ?? 1) + upper) / 2;
  return { recorded, medianMs, cold: false };
}

interface Timed {
  file: string;
  ms: number;
}

// Longest first; equal durations by path, so the same input always gives
// the same order. A file costs at least 1 ms: at 0, every file would
// land on the first shard and leave the rest empty.
function timedLongestFirst(
  files: readonly string[],
  recorded: ReadonlyMap<string, number>,
  medianMs: number,
): Timed[] {
  return files
    .map((file) => ({
      file,
      ms: Math.max(1, recorded.get(file) ?? medianMs),
    }))
    .sort((a, b) => b.ms - a.ms || byCodeUnit(a.file, b.file));
}

export function longestFirst(
  files: readonly string[],
  { recorded, medianMs }: Durations,
): string[] {
  return timedLongestFirst(files, recorded, medianMs).map(({ file }) => file);
}

// perf[shards]: a linear scan for the least-loaded shard, O(files ×
// shards): 5,000 files on 256 shards take 2.8 ms, 1.3M steps, and a heap
// would add code for the rare matrix that large.
function assign(timed: readonly Timed[], count: number): Shard[] {
  const shards: Shard[] = Array.from({ length: count }, (_, i) => ({
    shard: i + 1,
    files: [],
    estimatedMs: 0,
  }));
  for (const { file, ms } of timed) {
    let least = shards[0];
    for (const shard of shards) {
      if (least === undefined || shard.estimatedMs < least.estimatedMs) {
        least = shard;
      }
    }
    if (least === undefined) break;
    least.files.push(file);
    least.estimatedMs += ms;
  }
  return shards;
}

function makespanOf(shards: readonly Shard[]): number {
  return Math.max(...shards.map((shard) => shard.estimatedMs));
}

// The fewest shards whose slowest is within the target, capped at `max`.
// When `max` can't meet it, the fewest that finish as soon as `max` does:
// past a file longer than the target, more shards only sit idle. None
// fewer than total / target can meet a target, so the search starts there.
function countFor(timed: readonly Timed[], spec: ShardTarget): number {
  const cap = Math.min(spec.max, timed.length);
  const capMs = makespanOf(assign(timed, cap));
  const targetMs = capMs > spec.targetMs ? capMs : spec.targetMs;
  const totalMs = timed.reduce((sum, { ms }) => sum + ms, 0);
  const fewest = Math.max(1, Math.ceil(totalMs / targetMs));
  for (let count = fewest; count < cap; count++) {
    if (makespanOf(assign(timed, count)) <= targetMs) return count;
  }
  return cap;
}

// `cold` when the suite has no recorded duration: a target can't be
// estimated, so a target's suite takes `max` shards, split by count, until
// a run records its durations.
export function splitShards(
  files: readonly string[],
  { recorded, medianMs, cold }: Durations,
  spec: number | ShardTarget,
): Shard[] {
  if (files.length === 0) return [];
  const timed = timedLongestFirst(files, recorded, medianMs);
  // An empty shard would hand its runner no files, and most runners then
  // run every test.
  const count =
    typeof spec === "number" || cold
      ? Math.min(typeof spec === "number" ? spec : spec.max, files.length)
      : countFor(timed, spec);
  return assign(timed, count).map((shard) => ({
    ...shard,
    estimatedMs: Math.round(shard.estimatedMs),
  }));
}

export interface Sharding {
  shards: Record<string, Shard[]>;
  timings: Record<string, ShardTimings>;
  // The suites with no recorded duration, whose estimates mean nothing.
  cold: Set<string>;
}

// Each suite with `shards`, split. A selection of all lists every test,
// so each shard runs named files; none gives no shards.
export async function shardPlan(
  root: string,
  config: ResolvedConfig,
  plan: Plan,
): Promise<Sharding> {
  const sharded = config.suites.filter((suite) => suite.shards !== undefined);
  const loaded = await mapLimit(sharded, READS_IN_FLIGHT, (suite) =>
    loadTimings(root, suite),
  );
  const sharding: Sharding = { shards: {}, timings: {}, cold: new Set() };
  for (const [i, suite] of sharded.entries()) {
    const recorded = loaded[i]?.recorded ?? new Map<string, number>();
    const problem = loaded[i]?.problem;
    const tests = plan.tests[suite.name] ?? [];
    const selection = plan.suites[suite.name];
    const files =
      selection?.mode === "some"
        ? selection.files
        : selection?.mode === "all"
          ? tests
          : [];
    const durations = durationsOf(tests, recorded);
    if (durations.cold) sharding.cold.add(suite.name);
    sharding.shards[suite.name] = splitShards(
      files,
      durations,
      suite.shards ?? 1,
    );
    sharding.timings[suite.name] = {
      file: suite.timings,
      timed: files.filter((file) => recorded.has(file)).length,
      medianMs: durations.medianMs,
      ...(problem !== undefined && { problem }),
    };
  }
  return sharding;
}
