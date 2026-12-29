import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { mapLimit } from "./bounded.ts";
import { inRoot } from "./config.ts";
import { BiviumError } from "./errors.ts";
import { sorted } from "./sorted.ts";

interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

// Runs git without blocking, so independent calls overlap.
export function git(cwd: string, ...args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        status: status ?? 1,
        stdout: Buffer.concat(chunks).toString("utf-8"),
        stderr: Buffer.concat(errors).toString("utf-8"),
      });
    });
  });
}

export async function gitOrThrow(
  cwd: string,
  ...args: string[]
): Promise<string> {
  const result = await git(cwd, ...args);
  if (result.status !== 0) {
    // git's own words say what's wrong (not a repository, a bad object),
    // so the error quotes their first line.
    const said = result.stderr.trim().split("\n")[0];
    throw new BiviumError(
      "BV_GIT_FAILED",
      `bivium: git ${args.join(" ")} failed${said ? `: ${said}` : ""}`,
    );
  }
  return result.stdout;
}

export function lines(output: string): string[] {
  return output.split("\n").filter(Boolean);
}

// A git object's full name: 40 hex digits for SHA-1, 64 for SHA-256. The
// brand is a type only, so a path passed where an id goes doesn't
// compile, and costs nothing at run time.
export type GitOid = string & { readonly __brand: "GitOid" };

// A path as git spells it, relative to the repository's root and
// `/`-separated on every platform, so a native path or a git id passed
// where one goes doesn't compile.
export type RepoPath = string & { readonly __brand: "RepoPath" };

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export function isGitOid(value: string): value is GitOid {
  return OID.test(value);
}

// Refuses only what no path git prints can be: empty, or absolute. A
// backslash or a colon is legal in a file's name on Linux, so neither is.
export function isRepoPath(value: string): value is RepoPath {
  return value !== "" && !value.startsWith("/");
}

// invariant: an id is git's blob id, so a file has the same one in base
// and head when its content is the same, and a narrower's key holds.
export interface BlobIds {
  // Every path the side has, in any order.
  paths: () => Promise<readonly RepoPath[]>;
  oid: (path: RepoPath) => Promise<GitOid | undefined>;
}

export interface Revision {
  // Tracked and untracked files under the roots.
  files: string[];
  // Every path the listing names, under the roots or not: what a declared
  // glob can match. Unsorted.
  listed: RepoPath[];
  // The listed paths git doesn't track.
  untracked: ReadonlySet<string>;
  // Changed against the merge base, plus untracked files.
  changed: string[];
  // The changed paths added or deleted since the merge base, untracked
  // files included: what a directory listing sees.
  layout: Set<string>;
  // The merge base of `base` and HEAD, asked of git on the first call (or
  // up front, with `mergeBase: true`): only a narrower, or a caller that
  // reports the commit, needs it.
  mergeBase: () => Promise<string>;
  // A file's content at the merge base, or `undefined` if it didn't exist
  // there. A changed file's is read by the blob OID the diff names, without
  // the merge base.
  readBase: (path: string) => Promise<string | undefined>;
  // Each changed text file's hunks, from the diff that lists the changes,
  // so an edit can be read without a git call of its own. A path git
  // quotes has none.
  hunks: Map<string, Hunk[]>;
  // Blob OIDs of the tracked files whose working-tree content is known
  // without reading it: unchanged since the merge base in the index and in
  // the working tree, a regular file, and not skip-worktree or
  // assume-unchanged. Any other file must be read to be known (or, for a
  // file the scanner doesn't read, checked to exist). Empty unless
  // `blobs` was asked for.
  blobs: Map<string, GitOid>;
  // Tracked files the working tree has, unread: `blobs` plus leaves.
  present: Set<string>;
  // The commit planned, or `undefined` for the working tree.
  head: string | undefined;
  // A file's content in what's planned, or `undefined` if it has none.
  readHead: (path: string) => Promise<string | undefined>;
  // Each side's blob ids, asked of git or hashed only when a narrower asks.
  baseIds: BlobIds;
  headIds: BlobIds;
}

function hasCode(error: unknown, codes: readonly string[]): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

// Reads in flight at once. More don't read faster, and every read started
// holds its file's text until it's extracted: with all of them started at
// once, a cold plan of 7,000 files needed three times the heap.
export const READS_IN_FLIGHT = 64;

// invariant: the index can list a file the working tree deleted, or a
// directory where a submodule's checkout is missing, so ENOENT and EISDIR
// mean "not a file" rather than an error.
export async function readIfFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if (hasCode(error, ["ENOENT", "EISDIR"])) return undefined;
    throw error;
  }
}

export interface TreeEntry {
  mode: string;
  oid: GitOid;
}

// spec: `ls-tree -r`: `<mode> <type> <oid>\t<path>`, paths as `ls-files`
// spells them, so they match the diff's as a plan's do.
const TREE_ENTRY = /^(\d{6}) \w+ ([0-9a-f]+)\t(.*)$/;

export async function readTree(
  cwd: string,
  commit: string,
): Promise<ReadonlyMap<RepoPath, TreeEntry>> {
  const listing = await gitOrThrow(cwd, "ls-tree", "-r", commit);
  const tree = new Map<RepoPath, TreeEntry>();
  for (const line of lines(listing)) {
    const [, mode, oid, path] = TREE_ENTRY.exec(line) ?? [];
    if (
      mode === undefined ||
      oid === undefined ||
      !isGitOid(oid) ||
      path === undefined ||
      !isRepoPath(path)
    ) {
      throw new Error(`bivium: git: unexpected ls-tree line ${line}.`);
    }
    tree.set(path, { mode, oid });
  }
  return tree;
}

// spec: a blob's id is the SHA-1 of `blob <size>\0` and its bytes, as
// `git hash-object` computes it. A SHA-256 repository's ids differ, which
// only costs a narrower's cache a miss.
async function hashFile(path: string): Promise<GitOid | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (hasCode(error, ["ENOENT", "EISDIR"])) return undefined;
    throw error;
  }
  const oid = createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
  if (!isGitOid(oid)) throw new Error(`bivium: not a blob id: ${oid}`);
  return oid;
}

// A narrower may never ask, so nothing is listed until one does.
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= load();
    return pending;
  };
}

// spec: `ls-files -s -v -o`: `<tag> <mode> <oid> <stage>\t<path>` per
// index entry, `? <path>` per untracked file. Tag `H` is a plain cached
// file; lowercase marks assume-unchanged, `S` skip-worktree.
const INDEX_ENTRY = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t(.*)$/;

// spec: `diff --raw`: `:<mode> <mode> <oid> <oid> <status>\t<path>`, the
// merge base's side first.
const RAW_ENTRY = /^:(\d{6}) \d{6} ([0-9a-f]+) [0-9a-f]+ ([A-Z])\d*\t(.*)$/;

// The patch the diff prints after its raw lines: no context, and in
// git's own format, since the user's config must not change how it reads.
export const PATCH: readonly string[] = [
  "-p",
  "-U0",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

// spec: a hunk header, `@@ -<start>[,<count>] +<start>[,<count>] @@`; a
// missing count is 1.
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// A zero-context hunk: the lines a change removed and the ones it added in
// their place, each without its line break, and whether the last of each
// side ended the file without one.
export interface Hunk {
  oldCount: number;
  newStart: number;
  newCount: number;
  removed: string[];
  added: string[];
  removedOpen: boolean;
  addedOpen: boolean;
}

// The raw lines, then each file's hunks by its `+++ b/` path. A line
// inside a hunk always starts with `-`, `+` or `\`, so no content line is
// read as a header.
export function parseDiff(output: string): {
  raw: string[];
  hunks: Map<string, Hunk[]>;
} {
  const all = output.split("\n");
  const raw: string[] = [];
  let i = 0;
  for (; i < all.length; i++) {
    const line = all[i] ?? "";
    if (!line.startsWith(":")) break;
    raw.push(line);
  }
  const hunks = new Map<string, Hunk[]>();
  let file: Hunk[] | undefined;
  let hunk: Hunk | undefined;
  let last = "";
  for (; i < all.length; i++) {
    const line = all[i] ?? "";
    if (line.startsWith("diff --git ")) {
      file = undefined;
      hunk = undefined;
    } else if (!file) {
      if (line.startsWith("+++ b/")) {
        file = [];
        hunks.set(line.slice(6), file);
      }
    } else if (line.startsWith("@@ ")) {
      const [, , oldCount, newStart, newCount] = HUNK.exec(line) ?? [];
      if (newStart === undefined) {
        throw new Error(`git diff: unexpected line ${line}`);
      }
      hunk = {
        oldCount: Number(oldCount ?? 1),
        newStart: Number(newStart),
        newCount: Number(newCount ?? 1),
        removed: [],
        added: [],
        removedOpen: false,
        addedOpen: false,
      };
      file.push(hunk);
    } else if (hunk && line.startsWith("-")) {
      hunk.removed.push(line.slice(1));
      last = "-";
    } else if (hunk && line.startsWith("+")) {
      hunk.added.push(line.slice(1));
      last = "+";
    } else if (hunk && line.startsWith("\\")) {
      if (last === "-") hunk.removedOpen = true;
      else hunk.addedOpen = true;
    }
  }
  return { raw, hunks };
}

interface Changes {
  // The changed paths, in the diff's order.
  diffed: RepoPath[];
  // The paths added or deleted.
  layout: Set<string>;
  // Each changed path's blob at the merge base, `undefined` for one added
  // since. A conflicted path's line (`U`) or a submodule's names no blob.
  before: Map<RepoPath, GitOid | undefined>;
}

export function changesOf(raw: readonly string[]): Changes {
  const changes: Changes = { diffed: [], layout: new Set(), before: new Map() };
  for (const line of raw) {
    const [, mode, oid, status, path] = RAW_ENTRY.exec(line) ?? [];
    if (
      mode === undefined ||
      oid === undefined ||
      !isGitOid(oid) ||
      status === undefined ||
      path === undefined ||
      !isRepoPath(path)
    ) {
      throw new Error(`git diff: unexpected line ${line}`);
    }
    changes.diffed.push(path);
    if (status === "A" || status === "D") changes.layout.add(path);
    if (status === "A") changes.before.set(path, undefined);
    else if ("MTD".includes(status) && mode !== "160000") {
      changes.before.set(path, oid);
    }
  }
  return changes;
}

// Why the diffs against `base` failed, when the clone lacks what they
// need: the base itself, or the history back to where HEAD forked from it.
// A CI checkout fetches one commit by default.
async function missingHistory(
  cwd: string,
  base: string,
): Promise<BiviumError | undefined> {
  const [known, forked, shallow] = await Promise.all([
    git(cwd, "rev-parse", "--verify", "--quiet", `${base}^{commit}`),
    git(cwd, "merge-base", base, "HEAD"),
    git(cwd, "rev-parse", "--is-shallow-repository"),
  ]);
  const fix =
    shallow.stdout.trim() === "true"
      ? " The clone is shallow: fetch the history (actions/checkout: `fetch-depth: 0`)."
      : "";
  if (known.status !== 0) {
    return new BiviumError(
      "BV_GIT_NO_BASE",
      `bivium: no commit ${base} here to diff against: fetch it.${fix}`,
    );
  }
  if (forked.status !== 0) {
    return new BiviumError(
      "BV_GIT_NO_MERGE_BASE",
      `bivium: ${base} and HEAD share no commit here, so there's no merge base to diff against.${fix}`,
    );
  }
  return undefined;
}

// One `git merge-base` per revision, started on the first call. Any base
// `diff --merge-base` accepts has one merge base, so this can't fail where
// the diff passed; a failed call nobody awaits is still handled.
function mergeBaseOf(cwd: string, base: string): () => Promise<string> {
  let pending: Promise<string> | undefined;
  return () => {
    if (pending === undefined) {
      pending = gitOrThrow(cwd, "merge-base", base, "HEAD").then((out) =>
        out.trim(),
      );
      pending.catch(() => undefined);
    }
    return pending;
  };
}

// The files under `roots` and the files changed since the merge base of
// `base` and HEAD, from concurrent git calls. `--merge-base` diffs the
// working tree without waiting for the merge base, which is found only if
// asked for. A diff of the index runs too, cached or not: without it a
// staged change the working tree reverted could pass a stale OID off as
// the file's content, and a staged new file deleted from disk would look
// present. `blobs` only adds the OIDs.
export async function readRevision(
  cwd: string,
  base: string,
  roots: string[],
  {
    blobs = false,
    mergeBase: eager = false,
  }: { blobs?: boolean; mergeBase?: boolean } = {},
): Promise<Revision> {
  const mergeBase = mergeBaseOf(cwd, base);
  // The call handles its own rejection (see mergeBaseOf).
  if (eager) void mergeBase();
  const diffArgs = ["--no-renames", "--merge-base", base];
  // The listing covers the whole repo, not only the roots, since an
  // untracked file anywhere counts as changed (outside the roots, it
  // runs everything).
  const [listing, diff, staged] = await Promise.all([
    gitOrThrow(cwd, "ls-files", "-s", "-v", "-o", "--exclude-standard"),
    gitOrThrow(cwd, "diff", "--raw", "--no-abbrev", ...PATCH, ...diffArgs),
    gitOrThrow(cwd, "diff", "--cached", "--name-only", ...diffArgs),
  ]).catch(async (error: unknown) => {
    throw (await missingHistory(cwd, base)) ?? error;
  });
  const entries = lines(listing);
  const untracked: RepoPath[] = [];
  for (const line of entries) {
    if (!line.startsWith("? ")) continue;
    const path = line.slice(2);
    if (!isRepoPath(path)) {
      throw new Error(`bivium: git: unexpected ls-files line ${line}.`);
    }
    untracked.push(path);
  }
  const { raw, hunks } = parseDiff(diff);
  const { diffed, layout, before } = changesOf(raw);
  for (const path of untracked) layout.add(path);
  // Reads are shared, since the package diff and the setting files can
  // both want a changed `package.json`.
  const reads = new Map<string, Promise<string | undefined>>();
  const readBase = (path: string) => {
    let read = reads.get(path);
    if (read === undefined) {
      read = readBaseOnce(path);
      reads.set(path, read);
    }
    return read;
  };
  // A path that isn't a RepoPath is in no listing, so it isn't in `before`.
  const readBaseOnce = (path: string) => {
    if (!isRepoPath(path) || !before.has(path)) {
      // Unchanged since the merge base: the working tree has it as it was,
      // with no git call.
      if (present.has(path)) {
        return readFile(join(cwd, path), "utf-8").catch(() =>
          mergeBase().then((commit) => show(cwd, `${commit}:${path}`)),
        );
      }
      return mergeBase().then((commit) => show(cwd, `${commit}:${path}`));
    }
    const oid = before.get(path);
    return oid === undefined ? Promise.resolve(undefined) : show(cwd, oid);
  };
  const changed = [...new Set([...diffed, ...untracked])];
  const dirty = new Set([...changed, ...lines(staged)]);
  const underRoots = (path: string) => roots.some((root) => inRoot(path, root));
  const files = new Set<string>();
  // A set, since a conflicted path has an entry per stage.
  const tracked = new Set<RepoPath>();
  const present = new Set<string>();
  const oids = new Map<string, GitOid>();
  // The index's ids hold for these files without reading them, under the
  // roots or not, since a narrower's globs may reach past the roots.
  const indexed = new Map<RepoPath, GitOid>();
  // A submodule's commit, or a link's own blob, for one that can't be read
  // as a file: without it, a bump would have the same id, none.
  const linked = new Map<RepoPath, GitOid>();
  for (const line of entries) {
    const entry = INDEX_ENTRY.exec(line);
    if (!entry) {
      if (line.startsWith("? ") && underRoots(line.slice(2))) {
        files.add(line.slice(2));
      }
      continue;
    }
    const [, tag, mode, oid, stage, path] = entry;
    // Every group in INDEX_ENTRY is required, so a match has them all,
    // and git prints full ids and paths from the root.
    if (
      tag === undefined ||
      mode === undefined ||
      oid === undefined ||
      !isGitOid(oid) ||
      stage === undefined ||
      path === undefined ||
      !isRepoPath(path)
    ) {
      throw new Error(`bivium: git: unexpected ls-files line ${line}.`);
    }
    tracked.add(path);
    const clean =
      !dirty.has(path) &&
      stage === "0" &&
      tag === "H" &&
      (mode === "100644" || mode === "100755");
    if (clean) indexed.set(path, oid);
    if (mode === "160000" || mode === "120000") linked.set(path, oid);
    // A submodule is a directory, never a file the graph reads.
    if (mode === "160000" || !underRoots(path)) continue;
    files.add(path);
    if (!clean) continue;
    present.add(path);
    if (blobs) oids.set(path, oid);
  }
  const listed = [...tracked, ...untracked];
  const hashed = new Map<RepoPath, Promise<GitOid | undefined>>();
  const baseTree = once(async () => readTree(cwd, await mergeBase()));
  return {
    // Untracked files come out of order.
    files: sorted(files),
    listed,
    untracked: new Set(untracked),
    changed,
    layout,
    mergeBase,
    readBase,
    hunks,
    blobs: oids,
    present,
    head: undefined,
    readHead: (path) => readIfFile(join(cwd, path)),
    baseIds: {
      paths: async () => [...(await baseTree()).keys()],
      oid: async (path) => (await baseTree()).get(path)?.oid,
    },
    headIds: {
      paths: () => Promise.resolve(listed),
      oid: (path) => {
        const known = indexed.get(path);
        if (known !== undefined) return Promise.resolve(known);
        let pending = hashed.get(path);
        if (pending === undefined) {
          pending = hashFile(join(cwd, path)).then(
            (oid) => oid ?? linked.get(path),
          );
          hashed.set(path, pending);
        }
        return pending;
      },
    },
  };
}

// The files under the roots the working tree has, tracked or untracked
// and not ignored, as a plan's graph lists them, without a diff: `record`
// needs no base. NUL-separated, so git quotes no path.
export async function listFiles(
  cwd: string,
  roots: readonly string[],
): Promise<string[]> {
  const [listed, deleted] = await Promise.all([
    gitOrThrow(cwd, "ls-files", "-z", "-c", "-o", "--exclude-standard"),
    gitOrThrow(cwd, "ls-files", "-z", "-d"),
  ]);
  const gone = new Set(deleted.split("\0"));
  const files = new Set<string>();
  for (const path of listed.split("\0")) {
    if (path === "" || gone.has(path)) continue;
    if (roots.some((root) => inRoot(path, root))) files.add(path);
  }
  return sorted(files);
}

// The files git ignores under `prefixes`, each a path or a directory. Its
// walk enters no other directory, so a `node_modules` costs nothing.
export async function listIgnored(
  cwd: string,
  prefixes: readonly string[],
): Promise<string[]> {
  if (prefixes.length === 0) return [];
  const listed = await gitOrThrow(
    cwd,
    "ls-files",
    "-z",
    "-o",
    "-i",
    "--exclude-standard",
    "--",
    ...prefixes.map((prefix) => `:(literal)${prefix}`),
  );
  return listed.split("\0").filter(Boolean);
}

async function show(cwd: string, object: string): Promise<string | undefined> {
  const result = await git(cwd, "show", object);
  return result.status === 0 ? result.stdout : undefined;
}

// The default branch's likely names, each checked by its own git process,
// so all four run at once.
const BASE_REFS = ["origin/main", "origin/master", "main", "master"];

export async function defaultBase(cwd: string): Promise<string> {
  const head = await git(
    cwd,
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  );
  if (head.status === 0 && head.stdout.trim()) return head.stdout.trim();
  const found = await mapLimit(BASE_REFS, BASE_REFS.length, (ref) =>
    git(cwd, "rev-parse", "--verify", "--quiet", ref),
  );
  const branch = BASE_REFS[found.findIndex((result) => result.status === 0)];
  if (branch) return branch;
  throw new BiviumError(
    "BV_GIT_NO_BASE",
    `bivium: no base given and no default branch found (tried origin/HEAD, ${BASE_REFS.join(", ")}): pass one, as in \`bivium plan origin/main\`, or set base in the config`,
  );
}
