// The one module that reads the clock and the environment. Everything else
// asks here, so what a run depends on from outside is in one place.

type Env = Readonly<Record<string, string | undefined>>;

export function githubOutputPath(): string | undefined {
  // eslint-disable-next-line no-restricted-properties -- the one env reader
  return process.env.GITHUB_OUTPUT;
}

export function nowMs(): number {
  // eslint-disable-next-line no-restricted-properties -- the one clock reader
  return Date.now();
}

export function runtime(): string {
  const { bun, node } = process.versions;
  return bun === undefined ? `node ${node}` : `bun ${bun}`;
}

// compat: CI services set `CI` to `true` or `1`, and some tools' own
// scripts turn it off with an empty or false value.
export function inCI(env: Env): boolean {
  return !["", "0", "false", undefined].includes(env.CI);
}

export function environment(): Env {
  // eslint-disable-next-line no-restricted-properties -- the one env reader
  return process.env;
}
