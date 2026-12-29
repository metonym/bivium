// How bivium is called: its flags and their parser, how a run prints, and
// how a usage error reads. main.ts loads it once the version is answered,
// and commands.ts once a command has parsed.
import { BiviumError, type BiviumErrorCode, didYouMean } from "./errors.ts";
import type { SignalTarget } from "./live.ts";
import {
  createPaint,
  isAgent,
  type Paint,
  PLAIN,
  wantsColor,
} from "./terminal.ts";

const VALUED = new Set([
  "--config",
  "--cwd",
  "--suite",
  "--base",
  "--format",
  "--max-unknown",
  "--top",
  "--since",
  "--limit",
]);

const COMMON = ["--config", "--cwd", "--no-cache", "--color", "--no-color"];

export const FLAGS: Record<string, readonly string[]> = {
  plan: [...COMMON, "--json", "--github", "--list"],
  run: [...COMMON, "--suite", "--no-skip"],
  record: [...COMMON, "--json"],
  why: [...COMMON, "--base", "--json", "--format", "--all"],
  check: [...COMMON, "--base", "--max-unknown", "--json", "--all"],
  graph: [...COMMON, "--suite", "--top", "--json"],
  cost: [
    ...COMMON,
    "--since",
    "--suite",
    "--limit",
    "--no-narrowers",
    "--json",
  ],
};

const POSITIONAL: Record<string, number> = {
  plan: 1,
  run: 1,
  // A suite, then any number of reports.
  record: Number.POSITIVE_INFINITY,
  why: 2,
  check: 0,
  graph: 0,
  cost: 0,
};

export interface Args {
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

// How this run prints, settled once so every command agrees: the paint
// for each stream, whether a coding agent reads it, and when it started,
// for the closing line's cost.
export interface Out {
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

export function outFor(io: Io, argv: readonly string[], startMs: number): Out {
  const agent = isAgent(io.env);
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

export function usageError(
  code: BiviumErrorCode,
  message: string,
): BiviumError {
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

export function parseArgs(command: string, argv: string[]): Args {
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

export function json(value: object): string {
  return JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...value }, null, 2);
}

// The command: the first argument that's neither an option nor an
// option's value, so options can come before it.
export function commandAt(argv: string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("-")) return i;
    if (VALUED.has(arg)) i++;
  }
  return -1;
}

export const COMMANDS: string[] = Object.keys(FLAGS);

export const EVERY_FLAG: string[] = [
  ...new Set([...Object.values(FLAGS).flat(), "--help", "--version"]),
];

// A flag no command takes, given with no command, as `bivium --confgi`,
// is named as a typo, since asking which command would hide it.
export function unknownFlag(argv: readonly string[]): string | undefined {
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

export function fail(argv: string[], error: BiviumError): 2 {
  console.error(error.message);
  if (wantsJson(argv)) {
    const { kind, code, message } = error;
    console.log(json({ error: { kind, code, message } }));
  }
  return 2;
}
