#!/usr/bin/env node
import { enableCompileCache } from "node:module";

import { environment } from "./env.ts";
import type { Io } from "./main.ts";

// perf[node compile cache]: Node keeps each module's compiled code on
// disk, so a later run skips compiling it: plan took 66.9 ms, not 69.6,
// on Node 24.18. main.ts loads after it, so its graph is cached too.
enableCompileCache();
const { main } = await import("./main.ts");

// perf[start: reading process.stdout]: getters, since reading
// process.stdout or process.stderr sets the stream up, 5.5 ms on Bun
// 1.4.6: a start that only prints the version never pays it.
const io: Io = {
  get stdout() {
    return process.stdout.isTTY === true;
  },
  get stderr() {
    return process.stderr.isTTY === true;
  },
  env: environment(),
  writeError: (text) => process.stderr.write(text),
  signals: process,
};
process.exitCode = await main(process.argv.slice(2), io);
