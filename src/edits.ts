import type { Hunk } from "./git.ts";
import { type Graph, importersOf, type Seals } from "./graph.ts";
import { lexHost } from "./host.ts";
import {
  createLexed,
  type Dialect,
  dialectOf,
  lexRange,
  openFile,
  type Spans,
  TS,
} from "./lex.ts";
import type { Resolver } from "./resolve.ts";
import type { Extraction } from "./scan.ts";

// invariant: an edit is read here only to narrow what a changed file
// seeds, and anything it can't prove harmless stays a change to the
// whole file. Two edits narrow:
//
// - comments only: the code, without the comments, is the same token for
//   token, line breaks between tokens included. No import can observe it,
//   only a reader of the text.
// - added exports only: the file gains `export const`, `let` or `var`
//   declarations whose values are literals, and nothing else changes.
//   Loading it runs no new call, so only a file that imports one of the
//   new names, or the module whole, can observe it.

// Only these two edits narrow: any other is a change to the whole file.
type Edit =
  { kind: "comments" } | { kind: "exports"; names: readonly string[] };

// What a suite can observe of the edit: one that runs code, and one that
// checks types. JSDoc is a type in JavaScript, so for a types suite a
// comment is code.
export interface ScriptEdit {
  runtime?: Edit;
  types?: Edit;
}

// Comments a tool reads, so an edit to one is an edit to code: bivium's
// own annotations, bundler and minifier hints, JSX and TypeScript pragmas,
// test environments, coverage hints, Svelte's warning filter, legal
// comments a build keeps, and source maps.
const PRAGMA =
  /@(?:depends-on|reads|lists|glob-registry|vite-ignore|jsx|ts-|flow|noflow|bun|license|preserve|vitest-environment|jest-environment|ngInject)|webpack[A-Z]|turbopack[A-Z]|[#@]__[A-Z_]+__|(?:istanbul|c8|v8) ignore|svelte-ignore|sourceURL=|sourceMappingURL=|^\/\*!|^\/\/\/\s*</;

// A line a comment could hold, or a blank one: an edit that touches any
// other line can't be to comments alone.
function mayBeComment(line: string): boolean {
  const text = line.trim();
  return (
    text === "" ||
    text.startsWith("*") ||
    text.includes("//") ||
    text.includes("/*") ||
    text.includes("*/")
  );
}

// Whether an edit with these hunks may narrow: each hunk only adds lines,
// as added exports do, or only removes and adds lines a comment could
// hold. It only ever rejects, so it saves reading and lexing a file
// whose edit can't narrow.
export function mayNarrow(
  path: string,
  hunks: readonly Hunk[] | undefined,
): boolean {
  if (!hunks || hunks.length === 0) return false;
  // A component declares no exports this way, so only comments narrow.
  const adds = !path.endsWith(".svelte");
  return hunks.every(
    (hunk) =>
      (adds && hunk.oldCount === 0) ||
      (hunk.removed.every(mayBeComment) && hunk.added.every(mayBeComment)),
  );
}

const LINES = /[^\n]*\n|[^\n]+$/g;

// The base version of `head`, with its zero-context hunks undone, or
// `undefined` when the lines they added aren't where they say: the file
// changed since the diff.
export function baseOf(
  head: string,
  hunks: readonly Hunk[],
): string | undefined {
  const lines = head.match(LINES) ?? [];
  const ended = (texts: string[], open: boolean) =>
    texts.map((text, i) =>
      open && i === texts.length - 1 ? text : `${text}\n`,
    );
  for (let h = hunks.length - 1; h >= 0; h--) {
    const hunk = hunks[h];
    if (!hunk) return undefined;
    const { removed, added, oldCount, newCount, newStart } = hunk;
    if (removed.length !== oldCount || added.length !== newCount) {
      return undefined;
    }
    const at = newCount === 0 ? newStart : newStart - 1;
    const now = ended(added, hunk.addedOpen);
    for (let i = 0; i < now.length; i++) {
      if (lines[at + i] !== now[i]) return undefined;
    }
    lines.splice(at, newCount, ...ended(removed, hunk.removedOpen));
  }
  return lines.join("");
}

// Only these scripts: Vue, Astro and HTML edits are never narrowed.
const EDITABLE = /\.(?:svelte|[cm]?[jt]sx?)$/;

export function isEditable(path: string): boolean {
  return EDITABLE.test(path);
}

function spansOf(
  source: string,
  host: boolean,
  dialect: Dialect,
): Spans | undefined {
  const sink = createLexed();
  const spans: Spans = { comments: [], scripts: [], literals: [] };
  sink.spans = spans;
  try {
    openFile(source, sink);
    if (host) lexHost(source, sink, "svelte");
    else lexRange(0, source.length, dialect);
  } catch {
    // The lexer can't read it, so no edit to it narrows.
    return undefined;
  }
  return spans;
}

function rangesOf(flat: readonly number[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    ranges.push([flat[i] ?? 0, flat[i + 1] ?? 0]);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

const SPACE = /[\t\n\v\f\r ]/g;

function isSpace(c: number) {
  return c === 32 || (c >= 9 && c <= 13);
}

const LINE_END = /[\n\r\u2028\u2029]/;

// The source with each run of space and comments between two tokens of a
// script made one line break if it holds one, else one space if it holds
// a comment, and nothing at the script's ends. A pragma is a token, and
// a run that's text (in a template, a JSX element, or after a string's
// `\`) or holds only spaces stays as it is, as does markup. Two sources
// with the same code are then the same tokens, with the same line breaks
// between them.
function codeOf(source: string, spans: Spans): string {
  const kept = rangesOf(spans.literals);
  const dropped: [number, number][] = [];
  for (const range of rangesOf(spans.comments)) {
    if (PRAGMA.test(source.slice(range[0], range[1]))) kept.push(range);
    else dropped.push(range);
  }
  kept.sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  let k = 0;
  let d = 0;
  for (const [start, stop] of rangesOf(spans.scripts)) {
    let i = start;
    while (i < stop) {
      while (k < kept.length && (kept[k]?.[1] ?? 0) <= i) k++;
      while (d < dropped.length && (dropped[d]?.[0] ?? 0) < i) d++;
      const range = kept[k];
      if (range && range[0] <= i) {
        i = range[1];
        continue;
      }
      // perf[plan at scale (5,883 files, 350 changed)]: the next space
      // comes from a regex, not a loop per character: 18.3 to 5.8 ms for
      // the 350 edits of the bench's largest plan.
      const limit = range ? Math.min(range[0], stop) : stop;
      SPACE.lastIndex = i;
      const space = SPACE.exec(source)?.index ?? limit;
      const run = Math.min(space, dropped[d]?.[0] ?? limit, limit);
      if (run === limit) {
        i = limit;
        continue;
      }
      let j = run;
      let lineBreak = false;
      let comment = false;
      for (;;) {
        const note = dropped[d];
        if (note && note[0] === j) {
          comment = true;
          lineBreak ||= LINE_END.test(source.slice(j, note[1]));
          j = note[1];
          d++;
          continue;
        }
        const c = source.charCodeAt(j);
        if (j >= stop || !isSpace(c)) break;
        lineBreak ||= c === 10 || c === 13;
        j++;
      }
      const edge = run === start || j === stop;
      const continued = source.charCodeAt(run - 1) === 92;
      if (!continued && (lineBreak || comment)) {
        out += source.slice(at, run);
        if (!edge) out += lineBreak ? "\n" : " ";
        at = j;
      }
      i = j;
    }
  }
  return out + source.slice(at);
}

const SCRIPTS = /<script\b[\s\S]*?<\/script\s*>/gi;

// The text outside a component's scripts, which an edit to comments
// can't change.
function markupOf(source: string, { scripts }: Spans): string {
  let out = "";
  let at = 0;
  for (const [start, stop] of rangesOf(scripts)) {
    out += source.slice(at, start);
    at = stop;
  }
  return out + source.slice(at);
}

// Statement words after which a new statement can't begin: the base's
// next statement continues the one before the insertion.
const CONTINUES = new Set([
  "as",
  "catch",
  "else",
  "finally",
  "in",
  "instanceof",
  "of",
  "satisfies",
  "while",
]);

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const WORD_START = /[A-Za-z_$]/;
const WORD_PART = /[\w$]/;

// Words that can't name a binding in a module, which is strict code.
const RESERVED = new Set([
  "arguments",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

// Values a literal may name: none can be shadowed at the top level of a
// module without the word appearing in it.
const LITERAL_WORDS = new Set([
  "Infinity",
  "NaN",
  "false",
  "null",
  "true",
  "undefined",
]);

interface Token {
  kind: "word" | "number" | "string" | "punct";
  text: string;
}

// A number as a module may spell one, but a BigInt, since mixing one
// with another number throws.
const NUMBER =
  /^(?:0[xX][\da-fA-F]+(?:_[\da-fA-F]+)*|0[oO][0-7]+(?:_[0-7]+)*|0[bB][01]+(?:_[01]+)*|(?:0|[1-9]\d*(?:_\d+)*)(?:\.(?:\d+(?:_\d+)*)?)?(?:[eE][+-]?\d+(?:_\d+)*)?|\.\d+(?:_\d+)*(?:[eE][+-]?\d+(?:_\d+)*)?)$/;
const NUMBER_TOKEN = /(?:[eE][+-]|[\w.])*/y;
const HEX = /[\da-fA-F]/;
const PUNCT = "=;,:[]{}()+-*/%!~|<>.";
// Doubled, these are other tokens (`++`, `--`, `**`, `==`), so they
// can't be read as two.
const DOUBLED = "+-*=";

// Index after the escape at `i`, or -1 for one a module rejects, since
// it would fail to load: an octal escape, `\8`, `\9`, a malformed `\x`
// or `\u`.
function escapeEnd(text: string, i: number): number {
  const c = text[i + 1];
  if (c === undefined) return -1;
  if (c >= "1" && c <= "9") return -1;
  if (c === "0") return /\d/.test(text[i + 2] ?? "") ? -1 : i + 2;
  if (c === "x") {
    return HEX.test(text[i + 2] ?? "") && HEX.test(text[i + 3] ?? "")
      ? i + 4
      : -1;
  }
  if (c === "u") {
    if (text[i + 2] === "{") {
      const close = text.indexOf("}", i + 3);
      const digits = text.slice(i + 3, close);
      return close !== -1 &&
        /^[\da-fA-F]{1,6}$/.test(digits) &&
        Number.parseInt(digits, 16) <= 0x10ffff
        ? close + 1
        : -1;
    }
    for (let k = 2; k < 6; k++) {
      if (!HEX.test(text[i + k] ?? "")) return -1;
    }
    return i + 6;
  }
  if (c === "\r" && text[i + 2] === "\n") return i + 3;
  return i + 2;
}

// The index after the string or template at `i`, or -1 for one that
// interpolates, breaks a line it can't, or holds an escape a module
// won't load.
function quotedEnd(text: string, i: number): number {
  const quote = text.charAt(i);
  let j = i + 1;
  for (;;) {
    const c = text.charAt(j);
    if (c === "") return -1;
    if (c === quote) return j + 1;
    if (c === "\\") {
      j = escapeEnd(text, j);
      if (j === -1) return -1;
      continue;
    }
    const opens =
      quote === "`"
        ? c === "$" && text[j + 1] === "{"
        : c === "\n" || c === "\r";
    if (opens) return -1;
    j++;
  }
}

// The tokens of an inserted block, or `undefined` for anything outside the
// small language a literal declaration needs: no regex, no `${`, no
// character past ASCII outside a string.
function tokensOf(text: string): Token[] | undefined {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    const code = text.charCodeAt(i);
    if (code === 32 || (code >= 9 && code <= 13)) {
      i++;
    } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const block = text[i + 1] === "*";
      const end = block ? text.indexOf("*/", i + 2) : text.indexOf("\n", i);
      if (block && end === -1) return undefined;
      const stop = end === -1 ? text.length : end + (block ? 2 : 0);
      if (PRAGMA.test(text.slice(i, stop))) return undefined;
      i = stop;
    } else if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < text.length && WORD_PART.test(text.charAt(j))) j++;
      tokens.push({ kind: "word", text: text.slice(i, j) });
      i = j;
    } else if (
      (c >= "0" && c <= "9") ||
      (c === "." && /\d/.test(text[i + 1] ?? ""))
    ) {
      NUMBER_TOKEN.lastIndex = i;
      NUMBER_TOKEN.exec(text);
      const number = text.slice(i, NUMBER_TOKEN.lastIndex);
      if (!NUMBER.test(number)) return undefined;
      tokens.push({ kind: "number", text: number });
      i = NUMBER_TOKEN.lastIndex;
    } else if (c === '"' || c === "'" || c === "`") {
      const j = quotedEnd(text, i);
      if (j === -1) return undefined;
      tokens.push({ kind: "string", text: text.slice(i, j) });
      i = j;
    } else if (PUNCT.includes(c)) {
      const next = text[i + 1];
      if (
        (DOUBLED.includes(c) && next === c) ||
        (c === "=" && next === ">") ||
        (c === ">" && next === "=")
      ) {
        return undefined;
      }
      tokens.push({ kind: "punct", text: c });
      i++;
    } else {
      return undefined;
    }
  }
  return tokens;
}

// A recursive-descent reader of `export const|let|var` declarations whose
// values are literals: numbers, strings, templates without `${`, the
// literal words, and arrays and objects of them, joined by arithmetic and
// unary operators. No name is read, nothing is called, and nothing can
// throw. TypeScript adds simple type annotations and `as const`. Every
// method returns `undefined` on anything else.
function declaredNames(
  tokens: readonly Token[],
  typescript: boolean,
): string[] | undefined {
  let k = 0;
  const peek = (offset = 0) => tokens[k + offset];
  const is = (text: string, offset = 0) => peek(offset)?.text === text;

  const typeArguments = (): boolean => {
    k++;
    for (;;) {
      if (!type()) return false;
      if (!is(",")) break;
      k++;
    }
    if (!is(">")) return false;
    k++;
    return true;
  };

  const type = (): boolean => {
    if (is("|")) k++;
    for (;;) {
      const token = peek();
      if (!token) return false;
      if (token.kind === "word") {
        k++;
        while (is(".") && peek(1)?.kind === "word") k += 2;
        if (is("<") && !typeArguments()) return false;
      } else if (token.kind === "number" || token.kind === "string") {
        k++;
      } else {
        return false;
      }
      while (is("[") && is("]", 1)) k += 2;
      if (!is("|")) return true;
      k++;
    }
  };

  const operand = (): boolean => {
    while (is("-") || is("+") || is("!") || is("~")) k++;
    const token = peek();
    if (!token) return false;
    if (token.kind === "number" || token.kind === "string") {
      k++;
      return true;
    }
    if (token.kind === "word") {
      if (!LITERAL_WORDS.has(token.text)) return false;
      k++;
      return true;
    }
    if (token.text === "(") {
      k++;
      if (!expression() || !is(")")) return false;
      k++;
      return true;
    }
    if (token.text === "[") {
      k++;
      while (!is("]")) {
        if (!expression()) return false;
        if (is(",")) k++;
        else if (!is("]")) return false;
      }
      k++;
      return true;
    }
    if (token.text === "{") {
      k++;
      while (!is("}")) {
        const key = peek();
        if (!key || key.kind === "punct" || !is(":", 1)) return false;
        // A second `__proto__` is a syntax error, and one sets a prototype.
        if (key.text === "__proto__" || key.text.slice(1, -1) === "__proto__") {
          return false;
        }
        k += 2;
        if (!expression()) return false;
        if (is(",")) k++;
        else if (!is("}")) return false;
      }
      k++;
      return true;
    }
    return false;
  };

  const expression = (): boolean => {
    if (!operand()) return false;
    while (is("+") || is("-") || is("*") || is("/") || is("%")) {
      k++;
      if (!operand()) return false;
    }
    return true;
  };

  const names: string[] = [];
  while (k < tokens.length) {
    if (!is("export")) return undefined;
    const keyword = peek(1)?.text;
    if (keyword !== "const" && keyword !== "let" && keyword !== "var") {
      return undefined;
    }
    k += 2;
    for (;;) {
      const name = peek();
      if (
        !name ||
        name.kind !== "word" ||
        !IDENTIFIER.test(name.text) ||
        RESERVED.has(name.text) ||
        names.includes(name.text)
      ) {
        return undefined;
      }
      names.push(name.text);
      k++;
      if (typescript && is(":")) {
        k++;
        if (!type()) return undefined;
      }
      if (is("=")) {
        k++;
        if (!expression()) return undefined;
        if (typescript && is("as") && is("const", 1)) k += 2;
      } else if (keyword === "const") {
        return undefined;
      }
      if (is(",")) {
        k++;
        continue;
      }
      if (!is(";")) return undefined;
      k++;
      break;
    }
  }
  return names.length > 0 ? names : undefined;
}

// Past spaces and comments, since only code ends a statement.
function lastCode(text: string, { comments }: Spans): string {
  let i = text.length - 1;
  let c = comments.length - 2;
  for (;;) {
    while (i >= 0 && /\s/.test(text.charAt(i))) i--;
    while (c >= 0 && (comments[c] ?? 0) > i) c -= 2;
    if (c >= 0 && (comments[c + 1] ?? 0) - 1 === i) {
      i = (comments[c] ?? 0) - 1;
      c -= 2;
      continue;
    }
    return text.charAt(i);
  }
}

// The first word of code in `text`, past spaces and comments: `""` at the
// end, `undefined` if what comes first isn't a word.
function firstWord(text: string, { comments }: Spans): string | undefined {
  let i = 0;
  let c = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text.charAt(i))) i++;
    while (c < comments.length && (comments[c] ?? 0) < i) c += 2;
    if (comments[c] === i) {
      i = comments[c + 1] ?? text.length;
      continue;
    }
    break;
  }
  if (i === text.length) return "";
  const match = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 64));
  return match?.[0];
}

function hasWord(text: string, word: string): boolean {
  for (
    let at = text.indexOf(word);
    at !== -1;
    at = text.indexOf(word, at + 1)
  ) {
    if (
      !WORD_PART.test(text.charAt(at - 1)) &&
      !WORD_PART.test(text.charAt(at + word.length))
    ) {
      return true;
    }
  }
  return false;
}

// The names `head` adds to `base`, only when all it adds is one block of
// whole lines of literal declarations, between two top-level statements,
// and none of the names appears in `source`, the base as written: a name
// it spells may be a global the new binding would shadow.
function addedExports(
  base: string,
  head: string,
  dialect: Dialect,
  source: string,
): string[] | undefined {
  if (head.length <= base.length) return undefined;
  const before = base.split("\n");
  const after = head.split("\n");
  let prefix = 0;
  while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  if (prefix + suffix !== before.length) return undefined;
  const block = after.slice(prefix, after.length - suffix).join("\n");
  const above = before.slice(0, prefix).join("\n");
  const below = before.slice(prefix).join("\n");
  const aboveSpans = spansOf(above, false, dialect);
  const belowSpans = spansOf(below, false, dialect);
  if (!aboveSpans || !belowSpans || !spansOf(block, false, dialect)) {
    return undefined;
  }
  const end = lastCode(above, aboveSpans);
  if (end !== "" && end !== ";" && end !== "}") return undefined;
  const next = firstWord(below, belowSpans);
  if (next === undefined || CONTINUES.has(next)) return undefined;
  const tokens = tokensOf(block);
  const names = tokens && declaredNames(tokens, !dialect.jsx || dialect.tsx);
  if (!names || names.some((name) => hasWord(source, name))) return undefined;
  return names;
}

// What a changed script's edit can reach, from its text at the base and
// now: empty unless it's one only some dependents can observe.
export function scriptEdit(
  path: string,
  base: string,
  head: string,
): ScriptEdit {
  const host = path.endsWith(".svelte");
  // perf[plan at scale (5,883 files, 350 changed)]: a component whose
  // markup changed is the usual edit, and a regex finds it before either
  // version is lexed (1.8 against 4.6 ms for 300 such edits). It only
  // ever rejects.
  if (host && base.replace(SCRIPTS, "") !== head.replace(SCRIPTS, "")) {
    return {};
  }
  const dialect = host ? TS : dialectOf(path);
  const baseSpans = spansOf(base, host, dialect);
  const headSpans = spansOf(head, host, dialect);
  if (!baseSpans || !headSpans) return {};
  if (host && markupOf(base, baseSpans) !== markupOf(head, headSpans)) {
    return {};
  }
  const edit: ScriptEdit = {};
  const baseCode = codeOf(base, baseSpans);
  const headCode = codeOf(head, headSpans);
  if (baseCode === headCode) {
    edit.runtime = { kind: "comments" };
    return edit;
  }
  // Markup and module scripts aside, a component declares no exports.
  if (host) return edit;
  const names = addedExports(baseCode, headCode, dialect, base);
  if (names) edit.runtime = { kind: "exports", names };
  const typed = addedExports(base, head, dialect, base);
  if (typed) edit.types = { kind: "exports", names: typed };
  return edit;
}

// The dependents of `file` that can observe `edit`. One whose edge to it
// no import spells (a setup file, a page, or a file the scanner doesn't
// read) can observe any edit, and so can one that imports it with a query
// (`?raw`). For added exports, so can a barrel name a new name binds, and
// an import of one of the names or of the whole module: a namespace, a
// default, a side effect, `export *`, `require()`, a dynamic `import()` or
// a `vi.mock()`. Only those imports are resolved, since the rest can't
// make a file an observer.
function observersOf(
  graph: Graph,
  file: string,
  edit: Edit,
  extractions: ReadonlyMap<string, Extraction>,
  resolvesTo: (importer: string, specifier: string) => boolean,
): Set<string> {
  const names = edit.kind === "exports" ? edit.names : [];
  const observers = new Set<string>();
  for (const importer of importersOf(graph, file)) {
    const hash = importer.lastIndexOf("#");
    if (hash !== -1) {
      if (names.includes(importer.slice(hash + 1))) observers.add(importer);
      continue;
    }
    const deps = graph.get(importer);
    const extraction = extractions.get(importer);
    const observes =
      !extraction ||
      deps?.setup?.has(file) === true ||
      deps?.pages?.has(file) === true ||
      extraction.imports.some(
        (ref) =>
          (ref.specifier.includes("?") ||
            (edit.kind === "exports" &&
              (ref.names === undefined ||
                ref.names.some((name) => names.includes(name))))) &&
          resolvesTo(importer, ref.specifier),
      );
    if (observes) observers.add(importer);
  }
  return observers;
}

// The seal each edited file puts on the walk, for a suite with each
// `types` setting: only the dependents that can observe its edit. The
// resolver is made only once an import needs resolving.
export function sealsOf(
  graph: Graph,
  edits: ReadonlyMap<string, ScriptEdit>,
  extractions: ReadonlyMap<string, Extraction>,
  createResolver: () => Resolver,
): Seals {
  let resolve: Resolver | undefined;
  const runtime = new Map<string, Set<string>>();
  const typed = new Map<string, Set<string>>();
  for (const [file, edit] of edits) {
    const resolvesTo = (importer: string, specifier: string) => {
      resolve ??= createResolver();
      const resolved = resolve(importer, specifier);
      return (
        resolved !== undefined &&
        "files" in resolved &&
        resolved.files.includes(file)
      );
    };
    if (edit.runtime) {
      runtime.set(
        file,
        observersOf(graph, file, edit.runtime, extractions, resolvesTo),
      );
    }
    if (edit.types) {
      typed.set(
        file,
        observersOf(graph, file, edit.types, extractions, resolvesTo),
      );
    }
  }
  return { runtime, types: typed };
}
