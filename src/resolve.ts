import { builtinModules } from "node:module";
import { posix } from "node:path";

import type { ResolvedConfig } from "./config.ts";
import { QUERY, RELATIVE } from "./syntax.ts";
import type { TsConfigs, TsPaths } from "./tsconfig.ts";

export interface PackageJson {
  name?: string;
  exports?: unknown;
  // Subpath imports: `#name` or `#pattern/*` → targets, as `exports`
  // spells them.
  imports?: Record<string, unknown>;
  main?: string;
  sideEffects?: boolean | string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

// The fields the resolver reads, each kept only when it has the type the
// resolver expects: a malformed field reads as absent.
export function toPackageJson(value: unknown): PackageJson {
  if (!isRecord(value)) return {};
  const json: PackageJson = {};
  if (typeof value.name === "string") json.name = value.name;
  // compat: Node reads a null `exports` as none.
  if (value.exports !== undefined && value.exports !== null) {
    json.exports = value.exports;
  }
  if (isRecord(value.imports)) json.imports = value.imports;
  if (typeof value.main === "string") json.main = value.main;
  const { sideEffects } = value;
  if (
    typeof sideEffects === "boolean" ||
    (Array.isArray(sideEffects) &&
      sideEffects.every((glob) => typeof glob === "string"))
  ) {
    json.sideEffects = sideEffects;
  }
  for (const field of DEP_FIELDS) {
    const deps = value[field];
    if (isStringRecord(deps)) json[field] = deps;
  }
  return json;
}

// invariant: keyed by the package's directory, and the root's is `.`,
// which `owner` takes as above every file.
export type Packages = Map<string, PackageJson>;

// Files a specifier can load (a union: every condition, every extension
// that exists), an external `pkg:<name>` node, or `undefined` when it
// can't be resolved at all.
type Resolution = { files: string[] } | { pkg: string } | undefined;

export type Resolver = (from: string, specifier: string) => Resolution;

interface Scope {
  owning: [string, PackageJson] | undefined;
  ts: TsPaths | undefined;
  // The package names `owning` can import.
  declared: Set<string>;
  // Bare specifier → its resolution, for every file in the scope.
  resolved: Map<string, Resolution>;
}

interface Directory {
  dir: string;
  // Relative specifier → its resolution, for every file in `dir`.
  relative: Map<string, Resolution>;
  scope: Scope;
}

const BUILTINS = new Set(builtinModules);
const RUNTIME_BUILTIN = /^(?:node:|bun(?:$|:))/;
const JS_EXTENSION = /\.(?:js|jsx|mjs|cjs)$/;
// compat: TypeScript resolves an emitted JavaScript name to its sources in
// this order: `./x.js` may be `x.ts`, `x.tsx` or `x.d.ts`.
const TS_SOURCES: Record<string, readonly string[]> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx", ".ts", ".d.ts"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"],
};
const NODE_PREFIX = /^node:/;
const INVALID_IMPORT_TARGET = /^[./#]/;
// compat: SvelteKit replaces `%sveltekit.assets%` in `app.html` with the
// assets directory. The scanner reads `href="%sveltekit.assets%/x"` as a
// relative reference, so it arrives with a `./`.
const SVELTEKIT_ASSETS = "./%sveltekit.assets%/";
const INDEX = "/index";
const TRAILING_SLASH = /(.)\/+$/;
const SVELTE_CONFIGS = ["js", "mjs", "cjs", "ts", "mts"].map(
  (ext) => `svelte.config.${ext}`,
);
export const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  // `split` always returns at least one part.
  return specifier.startsWith("@")
    ? parts.slice(0, 2).join("/")
    : (parts[0] ?? "");
}

function builtin(specifier: string): string | undefined {
  if (RUNTIME_BUILTIN.test(specifier)) {
    const name = specifier.replace(NODE_PREFIX, "");
    return specifier.startsWith("bun")
      ? specifier
      : `node:${name.split("/")[0]}`;
  }
  const name = specifier.split("/")[0] ?? "";
  return BUILTINS.has(specifier) || BUILTINS.has(name)
    ? `node:${name}`
    : undefined;
}

function targets(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) targets(item, out);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value)) targets(item, out);
  }
  return out;
}

// spec: Node reads a bare `exports` target, or a conditions object with no
// key that starts with `.`, as the `.` subpath.
function subpathMap(exports: unknown): Record<string, unknown> | undefined {
  if (typeof exports === "string" || Array.isArray(exports)) {
    return { ".": exports };
  }
  if (!isRecord(exports)) return undefined;
  const bySubpath = Object.keys(exports).some((key) => key.startsWith("."));
  return bySubpath ? exports : { ".": exports };
}

// The targets `map` (`exports` by subpath, or `imports`) gives `subpath`,
// with Node's key matching: an exact key, else the `*` pattern with the
// longest prefix.
function mapTargets(
  map: Record<string, unknown>,
  subpath: string,
): string[] | undefined {
  if (subpath in map && !subpath.includes("*")) return targets(map[subpath]);
  let best: { key: string; match: string } | undefined;
  for (const key of Object.keys(map)) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      subpath.length >= key.length - 1 &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      (!best ||
        prefix.length > best.key.indexOf("*") ||
        (prefix.length === best.key.indexOf("*") &&
          key.length > best.key.length))
    ) {
      best = {
        key,
        match: subpath.slice(prefix.length, subpath.length - suffix.length),
      };
    }
  }
  if (!best) return undefined;
  const { match } = best;
  return targets(map[best.key]).map((target) => target.replaceAll("*", match));
}

// `subpath` must be `.` or `./x`, as `exports` keys spell it.
function exportTargets(
  exports: unknown,
  subpath: string,
): string[] | undefined {
  const map = subpathMap(exports);
  return map && mapTargets(map, subpath);
}

// Deepest first, so the first directory that contains a file owns it.
function byDepth(packages: Packages): [string, PackageJson][] {
  return [...packages].sort(([a], [b]) => b.length - a.length);
}

export function owner(
  packages: Packages,
  file: string,
): [string, PackageJson] | undefined {
  return byDepth(packages).find(
    ([dir]) => dir === "." || file.startsWith(`${dir}/`),
  );
}

// The path an alias maps `specifier` to, or `undefined` if its key doesn't
// match. A doubled slash is one, as bundlers and TypeScript read it.
export function aliasPath(
  [key, target]: readonly [string, string],
  specifier: string,
): string | undefined {
  if (specifier !== key && !specifier.startsWith(`${key}/`)) return undefined;
  const rest = specifier.slice(key.length + 1);
  if (target === ".") return posix.normalize(rest || ".");
  return posix.normalize(rest ? `${target}/${rest}` : target);
}

export function createResolver({
  files,
  config,
  packages,
  tsconfigs = new Map(),
}: {
  files: ReadonlySet<string>;
  config: ResolvedConfig;
  packages: Packages;
  tsconfigs?: TsConfigs | undefined;
}): Resolver {
  const generated = (path: string) =>
    config.generated.some(({ pattern }) => pattern.test(path));
  const { extensions } = config;
  const exists = (path: string) => files.has(path);
  // `base` → the files `base + extension`, in extension order: a probe
  // looks its bases up instead of building every candidate name. A file
  // can only end with the extensions whose last `.` segment is as long as
  // its own.
  const suffixed = new Map<string, [number, string][]>();
  // A directory → its `index` files, so a probe needn't build `base/index`.
  const indexes = new Map<string, [number, string][]>();
  const byTail: number[][] = [];
  const undotted: number[] = [];
  for (const [i, ext] of extensions.entries()) {
    const dot = ext.lastIndexOf(".");
    if (dot === -1) undotted.push(i);
    else {
      const list = byTail[ext.length - dot];
      if (list) list.push(i);
      else byTail[ext.length - dot] = [i];
    }
  }
  const addSuffixed = (i: number, file: string) => {
    const ext = extensions[i];
    if (ext === undefined) {
      throw new Error(`bivium: resolve: no extension at index ${i}.`);
    }
    if (!file.endsWith(ext)) return;
    const base = file.slice(0, file.length - ext.length);
    const list = suffixed.get(base);
    if (list) list.push([i, file]);
    else {
      const created: [number, string][] = [[i, file]];
      suffixed.set(base, created);
      if (base === "index") indexes.set(".", created);
      else if (base.endsWith(INDEX)) {
        indexes.set(base.slice(0, -INDEX.length), created);
      }
    }
  };
  for (const file of files) {
    const dot = file.lastIndexOf(".");
    if (dot !== -1) {
      for (const i of byTail[file.length - dot] ?? []) addSuffixed(i, file);
    }
    for (const i of undotted) addSuffixed(i, file);
  }
  for (const list of suffixed.values()) {
    if (list.length > 1) list.sort(([a], [b]) => a - b);
  }
  const deepestFirst = byDepth(packages);
  const local = new Map<string, string>();
  for (const [dir, json] of deepestFirst) {
    if (json.name && !local.has(json.name)) local.set(json.name, dir);
  }
  const declaredIn = (dir: string): Set<string> => {
    const names = new Set<string>();
    for (const [pkgDir, json] of deepestFirst) {
      if (pkgDir !== "." && dir !== pkgDir && !dir.startsWith(`${pkgDir}/`))
        continue;
      for (const field of DEP_FIELDS) {
        for (const name of Object.keys(json[field] ?? {})) names.add(name);
      }
    }
    return names;
  };

  const tsSources = (path: string): string[] => {
    const js = JS_EXTENSION.exec(path);
    if (!js) return [];
    const stem = path.slice(0, js.index);
    return (TS_SOURCES[js[0]] ?? [])
      .map((ext) => stem + ext)
      .filter((file) => generated(file) || exists(file));
  };

  // An exact path (an `exports` or `imports` target): itself, else its
  // TypeScript sources.
  const exact = (path: string): string[] =>
    generated(path) || exists(path) ? [path] : tsSources(path);

  // Apart from `probe`, because a `main` of `.` would send it round forever.
  const entry = (dir: string, main: string): string[] => {
    const base = posix.join(dir, main).replace(TRAILING_SLASH, "$1");
    if (generated(base)) return [base];
    const found = exists(base) ? [base] : [];
    for (const [, file] of suffixed.get(base) ?? []) found.push(file);
    if (found.length === 0) found.push(...tsSources(base));
    for (const [, file] of indexes.get(base) ?? []) found.push(file);
    return found;
  };

  // Every file `base` can mean: itself, with an extension, or an index.
  // `guess` is a lookup the user didn't map (a bare name under `baseUrl`),
  // which a generated file git doesn't list can't answer.
  const probe = (base: string, guess = false): string[] => {
    if (generated(base)) return [base];
    const found: string[] = [];
    if (exists(base)) found.push(base);
    for (const [, file] of suffixed.get(base) ?? []) found.push(file);
    if (found.length === 0) found.push(...tsSources(base));
    // Node loads a directory's `main`, and its index only when there's none;
    // both are kept, as a `main` that's a build's output isn't listed.
    const main = packages.get(base)?.main;
    if (main !== undefined) found.push(...entry(base, main));
    for (const [, file] of indexes.get(base) ?? []) {
      if (!found.includes(file)) found.push(file);
    }
    if (found.length === 0 && !guess && config.generated.length > 0) {
      // A generated file git doesn't list (a build's output directory, an
      // ignored `.velite/`) is a file `edges` names with an extension or as
      // an index.
      for (const ext of extensions) {
        if (generated(base + ext)) found.push(base + ext);
      }
      for (const ext of extensions) {
        if (generated(`${base}/index${ext}`)) found.push(`${base}/index${ext}`);
      }
    }
    return found;
  };

  // invariant: of where it is, a bare specifier's resolution reads only the
  // owning package and the nearest `tsconfig.json`, so every directory under
  // the same two shares one scope and its resolutions.
  const tsDeepestFirst = [...tsconfigs].sort(([a], [b]) => b.length - a.length);
  const scopes = new Map<string, Scope>();
  const scopeOf = (from: string): Scope => {
    const contains = ([dir]: [string, unknown]) =>
      dir === "." || from.startsWith(`${dir}/`);
    const pkg = deepestFirst.findIndex(contains);
    const ts = tsDeepestFirst.findIndex(contains);
    const key = `${pkg} ${ts}`;
    let scope = scopes.get(key);
    if (!scope) {
      const owning = pkg === -1 ? undefined : deepestFirst[pkg];
      scope = {
        owning,
        ts: ts === -1 ? undefined : tsDeepestFirst[ts]?.[1],
        declared: declaredIn(owning?.[0] ?? "."),
        resolved: new Map(),
      };
      scopes.set(key, scope);
    }
    return scope;
  };

  const svelteKitRoot = (dir: string): string => {
    for (let at = dir; ; at = posix.dirname(at)) {
      if (at === "." || packages.has(at)) return at;
      if (SVELTE_CONFIGS.some((name) => exists(`${at}/${name}`))) return at;
    }
  };

  const inPackage = (dir: string, path: string) =>
    dir === "." ? path : posix.join(dir, path);

  const resolveLocal = (dir: string, json: PackageJson, subpath: string) => {
    if (json.exports !== undefined) {
      const list = exportTargets(json.exports, subpath);
      return [
        ...new Set(
          (list ?? []).flatMap((target) =>
            exact(inPackage(dir, posix.normalize(target))),
          ),
        ),
      ];
    }
    if (subpath === ".") {
      const main = posix.normalize(json.main ?? "index");
      return probe(inPackage(dir, main).replace(TRAILING_SLASH, "$1"));
    }
    return probe(inPackage(dir, subpath.slice(2)));
  };

  // `#name` through the owning package's `imports`: every condition's
  // target, like `exports`. A `./` target is an exact path in the package; a
  // package target resolves as a bare specifier would, and one that can't
  // makes the whole specifier unknown.
  const resolveImport = (scope: Scope, bare: string): Resolution => {
    const { owning } = scope;
    const imports = owning?.[1].imports;
    const list = owning && imports && mapTargets(imports, bare);
    if (!list) return;
    const found: string[] = [];
    let pkg: string | undefined;
    for (const target of list) {
      if (target.startsWith("./")) {
        for (const path of exact(
          inPackage(owning[0], posix.normalize(target)),
        )) {
          if (!found.includes(path)) found.push(path);
        }
        continue;
      }
      // Node rejects any other relative, absolute or `#` target.
      if (INVALID_IMPORT_TARGET.test(target)) continue;
      const specifier = target.replace(QUERY, "");
      const resolved =
        specifier === "" ? undefined : resolveBare(scope, specifier);
      if (resolved === undefined) return;
      if ("pkg" in resolved) pkg ??= resolved.pkg;
      else {
        for (const file of resolved.files) {
          if (!found.includes(file)) found.push(file);
        }
      }
    }
    // A `pkg:` node is a leaf no change reaches: the files are the edges.
    if (found.length > 0) return { files: found };
    return pkg === undefined ? undefined : { pkg };
  };

  const resolveRelative = (fromDir: string, bare: string): Resolution => {
    if (bare.startsWith(SVELTEKIT_ASSETS)) {
      // compat: SvelteKit's default `kit.files.assets` is `static/` in the
      // project; a config that moves it isn't read.
      const rest = bare.slice(SVELTEKIT_ASSETS.length);
      const found = probe(posix.join(svelteKitRoot(fromDir), "static", rest));
      return found.length > 0 ? { files: found } : undefined;
    }
    // "./" and "../" name a directory with a trailing slash, which join
    // keeps, so its index would be looked up as "dir//index".
    const found = probe(
      posix.join(fromDir, bare).replace(TRAILING_SLASH, "$1"),
    );
    return found.length > 0 ? { files: found } : undefined;
  };

  const resolveBare = (scope: Scope, bare: string): Resolution => {
    for (const alias of config.alias) {
      const path = aliasPath(alias, bare);
      if (path === undefined) continue;
      const found = probe(path);
      if (found.length > 0) return { files: found };
    }
    const { ts } = scope;
    const mapped = ts && mapTargets(ts.paths, bare);
    if (mapped) {
      // TypeScript takes only the first target that exists, but keeping
      // every one never misses the one it takes.
      const found = [
        ...new Set(mapped.flatMap((path) => probe(posix.normalize(path)))),
      ];
      if (found.length > 0) return { files: found };
    }
    if (bare.startsWith("#")) return resolveImport(scope, bare);
    const name = packageName(bare);
    // TypeScript and bundlers look under `baseUrl` before a package, and
    // Node knows only the package, so a name both have keeps both.
    const under =
      ts?.baseUrl === undefined
        ? []
        : probe(posix.join(ts.baseUrl, bare), true);
    const dir = local.get(name);
    if (dir !== undefined) {
      const subpath = `.${bare.slice(name.length)}`;
      const own = resolveLocal(dir, packages.get(dir) ?? {}, subpath);
      const found = [...new Set([...under, ...own])];
      return found.length > 0 ? { files: found } : undefined;
    }
    if (under.length > 0) return { files: under };
    const node = builtin(bare);
    if (node) return { pkg: node };
    if (scope.declared.has(name) || config.external.has(name)) {
      return { pkg: name };
    }
    return;
  };

  // invariant: a relative specifier resolves the same from every file in a
  // directory, and any other from every file in a scope, so each is memoized
  // there; a file's imports resolve one after another, so the last
  // directory is kept.
  const dirs = new Map<string, Directory>();
  const directoryOf = (from: string): Directory => {
    const dir = posix.dirname(from);
    let found = dirs.get(dir);
    if (!found) {
      found = { dir, relative: new Map(), scope: scopeOf(from) };
      dirs.set(dir, found);
    }
    return found;
  };
  let lastFrom: string | undefined;
  let last: Directory | undefined;
  return (from, specifier) => {
    if (from !== lastFrom || !last) {
      lastFrom = from;
      last = directoryOf(from);
    }
    const { dir, relative, scope } = last;
    // A subpath import's leading `#` isn't a hash.
    const hash = specifier.startsWith("#") ? "#" : "";
    // A page's root-absolute URL resolves from the folder it's served
    // from, which bivium can't know: the page's own folder, as Vite's
    // index.html, or the nearest folder above it that has the file.
    if (from.endsWith(".html") && /^\/(?!\/)/.test(specifier)) {
      if (relative.has(specifier)) return relative.get(specifier);
      const path = `.${specifier.replace(QUERY, "")}`;
      let resolved: Resolution;
      for (let at = dir; resolved === undefined; at = posix.dirname(at)) {
        resolved = resolveRelative(at, path);
        if (at === "." || at === "" || at === "/") break;
      }
      relative.set(specifier, resolved);
      return resolved;
    }
    const isRelative = RELATIVE.test(specifier);
    const memo = isRelative ? relative : scope.resolved;
    if (memo.has(specifier)) return memo.get(specifier);
    const bare = hash + specifier.slice(hash.length).replace(QUERY, "");
    let resolved: Resolution;
    if (bare !== "" && bare !== "#") {
      resolved = isRelative
        ? resolveRelative(dir, bare)
        : resolveBare(scope, bare);
    }
    memo.set(specifier, resolved);
    return resolved;
  };
}
