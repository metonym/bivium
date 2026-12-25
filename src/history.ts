// Past commits as `cost` replays them: the window of first-parent history,
// and each commit as a revision to plan, read from git's objects rather
// than the working tree.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { posix } from "node:path";

import { mapLimit } from "./bounded.ts";
import { inRoot } from "./config.ts";
import { BiviumError } from "./errors.ts";
import {
  changesOf,
  git,
  type GitOid,
  gitOrThrow,
  isGitOid,
  isRepoPath,
  lines,
  parseDiff,
  PATCH,
  READS_IN_FLIGHT,
  type RepoPath,
  type Revision,
  type TreeEntry,
} from "./git.ts";
import { sorted } from "./sorted.ts";

const DAY_SECONDS = 86_400;
const DEFAULT_DAYS = 30;

interface Replay {
  commit: string;
  parent: string;
}

export interface HistoryWindow {
  // Oldest first.
  commits: Replay[];
  // The cutoff a date names, in seconds since the epoch, or the commit a
  // revision names.
  after:
    { kind: "date"; seconds: number } | { kind: "revision"; commit: string };
}

interface Link {
  commit: string;
  seconds: number;
  parent: string | undefined;
}

// spec: `%H %ct %P`: the commit, its committer date, and its parents, the
// first parent first.
async function readFirstParents(cwd: string): Promise<Link[]> {
  const log = await gitOrThrow(
    cwd,
    "log",
    "--first-parent",
    "--format=%H %ct %P",
    "HEAD",
  );
  return lines(log).map((line) => {
    const [commit = "", seconds = "0", parent = ""] = line.split(" ");
    return {
      commit,
      seconds: Number(seconds),
      parent: parent === "" ? undefined : parent,
    };
  });
}

// What `--since` names: a revision when git resolves it to a commit, else
// a date in any form git reads, as `git log --since` does.
async function readCutoff(
  cwd: string,
  since: string,
): Promise<HistoryWindow["after"]> {
  const revision = await git(
    cwd,
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${since}^{commit}`,
  );
  if (revision.status === 0) {
    return { kind: "revision", commit: revision.stdout.trim() };
  }
  const date = await gitOrThrow(cwd, "rev-parse", `--since=${since}`);
  const seconds = Number(date.trim().replace("--max-age=", ""));
  if (!Number.isFinite(seconds) || seconds === 0) {
    throw new BiviumError(
      "BV_BAD_OPTION_VALUE",
      `bivium cost: --since takes a date or a revision, and ${JSON.stringify(since)} is neither`,
    );
  }
  return { kind: "date", seconds };
}

// invariant: an ancestor's first parent is an ancestor too, so along the
// first-parent chain "is an ancestor of the revision" turns true once and
// stays true, and a binary search finds where.
async function firstAncestor(
  cwd: string,
  chain: readonly Link[],
  commit: string,
): Promise<number> {
  let low = 0;
  let high = chain.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const link = chain[middle];
    const result =
      link === undefined
        ? { status: 1 }
        : await git(cwd, "merge-base", "--is-ancestor", link.commit, commit);
    if (result.status === 0) high = middle;
    else low = middle + 1;
  }
  return low;
}

// The commits of the current branch's first-parent history after the
// cutoff: the last 30 days by default. The walk stops at the first commit
// older than a date, not at every one: history imported with its old
// dates would otherwise interleave with this repository's own. A merge is
// planned against its first parent, as a push of it is; a root commit has
// none, so it's left out.
export async function readWindow(
  cwd: string,
  since: string | undefined,
  nowMs: number,
): Promise<HistoryWindow> {
  const [chain, after] = await Promise.all([
    readFirstParents(cwd),
    since === undefined
      ? {
          kind: "date" as const,
          seconds: Math.floor(nowMs / 1000) - DEFAULT_DAYS * DAY_SECONDS,
        }
      : readCutoff(cwd, since),
  ]);
  let end: number;
  if (after.kind === "date") {
    end = chain.findIndex((link) => link.seconds < after.seconds);
  } else {
    end = chain.findIndex((link) => link.commit === after.commit);
    if (end === -1) end = await firstAncestor(cwd, chain, after.commit);
  }
  const commits: Replay[] = [];
  for (const { commit, parent } of chain.slice(
    0,
    end === -1 ? undefined : end,
  )) {
    if (parent === undefined) break;
    commits.push({ commit, parent });
  }
  return { commits: commits.reverse(), after };
}

// The patch covers only files modified in place, since only such an edit
// can narrow.
interface CommitDiff {
  raw: string[];
  patch: string;
}

// Each commit opens with a NUL, since no text diff holds one (git prints a
// file with one as binary), so the log splits on it.
const COMMIT_MARK = "%x00%H";

function byCommit(log: string): Map<string, string> {
  const chunks = new Map<string, string>();
  for (const chunk of log.split("\0")) {
    const eol = chunk.indexOf("\n");
    if (eol === -1) {
      if (chunk.trim() !== "") chunks.set(chunk.trim(), "");
      continue;
    }
    chunks.set(chunk.slice(0, eol), chunk.slice(eol + 1));
  }
  return chunks;
}

// Every replayed commit's diff, from two git calls for the whole window
// rather than two per commit: the window is the newest `count` commits of
// the first-parent chain, each diffed against its first parent. Only an
// edit in place can narrow, so only modified files get a patch, and a
// commit that adds thousands of files doesn't print each whole.
export async function readDiffs(
  cwd: string,
  count: number,
): Promise<Map<string, CommitDiff>> {
  const diffs = new Map<string, CommitDiff>();
  if (count === 0) return diffs;
  const log = [
    "log",
    "--first-parent",
    "--diff-merges=first-parent",
    "--no-renames",
    `--format=${COMMIT_MARK}`,
    `-n${count}`,
  ];
  const [raw, patch] = await Promise.all([
    gitOrThrow(cwd, ...log, "--raw", "--no-abbrev", "HEAD"),
    gitOrThrow(cwd, ...log, ...PATCH, "--diff-filter=MT", "HEAD"),
  ]);
  const patches = byCommit(patch);
  for (const [commit, text] of byCommit(raw)) {
    diffs.set(commit, {
      raw: lines(text).filter((line) => line.startsWith(":")),
      patch: patches.get(commit) ?? "",
    });
  }
  return diffs;
}

// spec: `diff --raw`: `:<mode> <mode> <oid> <oid> <status>\t<path>`, the
// parent's side first.
const RAW_CHANGE = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])\d*\t(.*)$/;

// invariant: a commit's tree is its first parent's with the diff
// applied, so one `ls-tree` serves the whole window.
export function nextTree(
  tree: ReadonlyMap<RepoPath, TreeEntry>,
  raw: readonly string[],
): Map<RepoPath, TreeEntry> {
  const next = new Map(tree);
  for (const line of raw) {
    const [, mode, oid, status, path] = RAW_CHANGE.exec(line) ?? [];
    if (
      mode === undefined ||
      oid === undefined ||
      !isGitOid(oid) ||
      status === undefined ||
      path === undefined ||
      !isRepoPath(path)
    ) {
      throw new Error(`git log: unexpected line ${line}`);
    }
    if (status === "D") next.delete(path);
    else next.set(path, { mode, oid });
  }
  return next;
}

export interface BlobReader {
  read: (oid: GitOid) => Promise<string | undefined>;
  [Symbol.dispose]: () => void;
}

interface Waiting {
  resolve: (text: string | undefined) => void;
  reject: (error: Error) => void;
}

const NEWLINE = 10;

// One `git cat-file --batch` for every read, started on the first: a
// process per blob would cost a cold replay a spawn for each of thousands
// of files. git answers in the order it's asked.
export function createBlobReader(cwd: string): BlobReader {
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed = false;
  const waiting: Waiting[] = [];
  let next = 0;
  let buffer: Buffer = Buffer.alloc(0);
  const fail = (error: Error) => {
    for (const waiter of waiting.slice(next)) waiter.reject(error);
    waiting.length = 0;
    next = 0;
  };
  // spec: `<oid> <type> <size>\n<content>\n` per object, `<name> missing\n`
  // for one git doesn't have.
  const drain = () => {
    for (;;) {
      // A queue that's emptied starts over, so a long replay's reads
      // don't pile up.
      if (next > 0 && next === waiting.length) {
        waiting.length = 0;
        next = 0;
      }
      const waiter = waiting[next];
      const eol = buffer.indexOf(NEWLINE);
      if (waiter === undefined || eol === -1) return;
      const header = buffer.toString("utf-8", 0, eol).split(" ");
      if (header.length !== 3) {
        buffer = buffer.subarray(eol + 1);
        next++;
        waiter.resolve(undefined);
        continue;
      }
      const end = eol + 1 + Number(header[2]);
      if (buffer.length <= end) return;
      const text = buffer.toString("utf-8", eol + 1, end);
      buffer = buffer.subarray(end + 1);
      next++;
      waiter.resolve(text);
    }
  };
  const start = () => {
    const started = spawn("git", ["cat-file", "--batch"], { cwd });
    started.stdout.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      drain();
    });
    started.on("error", fail);
    started.on("close", () =>
      fail(new BiviumError("BV_GIT_FAILED", "bivium: git cat-file stopped")),
    );
    return started;
  };
  return {
    read: (oid) =>
      new Promise((resolve, reject) => {
        if (closed) {
          reject(new BiviumError("BV_INTERNAL", "bivium: blob reader closed"));
          return;
        }
        child ??= start();
        waiting.push({ resolve, reject });
        child.stdin.write(`${oid}\n`);
      }),
    [Symbol.dispose]: () => {
      closed = true;
      child?.stdin.end();
    },
  };
}

const SUBMODULE = "160000";
const SYMLINK = "120000";

const isRegular = (mode: string) => mode === "100644" || mode === "100755";

// A target outside the tree is no file of the commit, since git has
// none there.
function linkTarget(path: string, target: string): string | undefined {
  if (target.startsWith("/")) return undefined;
  const joined = posix.normalize(posix.join(posix.dirname(path), target));
  return joined.startsWith("../") ? undefined : joined;
}

// `commit` as a plan sees the working tree, and its first parent as the
// merge base: every file is read from git by its blob, so each one the
// extraction cache has is never read. A link is followed one step, to a
// file in the tree, as reading it from disk would; one to nothing, or to a
// directory, isn't a file.
export async function commitRevision(
  { commit, parent }: Replay,
  tree: ReadonlyMap<RepoPath, TreeEntry>,
  diff: CommitDiff,
  roots: readonly string[],
  reader: BlobReader,
): Promise<Revision> {
  const { hunks } = parseDiff(diff.patch);
  const { diffed, layout, before } = changesOf(diff.raw);
  const targets = new Map<RepoPath, GitOid>();
  const links = [...tree].filter(([, { mode }]) => mode === SYMLINK);
  await mapLimit(links, READS_IN_FLIGHT, async ([path, { oid }]) => {
    const text = await reader.read(oid);
    const target = text === undefined ? undefined : linkTarget(path, text);
    const entry =
      target === undefined || !isRepoPath(target)
        ? undefined
        : tree.get(target);
    if (entry !== undefined && isRegular(entry.mode)) {
      targets.set(path, entry.oid);
    }
  });
  const underRoots = (path: string) => roots.some((root) => inRoot(path, root));
  const files: string[] = [];
  const blobs = new Map<string, GitOid>();
  for (const [path, { mode, oid }] of tree) {
    if (mode === SUBMODULE || !underRoots(path)) continue;
    if (mode === SYMLINK && !targets.has(path)) continue;
    files.push(path);
    if (isRegular(mode)) blobs.set(path, oid);
  }
  // A path that isn't a RepoPath is in no tree.
  const readHead = (path: string): Promise<string | undefined> => {
    if (!isRepoPath(path)) return Promise.resolve(undefined);
    const entry = tree.get(path);
    const oid =
      entry === undefined
        ? undefined
        : isRegular(entry.mode)
          ? entry.oid
          : targets.get(path);
    return oid === undefined ? Promise.resolve(undefined) : reader.read(oid);
  };
  // invariant: the parent's tree is the commit's with the diff undone, so
  // its ids need no git call.
  const baseOid = (path: RepoPath) =>
    before.has(path) ? before.get(path) : tree.get(path)?.oid;
  return {
    files: sorted(files),
    listed: [...tree.keys()],
    untracked: new Set(),
    changed: diffed,
    layout,
    mergeBase: () => Promise.resolve(parent),
    readBase: (path) => {
      if (!isRepoPath(path) || !before.has(path)) return readHead(path);
      const oid = before.get(path);
      return oid === undefined ? Promise.resolve(undefined) : reader.read(oid);
    },
    hunks,
    blobs,
    present: new Set(files),
    head: commit,
    readHead,
    baseIds: {
      paths: () =>
        Promise.resolve(
          [...new Set([...tree.keys(), ...before.keys()])].filter(
            (path) => baseOid(path) !== undefined,
          ),
        ),
      oid: (path) => Promise.resolve(baseOid(path)),
    },
    headIds: {
      paths: () => Promise.resolve([...tree.keys()]),
      oid: (path) => Promise.resolve(tree.get(path)?.oid),
    },
  };
}
