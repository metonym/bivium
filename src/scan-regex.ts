import { posix } from "node:path";

import {
  captured,
  DEPENDS_ON,
  GLOB_REGISTRY,
  LIST_SEPARATOR,
  LISTS,
  namedBindings,
  QUERY,
  READS,
  RELATIVE,
  type Scan,
  UNDECLARED_READS,
  URL_REF,
} from "./syntax.ts";

// The regex extractor, ported from carbon-components-svelte's selector. It
// reads every pattern anywhere in the text, comments and strings included,
// so it over-approximates; the lexer (`lex.ts`) falls back to it for a
// file it can't lex cleanly, and so never drops an edge this keeps.

const COMMENTS = /\/\/.*$|\/\*[\s\S]*?\*\//gm;
const QUOTED = /["']([^"']+)["']/g;

// `>` starts a statement too, so a one-line
// `<script>import …</script>` matches.
const STATIC_IMPORT =
  /(?:^|[\n;>])\s*(?:import|export)\s+(?:type\s+)?([^;"'`]*?)\s*from\s*["']([^"'\n]+)["']/g;
const SIDE_EFFECT_IMPORT = /(?:^|[\n;>])\s*import\s*["']([^"'\n]+)["']/g;
const CALL_WITH_LITERAL =
  /\b(?:import(?:\.(?:source|defer))?|require|vi\.(?:mock|doMock|unmock|importActual|importMock))\(\s*(["'`])([^"'`$\n]+)\1\s*[,)]/g;
const NON_LITERAL_CALL =
  /(?<![.\w])(?:import(?:\.(?:source|defer))?|require)\(\s*(?!["'`])[^)\s]/;
const TEMPLATE_CALL =
  /(?<![.\w])(?:import(?:\.(?:source|defer))?|require|vi\.(?:mock|doMock|unmock|importActual|importMock))\(\s*`[^`]*\$\{/;
// Only one level of nested generics (`glob<Record<string, string>>(…)`):
// a deeper one doesn't match, so the glob counts as non-literal.
const GLOB_CALL =
  /\bimport\.meta\.glob(?:<(?:[^<>]|<[^<>]*>)*>)?\(\s*(\[[^\]]*\]|["'][^"']*["'])/g;
const GLOB_CALL_ANY = /\bimport\.meta\.glob[<(]/g;
const GOTO = /\.goto\(\s*([^,)]*)/g;
const HTML_REF =
  /<(?:script|link|iframe)\b[^>]*\b(?:src|href)=["']([^"']+)["']/g;
const READS_DISK =
  /\b(?:from|import|require|importActual)\s*\(?\s*["'](?:node:)?(?:fs|fs\/promises|child_process)["']|\bBun\.(?:file|Glob|spawn)/;

export function scanRegex(
  path: string,
  source: string,
  { gotos = false }: { gotos?: boolean } = {},
): Scan {
  const result = extractRegex(source, path.endsWith(".html"));
  const dir = posix.dirname(path);
  result.globs = result.globs.map((glob) => posix.join(dir, glob));
  if (!gotos) result.gotos = [];
  return result;
}

// Path-free, since the scan cache stores what it returns: globs stay
// relative to the file, and every `goto()` argument is kept.
export function extractRegex(source: string, html: boolean): Scan {
  const result: Scan = {
    imports: [],
    globs: [],
    gotos: [],
    dependsOn: [],
    dependsOnEach: [],
    reads: [],
    lists: [],
    unknown: [],
  };

  if (html) {
    for (const match of source.matchAll(HTML_REF)) {
      const ref = captured(match, 1);
      if (!URL_REF.test(ref)) {
        result.imports.push({
          specifier: RELATIVE.test(ref) ? ref : `./${ref}`,
        });
      }
    }
  }

  for (const match of source.matchAll(STATIC_IMPORT)) {
    const specifier = captured(match, 2);
    const names = namedBindings(captured(match, 1).replace(COMMENTS, ""));
    result.imports.push(names ? { specifier, names } : { specifier });
  }
  for (const match of source.matchAll(SIDE_EFFECT_IMPORT)) {
    result.imports.push({ specifier: captured(match, 1) });
  }
  // Each pattern below needs a literal substring; `includes` skips the
  // regex for the files that lack it.
  const calls =
    source.includes("import(") ||
    source.includes("import.source(") ||
    source.includes("import.defer(") ||
    source.includes("require(") ||
    source.includes("vi.");
  for (const match of calls ? source.matchAll(CALL_WITH_LITERAL) : []) {
    result.imports.push({ specifier: captured(match, 2) });
  }
  if (calls && (NON_LITERAL_CALL.test(source) || TEMPLATE_CALL.test(source))) {
    result.unknown.push("non-literal dynamic import");
  }

  const globbing = source.includes("import.meta.glob");
  const globs = globbing ? [...source.matchAll(GLOB_CALL)] : [];
  if (globbing && globs.length !== [...source.matchAll(GLOB_CALL_ANY)].length) {
    result.unknown.push("non-literal glob import");
  }
  for (const call of GLOB_REGISTRY.test(source) ? [] : globs) {
    for (const quoted of captured(call, 1).matchAll(QUOTED)) {
      const glob = captured(quoted, 1);
      // Negated patterns only narrow the match.
      if (glob.startsWith("!")) continue;
      result.globs.push(glob.replace(QUERY, ""));
    }
  }

  if (source.includes(".goto(")) {
    for (const match of source.matchAll(GOTO)) {
      result.gotos.push(captured(match, 1).trim());
    }
  }

  for (const match of source.includes("@depends-on")
    ? source.matchAll(DEPENDS_ON)
    : []) {
    const globs = captured(match, 2).split(LIST_SEPARATOR).filter(Boolean);
    result.dependsOn.push(...globs);
    if (match[1] !== undefined) result.dependsOnEach.push(...globs);
  }
  result.reads = [
    ...(source.includes("@reads") ? source.matchAll(READS) : []),
  ].flatMap((match) =>
    captured(match, 1).split(LIST_SEPARATOR).filter(Boolean),
  );
  result.lists = [
    ...(source.includes("@lists") ? source.matchAll(LISTS) : []),
  ].flatMap((match) =>
    captured(match, 1).split(LIST_SEPARATOR).filter(Boolean),
  );
  const disk =
    source.includes("fs") ||
    source.includes("child_process") ||
    source.includes("Bun.");
  if (
    disk &&
    READS_DISK.test(source) &&
    result.dependsOn.length + result.reads.length + result.lists.length === 0
  ) {
    result.unknown.push(UNDECLARED_READS);
  }

  return result;
}
