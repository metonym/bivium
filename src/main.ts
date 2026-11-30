import { version } from "../package.json" with { type: "json" };
import type { Io } from "./args.ts";
import { nowMs } from "./env.ts";

export type { Io } from "./args.ts";

// A caller in the same process, such as a test, gets what a pipe gets,
// so its output doesn't depend on where the process's own stdout goes:
// no color, no progress line, the plan as a list.
const PIPED: Io = {
  stdout: false,
  stderr: false,
  env: {},
  writeError: () => {},
};

// Each answer loads only what it needs, so a start stays near Bun's own:
// the version nothing more, the help and a usage error the flags' parser
// and the terminal module, and a command commands.ts once its flags parse.
export async function main(argv: string[], io: Io = PIPED): Promise<number> {
  const startMs = nowMs();
  const help = argv.includes("--help") || argv.includes("-h");
  // The help wins when both are asked for.
  if (!help && (argv.includes("--version") || argv.includes("-v"))) {
    console.log(version);
    return 0;
  }
  const [
    {
      COMMANDS,
      commandAt,
      EVERY_FLAG,
      fail,
      FLAGS,
      outFor,
      parseArgs,
      unknownFlag,
      usageError,
    },
    { BiviumError, didYouMean },
    { fitTerminal },
  ] = await Promise.all([
    import("./args.ts"),
    import("./errors.ts"),
    import("./terminal.ts"),
  ]);
  const out = outFor(io, argv, startMs);
  const showHelp = async () => {
    const { usage } = await import("./help.ts");
    console.log(
      fitTerminal(usage(out.paint), out.io.stdout, process.stdout.columns),
    );
    return 0;
  };
  if (help) return await showHelp();
  const at = commandAt(argv);
  const command = at === -1 ? undefined : argv[at];
  if (command === "help") return await showHelp();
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
    if (command === "record") {
      const { recordCommand } = await import("./record.ts");
      return await recordCommand(args, out);
    }
    if (command === "cost") {
      const { costCommand } = await import("./cost.ts");
      return await costCommand(args, out);
    }
    const { graphCommand, inspect, runCommand } = await import("./commands.ts");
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
