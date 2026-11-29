import { posix } from "node:path";

import { type Barrel, parseReExports } from "./barrel.ts";
import { type Host, hostOf, lexHost } from "./host.ts";
import {
  createLexed,
  dialectOf,
  JS,
  type Lexed,
  LexError,
  lexRange,
  openFile,
  TS,
  TSX,
} from "./lex.ts";
import { extractRegex } from "./scan-regex.ts";
import {
  type ImportRef,
  QUERY,
  type Scan,
  UNDECLARED_READS,
} from "./syntax.ts";

// invariant: the lexer (`lex.ts`, `host.ts`) falls back to the regex
// extractor (`scan-regex.ts`) for a file it can't lex cleanly, and
// anything neither can read is reported as unknown, never dropped.

// Any other file is a leaf: its source is never read.
export const SCANNED: RegExp = /\.(?:svelte|vue|astro|html|[cm]?[jt]sx?)$/;

// invariant: a format comes from the file's name alone, and two files with
// the same content and format extract the same.
export type Format = Host | "ts" | "tsx" | "js";

export function formatOf(path: string): Format {
  const host = hostOf(path);
  if (host) return host;
  const dialect = dialectOf(path);
  if (dialect === TSX) return "tsx";
  return dialect === JS ? "js" : "ts";
}

// invariant: only what content and format alone determine, since the scan
// cache stores it; `finish` adds what depends on the path.
export type Extraction = Omit<Scan, "globs"> & {
  // `import.meta.glob` patterns as written, relative to the file.
  globs: string[];
  // Every `goto()` argument; `scan` keeps them only when asked.
  gotos: string[];
  // The re-exports, for a script made only of them.
  barrel?: Barrel;
};

export function extract(format: Format, source: string): Extraction {
  const lexed = createLexed();
  let extraction: Extraction;
  try {
    openFile(source, lexed);
    if (isHost(format)) lexHost(source, lexed, format);
    else lexRange(0, source.length, DIALECTS[format]);
    extraction = fromLexed(lexed);
  } catch (error) {
    // Anything else is a lexer bug (or a stack overflow on absurd nesting):
    // the regex extractor is still sound, so it reads the file instead.
    const fallback =
      error instanceof LexError
        ? error.message
        : `lexer error: ${String(error)}`;
    extraction = { ...extractRegex(source, format === "html"), fallback };
  }
  if (!isHost(format)) {
    const barrel = parseReExports(source);
    if (barrel) extraction.barrel = barrel;
  }
  return detach(extraction);
}

// The string literals in a file's code, and its templates' static parts,
// or `undefined` for a file the lexer can't read.
export function stringsOf(
  format: Format,
  source: string,
): string[] | undefined {
  const lexed = createLexed();
  const strings: string[] = [];
  lexed.strings = strings;
  try {
    openFile(source, lexed);
    if (isHost(format)) lexHost(source, lexed, format);
    else lexRange(0, source.length, DIALECTS[format]);
  } catch {
    return undefined;
  }
  return strings;
}

// A copy of `text` that shares no memory with the string it was sliced
// from. V8 and JavaScriptCore keep a whole source alive for any slice of
// it, so without this a plan that reads every file holds every file's text
// until the graph is gone. A parsed string is always new; cheaper tricks
// (`(" " + text).slice(1)`) still share it on JavaScriptCore.
function own(text: string): string {
  const copy: unknown = JSON.parse(JSON.stringify(text));
  return typeof copy === "string" ? copy : text;
}

function detach(extraction: Extraction): Extraction {
  const list = (texts: string[]) => texts.map(own);
  const { imports, barrel, fallback } = extraction;
  const detached: Extraction = {
    imports: imports.map(({ specifier, names, type }) => {
      const ref: ImportRef = names
        ? { specifier: own(specifier), names: list(names) }
        : { specifier: own(specifier) };
      if (type) ref.type = true;
      return ref;
    }),
    globs: list(extraction.globs),
    gotos: list(extraction.gotos),
    dependsOn: list(extraction.dependsOn),
    dependsOnEach: list(extraction.dependsOnEach),
    reads: list(extraction.reads),
    lists: list(extraction.lists),
    unknown: extraction.unknown,
  };
  if (fallback !== undefined) detached.fallback = fallback;
  if (barrel) {
    detached.barrel = {
      names: new Map(
        [...barrel.names].map(([name, from]) => [own(name), own(from)]),
      ),
      stars: list(barrel.stars),
    };
  }
  return detached;
}

export function finish(
  path: string,
  extraction: Extraction,
  { gotos = false }: { gotos?: boolean } = {},
): Scan {
  const { globs } = extraction;
  const dir = globs.length > 0 ? posix.dirname(path) : "";
  const result: Scan = {
    imports: extraction.imports,
    globs: globs.map((glob) => posix.join(dir, glob)),
    gotos: gotos ? extraction.gotos : [],
    dependsOn: extraction.dependsOn,
    dependsOnEach: extraction.dependsOnEach,
    reads: extraction.reads,
    lists: extraction.lists,
    unknown: extraction.unknown,
  };
  if (extraction.fallback !== undefined) result.fallback = extraction.fallback;
  return result;
}

export function scan(
  path: string,
  source: string,
  options: { gotos?: boolean } = {},
): Scan {
  return finish(path, extract(formatOf(path), source), options);
}

const DIALECTS = { ts: TS, tsx: TSX, js: JS };
const isHost = (format: Format): format is Host =>
  format !== "ts" && format !== "tsx" && format !== "js";

function fromLexed(lexed: Lexed): Extraction {
  const unknown: string[] = [];
  if (lexed.nonLiteralImport) unknown.push("non-literal dynamic import");
  if (lexed.nonLiteralGlob) unknown.push("non-literal glob import");
  const globs: string[] = [];
  for (const glob of lexed.registry ? [] : lexed.globs) {
    // Negated patterns only narrow the match.
    if (glob.startsWith("!")) continue;
    globs.push(glob.replace(QUERY, ""));
  }
  const declared =
    lexed.dependsOn.length + lexed.reads.length + lexed.lists.length;
  if (lexed.readsDisk && declared === 0) {
    unknown.push(UNDECLARED_READS);
  }
  return {
    imports: lexed.imports,
    globs,
    gotos: lexed.gotos,
    dependsOn: lexed.dependsOn,
    dependsOnEach: lexed.dependsOnEach,
    reads: lexed.reads,
    lists: lexed.lists,
    unknown,
  };
}

const STRING_LITERAL = /^["'`]([^"'`$]*)["'`]$/;
// A template literal that only interpolates after `?` or `#`, so the page
// is still known: `/modal.html?variant=${variant}`.
const STATIC_PATH_TEMPLATE = /^`([^`$?#]*)[?#][^`]*`$/;

// The URL a `goto()` argument names, or `undefined` if it isn't static.
export function gotoUrl(argument: string): string | undefined {
  return (
    STRING_LITERAL.exec(argument)?.[1] ??
    STATIC_PATH_TEMPLATE.exec(argument)?.[1]
  );
}
