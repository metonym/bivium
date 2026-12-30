import { posix } from "node:path";

import { mapLimit } from "./bounded.ts";
import type { ResolvedConfig } from "./config.ts";
import type * as Copies from "./copies.ts";
import type { CopyChanges, CopyTree } from "./copies.ts";
import { READS_IN_FLIGHT } from "./git.ts";
import { affectedBy, type Graph, reaches } from "./graph.ts";
import { byCodeUnit, sorted } from "./sorted.ts";
import { parseYaml } from "./yaml.ts";

// What a change to a lockfile, or to a `package.json`'s dependencies, did
// to the installed packages, so a dependency bump seeds the `pkg:` nodes
// of what it changed instead of running everything.

const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

// invariant: dependency field (`dependencies`…) → name → spec.
type Specs = Map<string, Map<string, string>>;

interface Installed {
  // Each copy's entry, as text: a change to any field of one (version,
  // integrity, dependencies) is a change to the package.
  entries: string[];
  versions: string[];
  // The packages its copies depend on, by name.
  dependencies: Set<string>;
  // Some copy has an executable (`bin`, pnpm's `hasBin`).
  bin: boolean;
}

interface Lockfile {
  // By the name a package is installed (and imported) as.
  packages: Map<string, Installed>;
  // Workspace directory (`.` for the root) → what it declares.
  workspaces: Map<string, Specs>;
  // Every other top-level field, as text: overrides, patches, trusted
  // dependencies and the format's version change what's installed in ways
  // the entries don't show.
  rest: string;
  // Built only for a lockfile that changed.
  tree: () => CopyTree;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

// A string, or a comma before a closing bracket, which JSON doesn't allow.
const STRING_OR_TRAILING_COMMA = /"(?:[^"\\]|\\.)*"|,(\s*[}\]])/g;

// compat: Bun writes `bun.lock` with trailing commas, which
// `JSON.parse` rejects.
function parseLenient(text: string): unknown {
  return JSON.parse(
    text.replace(
      STRING_OR_TRAILING_COMMA,
      (match, close: string | undefined) => close ?? match,
    ),
  );
}

// The dependency fields of a `package.json`-shaped record, or `undefined`
// when one isn't a map of strings.
function specsOf(value: Record<string, unknown>): Specs | undefined {
  const specs: Specs = new Map();
  for (const field of DEP_FIELDS) {
    const deps = value[field];
    if (deps === undefined) continue;
    if (!isStringRecord(deps)) return undefined;
    specs.set(field, new Map(Object.entries(deps)));
  }
  return specs;
}

function restOf(value: Record<string, unknown>, skip: readonly string[]) {
  return JSON.stringify(
    Object.entries(value).filter(([key]) => !skip.includes(key)),
  );
}

function install(
  packages: Map<string, Installed>,
  name: string,
  entry: unknown,
  version: string,
  info: Record<string, unknown> | undefined,
) {
  const installed = packages.get(name) ?? {
    entries: [],
    versions: [],
    dependencies: new Set<string>(),
    bin: false,
  };
  if (
    info?.bin !== undefined ||
    info?.hasBin === true ||
    info?.hasBin === "true"
  ) {
    installed.bin = true;
  }
  installed.entries.push(JSON.stringify(entry));
  if (!installed.versions.includes(version)) installed.versions.push(version);
  for (const dep of dependenciesOf(info)) installed.dependencies.add(dep);
  packages.set(name, installed);
}

function dependenciesOf(info: Record<string, unknown> | undefined): string[] {
  return [
    info?.dependencies,
    info?.optionalDependencies,
    info?.peerDependencies,
  ].flatMap((deps) => (isRecord(deps) ? Object.keys(deps) : []));
}

// A `bun.lock` key is an install path, so `@scope/a/b` is `b` installed
// under `@scope/a`.
function installedName(key: string): string {
  // A split has at least one part, so `name` is always there.
  const [name = key, scope] = key.split("/").reverse();
  return scope?.startsWith("@") ? `${scope}/${name}` : name;
}

function installedUnder(key: string): string[] {
  const under: string[] = [];
  let rest = key;
  for (;;) {
    const name = installedName(rest);
    if (name === rest) return under;
    rest = rest.slice(0, -name.length - 1);
    under.push(rest);
  }
}

// spec: a copy resolves a dependency as Node does, to the first of
// `candidates`: installed under it, then under what it's installed under.
function treeOf(
  entries: Record<string, unknown>,
  name: (key: string) => string | undefined,
  info: (entry: unknown) => Record<string, unknown> | undefined,
  candidates: (key: string, dependency: string) => Iterable<string>,
  isOwn: (key: string) => boolean,
): CopyTree {
  const tree: CopyTree = { copies: new Map(), own: new Map() };
  for (const [key, entry] of Object.entries(entries)) {
    const installed = name(key);
    if (installed === undefined) continue;
    const dependencies = new Map<string, string>();
    for (const dependency of dependenciesOf(info(entry))) {
      for (const id of candidates(key, dependency)) {
        if (!Object.hasOwn(entries, id)) continue;
        dependencies.set(dependency, id);
        break;
      }
    }
    tree.copies.set(key, {
      name: installed,
      text: JSON.stringify(entry),
      dependencies,
    });
    if (isOwn(key)) tree.own.set(key, { name: installed, id: key });
  }
  return tree;
}

function bunTree(packages: Record<string, unknown>): CopyTree {
  const isWorkspace = (key: string) => {
    const entry = packages[key];
    return (
      Array.isArray(entry) &&
      typeof entry[0] === "string" &&
      entry[0].includes("@workspace:")
    );
  };
  return treeOf(
    packages,
    installedName,
    (entry) => (Array.isArray(entry) ? entry.find(isRecord) : undefined),
    (key, dependency) => [
      `${key}/${dependency}`,
      ...installedUnder(key).map((under) => `${under}/${dependency}`),
      dependency,
    ],
    (key) => installedUnder(key).every(isWorkspace),
  );
}

// spec: `bun.lock`'s `packages` maps an install path to
// `["name@version", …]`, with the dependencies in the entry's one object.
function parseBunLock(text: string): Lockfile | undefined {
  const value = parseLenient(text);
  if (!isRecord(value)) return undefined;
  const { packages, workspaces } = value;
  if (!isRecord(packages) || !isRecord(workspaces)) return undefined;
  const lockfile: Lockfile = {
    packages: new Map(),
    workspaces: new Map(),
    rest: restOf(value, ["packages", "workspaces"]),
    tree: () => bunTree(packages),
  };
  for (const [key, entry] of Object.entries(packages)) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") return;
    const ident = entry[0];
    const at = ident.indexOf("@", 1);
    const version = at === -1 ? "" : ident.slice(at + 1);
    install(
      lockfile.packages,
      installedName(key),
      entry,
      version,
      entry.find(isRecord),
    );
  }
  for (const [dir, workspace] of Object.entries(workspaces)) {
    const specs = isRecord(workspace) ? specsOf(workspace) : undefined;
    if (!specs) return undefined;
    lockfile.workspaces.set(dir === "" ? "." : dir, specs);
  }
  return lockfile;
}

const NODE_MODULES = "node_modules/";

function packageLockName(key: string): string | undefined {
  const at = key.lastIndexOf(NODE_MODULES);
  return at !== -1 && (at === 0 || key[at - 1] === "/")
    ? key.slice(at + NODE_MODULES.length)
    : undefined;
}

function* nodeModulesAbove(key: string, dependency: string) {
  for (let dir = key; dir !== "."; dir = posix.dirname(dir)) {
    yield `${dir}/${NODE_MODULES}${dependency}`;
  }
  yield `${NODE_MODULES}${dependency}`;
}

// spec: in `package-lock.json` v2 and v3, `packages` maps an install path
// to its entry, and a workspace's directory (`""` for the root) to its
// manifest. v1 has no `packages`, so it isn't read.
function parsePackageLock(text: string): Lockfile | undefined {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || !isRecord(value.packages)) return undefined;
  const { lockfileVersion } = value;
  if (lockfileVersion !== 2 && lockfileVersion !== 3) return undefined;
  const { packages } = value;
  const lockfile: Lockfile = {
    packages: new Map(),
    workspaces: new Map(),
    // v2's `dependencies` mirrors `packages` for npm 6; `name` and
    // `version` are the root's own.
    rest: restOf(value, ["packages", "dependencies", "name", "version"]),
    tree: () =>
      treeOf(
        packages,
        packageLockName,
        (entry) => (isRecord(entry) ? entry : undefined),
        nodeModulesAbove,
        (key) => key.indexOf(NODE_MODULES) === key.lastIndexOf(NODE_MODULES),
      ),
  };
  for (const [key, entry] of Object.entries(packages)) {
    if (!isRecord(entry)) return undefined;
    const name = packageLockName(key);
    if (name !== undefined) {
      const version = typeof entry.version === "string" ? entry.version : "";
      install(lockfile.packages, name, entry, version, entry);
      continue;
    }
    const specs = specsOf(entry);
    if (!specs) return undefined;
    lockfile.workspaces.set(key === "" ? "." : key, specs);
  }
  return lockfile;
}

// spec: a `pnpm-lock.yaml` key is `name@version`, with a peer suffix
// (`(react@18.0.0)`) in `snapshots`, and a leading `/` before v9.
function pnpmKey(key: string): { name: string; version: string } | undefined {
  const bare = key.startsWith("/") ? key.slice(1) : key;
  const at = bare.indexOf("@", 1);
  if (at === -1) return undefined;
  return { name: bare.slice(0, at), version: withoutPeers(bare.slice(at + 1)) };
}

// A peer set doesn't change the version: `5.1.0(react@18.0.0)` is 5.1.0.
function withoutPeers(version: string): string {
  const paren = version.indexOf("(");
  return paren === -1 ? version : version.slice(0, paren);
}

// spec: a dependency's value is its version, with its peers, or for an
// alias the whole key. A `link:` is a workspace, whose copy isn't listed.
function pnpmTree(
  importers: Record<string, unknown>,
  packages: Record<string, unknown>,
  snapshots: Record<string, unknown>,
): CopyTree {
  const tree: CopyTree = { copies: new Map(), own: new Map() };
  const bare = (key: string) => (key.startsWith("/") ? key.slice(1) : key);
  const entries = Object.entries({ ...packages, ...snapshots });
  const ids = new Set(entries.map(([key]) => bare(key)));
  const idOf = (name: string, version: unknown) => {
    if (typeof version !== "string") return;
    return [`${name}@${version}`, bare(version)].find((id) => ids.has(id));
  };
  for (const [key, entry] of entries) {
    const parsed = pnpmKey(key);
    if (!parsed) continue;
    const dependencies = new Map<string, string>();
    for (const field of PNPM_DEP_FIELDS) {
      const deps = isRecord(entry) ? entry[field] : undefined;
      if (!isRecord(deps)) continue;
      for (const [name, version] of Object.entries(deps)) {
        const id = idOf(name, version);
        if (id !== undefined) dependencies.set(name, id);
      }
    }
    const metadata = packages[`${parsed.name}@${parsed.version}`];
    tree.copies.set(bare(key), {
      name: parsed.name,
      text: JSON.stringify([key, entry, metadata]),
      dependencies,
    });
  }
  for (const [dir, importer] of Object.entries(importers)) {
    for (const field of PNPM_DEP_FIELDS) {
      const deps = isRecord(importer) ? importer[field] : undefined;
      if (!isRecord(deps)) continue;
      for (const [name, dep] of Object.entries(deps)) {
        const id = idOf(name, isRecord(dep) ? dep.version : undefined);
        if (id !== undefined)
          tree.own.set(JSON.stringify([dir, name]), { name, id });
      }
    }
  }
  return tree;
}

const YAML_DOCUMENT = /^---[ \t]*$/m;
const PNPM_VERSION = /^[69]\./;
const PNPM_DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
] as const;

// spec: `pnpm-lock.yaml` v6 and v9. `importers` maps a workspace directory
// to its dependencies, each `{ specifier, version }`; `packages` (and, in
// v9, `snapshots`) maps `name@version` to its entry. A single-project v6
// file has the root's dependencies at the top. Another document (pnpm's
// config dependencies) counts as settings.
function parsePnpmLock(text: string): Lockfile | undefined {
  const docs = text
    .split(YAML_DOCUMENT)
    .filter((doc) => doc.trim() !== "")
    .map(parseYaml);
  // compat: pnpm 10 writes its config dependencies' lockfile first, so the
  // main one is the last.
  const main = docs.findLast(
    (doc) => isRecord(doc) && typeof doc.lockfileVersion === "string",
  );
  if (!isRecord(main)) return undefined;
  const { lockfileVersion, packages = {}, snapshots = {} } = main;
  if (typeof lockfileVersion !== "string") return undefined;
  if (!PNPM_VERSION.test(lockfileVersion)) return undefined;
  if (!isRecord(packages) || !isRecord(snapshots)) return undefined;
  const workspaces = isRecord(main.importers);
  const importers = isRecord(main.importers) ? main.importers : { ".": main };
  const lockfile: Lockfile = {
    packages: new Map(),
    workspaces: new Map(),
    rest: JSON.stringify([
      restOf(main, ["importers", "packages", "snapshots", ...PNPM_DEP_FIELDS]),
      ...docs.filter((doc) => doc !== main),
    ]),
    tree: () => pnpmTree(importers, packages, snapshots),
  };
  const restOfImporters: unknown[] = [];
  for (const [dir, importer] of Object.entries(importers)) {
    if (!isRecord(importer)) return undefined;
    const specs: Specs = new Map();
    for (const field of PNPM_DEP_FIELDS) {
      const deps = importer[field];
      if (deps === undefined) continue;
      if (!isRecord(deps)) return undefined;
      const declared = new Map<string, string>();
      for (const [name, dep] of Object.entries(deps)) {
        if (!isRecord(dep) || typeof dep.specifier !== "string") {
          return undefined;
        }
        declared.set(name, dep.specifier);
        // A workspace switching to another version already installed
        // changes nothing under `packages`, so its resolved version is an
        // entry too.
        const version = typeof dep.version === "string" ? dep.version : "";
        install(
          lockfile.packages,
          name,
          [dir, field, version],
          withoutPeers(version),
          {},
        );
      }
      specs.set(field, declared);
    }
    lockfile.workspaces.set(dir, specs);
    // `dependenciesMeta`, `publishDirectory`: settings. A workspace added
    // or removed shows in its dependencies. A single project's are the
    // file's own, already in `rest`.
    if (workspaces) {
      const settings = restOf(importer, PNPM_DEP_FIELDS);
      if (settings !== "[]") restOfImporters.push([dir, settings]);
    }
  }
  lockfile.rest += JSON.stringify(restOfImporters);
  for (const section of [packages, snapshots]) {
    for (const [key, entry] of Object.entries(section)) {
      const parsed = pnpmKey(key);
      if (!parsed) return undefined;
      const info = isRecord(entry) ? entry : undefined;
      install(
        lockfile.packages,
        parsed.name,
        [key, entry],
        parsed.version,
        info,
      );
    }
  }
  return lockfile;
}

const FORMATS = new Map<string, (text: string) => Lockfile | undefined>([
  ["bun.lock", parseBunLock],
  ["package-lock.json", parsePackageLock],
  ["pnpm-lock.yaml", parsePnpmLock],
]);

// Root lockfiles it can't read. With one in the repository, a
// `package.json` change can't be checked against what's installed.
const UNREAD = ["bun.lockb", "npm-shrinkwrap.json", "yarn.lock"];

function parse(file: string, text: string | undefined) {
  const format = FORMATS.get(file);
  if (text === undefined || !format) return;
  try {
    return format(text);
  } catch {
    return;
  }
}

interface PackageChange {
  name: string;
  // `bun.lock: svelte 5.1.0 → 5.2.0`.
  detail: string;
  file: string;
  // What its changed copies reach; `undefined` when its range changed too,
  // which reaches whatever depends on it by name.
  copies?: CopyChanges;
}

export interface PackageDiff {
  // The changed lockfiles and `package.json` files the diff accounts for,
  // each with why it can't (it runs everything) or `undefined`.
  files: Map<string, string | undefined>;
  changes: PackageChange[];
  // Package name → the packages that depend on it, in either revision.
  dependents: Map<string, Set<string>>;
  // Names a workspace declares, in either revision.
  declared: Set<string>;
  // Packages with an executable, in either revision: a test can run one
  // without importing it.
  bins: Set<string>;
}

function describe(name: string, before?: string, after?: string): string {
  if (before === undefined) return `${name} ${after} added`;
  if (after === undefined) return `${name} ${before} removed`;
  return before === after
    ? `${name} ${after}, entry changed`
    : `${name} ${before} → ${after}`;
}

function versions(installed: Installed | undefined) {
  return installed && sorted(installed.versions).join(", ");
}

// A name declared in several fields is reported only once, with the specs
// of the first field (in `DEP_FIELDS` order) that differs.
function specChanges(before: Specs | undefined, after: Specs | undefined) {
  const changed = new Map<string, [string | undefined, string | undefined]>();
  for (const field of DEP_FIELDS) {
    const a = before?.get(field);
    const b = after?.get(field);
    for (const name of new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])])) {
      if (a?.get(name) !== b?.get(name) && !changed.has(name)) {
        changed.set(name, [a?.get(name), b?.get(name)]);
      }
    }
  }
  return changed;
}

function lockfileChanges(
  file: string,
  base: Lockfile,
  head: Lockfile,
  { compareCopies }: typeof Copies,
) {
  const changes: PackageChange[] = [];
  const names = new Set([...base.packages.keys(), ...head.packages.keys()]);
  const dirs = new Set([...base.workspaces.keys(), ...head.workspaces.keys()]);
  const declarations = [...dirs].map((dir) =>
    specChanges(base.workspaces.get(dir), head.workspaces.get(dir)),
  );
  const copies = compareCopies(base.tree(), head.tree());
  for (const name of names) {
    const before = base.packages.get(name);
    const after = head.packages.get(name);
    const same =
      before !== undefined &&
      after !== undefined &&
      sorted(before.entries).join("\n") === sorted(after.entries).join("\n");
    if (same) continue;
    changes.push({
      name,
      detail: `${file}: ${describe(name, versions(before), versions(after))}`,
      file,
      ...(!declarations.some((declared) => declared.has(name)) && { copies }),
    });
  }
  const resolved = new Set(changes.map((change) => change.name));
  for (const declared of declarations) {
    for (const [name, [before, after]] of declared) {
      if (resolved.has(name)) continue;
      resolved.add(name);
      changes.push({
        name,
        detail: `${file}: ${describe(`${name} range`, before, after)}`,
        file,
      });
    }
  }
  return changes;
}

const MANIFEST = /(?:^|\/)package\.json$/;

function parseManifest(text: string | undefined) {
  if (text === undefined) return;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return;
  }
}

// `check` doesn't count these as outside the roots, since a change to one
// is read as a package diff, which seeds its readers wherever they are.
export function isPackageFile(file: string): boolean {
  return FORMATS.has(file) || MANIFEST.test(file);
}

// `undefined` only when no root lockfile or `package.json` changed. `base`
// reads the merge base, `head` the working tree.
export async function readPackageDiff(
  changed: readonly string[],
  listed: readonly string[],
  base: (path: string) => Promise<string | undefined>,
  head: (path: string) => Promise<string | undefined>,
): Promise<PackageDiff | undefined> {
  const lockfiles = changed.filter((file) => FORMATS.has(file));
  const manifests = changed.filter((file) => MANIFEST.test(file));
  if (lockfiles.length === 0 && manifests.length === 0) return undefined;
  const read = (path: string) => Promise.all([base(path), head(path)]);
  const known = [...FORMATS.keys()];
  // An unchanged lockfile is the same in both trees, so it's read once.
  const [lockTexts, manifestTexts] = await Promise.all([
    mapLimit(known, READS_IN_FLIGHT, async (file) => {
      if (lockfiles.includes(file))
        return [file, ...(await read(file))] as const;
      const text = await head(file);
      return [file, text, text] as const;
    }),
    mapLimit(
      manifests,
      READS_IN_FLIGHT,
      async (file) => [file, ...(await read(file))] as const,
    ),
  ]);
  const diff: PackageDiff = {
    files: new Map(),
    changes: [],
    dependents: new Map(),
    declared: new Set(),
    bins: new Set(),
  };
  // The lockfiles the working tree has, parsed (`undefined` if they don't
  // parse), to check a `package.json` against.
  const present = new Map<string, Lockfile | undefined>();
  for (const [file, baseText, headText] of lockTexts) {
    const after = parse(file, headText);
    if (headText !== undefined) present.set(file, after);
    const before = parse(file, baseText);
    for (const lockfile of [before, after]) {
      if (!lockfile) continue;
      for (const [name, installed] of lockfile.packages) {
        if (installed.bin) diff.bins.add(name);
        for (const dependency of installed.dependencies) {
          const set = diff.dependents.get(dependency) ?? new Set<string>();
          set.add(name);
          diff.dependents.set(dependency, set);
        }
      }
      for (const specs of lockfile.workspaces.values()) {
        for (const deps of specs.values()) {
          for (const name of deps.keys()) diff.declared.add(name);
        }
      }
    }
    if (!lockfiles.includes(file)) continue;
    if (baseText === undefined || headText === undefined) {
      diff.files.set(file, baseText === undefined ? "added" : "deleted");
    } else if (!(before && after)) {
      diff.files.set(file, "can't parse it");
    } else if (before.rest === after.rest) {
      diff.files.set(file, undefined);
      // Loaded for a changed lockfile alone, since most plans have none.
      const copies = await import("./copies.ts");
      diff.changes.push(...lockfileChanges(file, before, after, copies));
    } else {
      diff.files.set(file, "a setting other than the packages changed");
    }
  }

  // A `package.json` that changed only its dependencies, as every lockfile
  // the working tree has records them, changed only what those lockfiles
  // say. Any other change to one is classified as before.
  const unread = UNREAD.some((file) => listed.includes(file));
  for (const [file, beforeText, afterText] of manifestTexts) {
    const before = parseManifest(beforeText);
    const after = parseManifest(afterText);
    if (!(before && after) || unread || present.size === 0) continue;
    const others = (record: Record<string, unknown>) =>
      restOf(record, DEP_FIELDS);
    const specsBefore = specsOf(before);
    const specsAfter = specsOf(after);
    if (others(before) !== others(after) || !specsBefore || !specsAfter) {
      continue;
    }
    const dir = posix.dirname(file);
    const declared = specChanges(specsBefore, specsAfter);
    const recorded = [...present.values()].every((lockfile) => {
      const specs = lockfile?.workspaces.get(dir);
      if (!specs) return false;
      return [...declared.keys()].every((name) =>
        DEP_FIELDS.every(
          (field) =>
            specs.get(field)?.get(name) === specsAfter.get(field)?.get(name),
        ),
      );
    });
    if (!recorded) continue;
    diff.files.set(file, undefined);
    for (const [name, [from, to]] of declared) {
      diff.declared.add(name);
      diff.changes.push({
        name,
        detail: `${file}: ${describe(`${name} range`, from, to)}`,
        file,
      });
    }
  }
  return diff;
}

interface PackageSeeds {
  // `pkg:` node → the change it stands for, for `why`.
  seeds: Map<string, string>;
  // A line per changed package that selects through its importers, or that
  // selects nothing.
  notes: string[];
  // A line per package no test imports that a change reaches, and the
  // package: these run everything.
  reasons: { package: string; file: string; message: string }[];
  // A line per suite a change reaches through a file that wires it.
  wired: { suite: string; file: string; message: string }[];
}

// The `pkg:` nodes the changes of `files` seed. A changed package seeds
// itself and every package that depends on a changed copy of it,
// transitively, that some file imports. Each package it reaches that a
// workspace declares, that nothing depends on, or that some file imports,
// must reach a test by an import or be `inert`: otherwise a test may use
// it some way the graph can't see (a CLI, a runner, types), and the change
// runs everything.
export function packageSeeds(
  graph: Graph,
  config: ResolvedConfig,
  diff: PackageDiff,
  files: readonly string[],
): PackageSeeds {
  const result: PackageSeeds = {
    seeds: new Map(),
    notes: [],
    reasons: [],
    wired: [],
  };
  // invariant: seeded package → the lockfile or `package.json` it
  // changed in.
  const sources = new Map<string, string>();
  // Whether a test may load the package other than by an import: run it,
  // or name it in a config. With `loadedByName` set, only a package with
  // an executable or one it lists; without it, any.
  const { isLoadedByName } = config;
  const loadedOtherwise = (name: string) =>
    isLoadedByName === undefined || diff.bins.has(name) || isLoadedByName(name);
  const tested = new Map<string, boolean>();
  const reachesTest = (name: string) => {
    let found = tested.get(name);
    if (found === undefined) {
      const node = `pkg:${name}`;
      // By a suite's own walk: a type import reaches no test of a suite
      // that runs code.
      found =
        graph.has(node) &&
        config.suites.some((suite) =>
          reaches(graph, [node], suite.isTest, {
            includeUnknown: false,
            types: suite.types,
          }),
        );
      tested.set(name, found);
    }
    return found;
  };
  const changes = diff.changes
    .filter((change) => files.includes(change.file))
    .sort((a, b) => byCodeUnit(a.name, b.name));
  // invariant: package no test imports → the changes that reach it, its
  // own first.
  const unused = new Map<string, PackageChange[]>();
  const seen = new Set<string>();
  for (const change of changes) {
    const { name, detail } = change;
    if (seen.has(name)) continue;
    seen.add(name);
    // Every change to the name must have them, since a range that changed
    // in a `package.json` has none.
    const copies = changes.every((c) => c.name !== name || c.copies)
      ? change.copies
      : undefined;
    const dependents = copies?.dependents ?? diff.dependents;
    const closure = new Set([name]);
    const queue = [name];
    // An array's iterator visits what the loop pushes, too.
    for (const queued of queue) {
      for (const dependent of dependents.get(queued) ?? []) {
        if (closure.has(dependent)) continue;
        closure.add(dependent);
        queue.push(dependent);
      }
    }
    const through: string[] = [];
    let covered = true;
    // Some package it reaches is covered only by being import-only.
    let importOnly = false;
    for (const user of closure) {
      if (copies?.reachesProject(user) === false) continue;
      const node = `pkg:${user}`;
      const imported = graph.has(node);
      if (imported) {
        through.push(user);
        if (!result.seeds.has(node)) {
          sources.set(user, change.file);
          result.seeds.set(
            node,
            user === name ? detail : `${detail}, which ${user} depends on`,
          );
        }
      }
      const entry =
        imported || diff.declared.has(user) || !diff.dependents.has(user);
      if (!entry || reachesTest(user) || config.isInert(user)) continue;
      if (loadedOtherwise(user)) {
        covered = false;
        const list = unused.get(user) ?? [];
        if (user === name) list.unshift(change);
        else list.push(change);
        unused.set(user, list);
      } else {
        importOnly = true;
      }
    }
    if (!covered) continue;
    if (through.length === 0) {
      result.notes.push(
        `${detail}, ${importOnly ? "imported by no test" : "inert"}`,
      );
      continue;
    }
    const others = through.filter((user) => user !== name);
    const shown = others.slice(0, 3).join(", ");
    const rest = others.length > 3 ? ` and ${others.length - 3} more` : "";
    result.notes.push(
      others.length === 0 ? detail : `${detail}, through ${shown}${rest}`,
    );
  }
  for (const [user, file] of sources) {
    if (unused.has(user)) continue;
    const node = `pkg:${user}`;
    for (const suite of config.suites) {
      const reached = affectedBy(graph, [node], {
        includeUnknown: false,
        types: suite.types,
        opaque: suite.isNonInput,
      });
      const [wiring] = sorted([...reached].filter(suite.isWiring));
      if (wiring === undefined) continue;
      result.wired.push({
        suite: suite.name,
        file,
        message: `${result.seeds.get(node)}, and ${wiring}, which wires the ${suite.name} suite, loads ${user}`,
      });
    }
  }
  for (const user of sorted(unused.keys())) {
    const [first, ...more] = unused.get(user) ?? [];
    if (!first) continue;
    const own = first.name === user;
    const also =
      more.length === 0
        ? ""
        : ` (and ${more.length} more ${more.length === 1 ? "package" : "packages"} ${user} depends on)`;
    result.reasons.push({
      package: user,
      file: first.file,
      message: own
        ? `${first.detail}${also}, and no test imports it`
        : `${first.detail}, which ${user} depends on${also}, and no test imports ${user}`,
    });
  }
  return result;
}
