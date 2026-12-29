const GLOB_LITERAL = /[.+^${}()|[\]\\]/g;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;
const DIGIT = /[0-9]/;
const CAPTURE_REFERENCE = /\$(\d+)/g;

interface Compiled {
  source: string;
  // How many wildcards (`*`, `**`, `?`, `{…}`) the glob has.
  wildcards: number;
}

// Paired first, since a brace with no partner matches itself.
function bracePairs(glob: string): Set<number> {
  const open: number[] = [];
  const pairs = new Set<number>();
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "[") i = readClass(glob, i)?.end ?? i;
    else if (char === "{") open.push(i);
    const start = char === "}" ? open.pop() : undefined;
    if (start !== undefined) pairs.add(start).add(i);
  }
  return pairs;
}

// With `capture`, each wildcard is a group, numbered by where it starts.
// With `captures`, `$1`, `$2`… are what those groups matched, literally;
// one that matched nothing (inside an alternative not taken) matches
// anything, so a reference can only widen.
function compile(
  glob: string,
  {
    capture = false,
    captures,
  }: { capture?: boolean; captures?: readonly (string | undefined)[] } = {},
): Compiled {
  const pairs = bracePairs(glob);
  let source = "";
  let wildcards = 0;
  let depth = 0;
  const group = (body: string) => {
    wildcards++;
    return capture ? `(${body})` : body;
  };
  for (let i = 0; i < glob.length; i++) {
    const char = glob.charAt(i);
    if (captures && char === "$" && DIGIT.test(glob[i + 1] ?? "")) {
      let end = i + 1;
      while (DIGIT.test(glob[end] ?? "")) end++;
      const text = captures[Number(glob.slice(i + 1, end)) - 1];
      source += text === undefined ? ".*" : text.replace(REGEX_SPECIAL, "\\$&");
      i = end - 1;
    } else if (char === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      source += group(slash ? "(?:.*/)?" : ".*");
      i += slash ? 2 : 1;
    } else if (char === "*") source += group("[^/]*");
    else if (char === "?") source += group("[^/]");
    else if (char === "{" && pairs.has(i)) {
      wildcards++;
      depth++;
      source += capture ? "(" : "(?:";
    } else if (char === "}" && pairs.has(i)) {
      depth--;
      source += ")";
    } else if (char === "," && depth > 0) source += "|";
    else if (char === "[") {
      const klass = readClass(glob, i);
      if (klass === undefined) source += "\\[";
      else {
        source += group(klass.source);
        i = klass.end;
      }
    } else source += char.replace(GLOB_LITERAL, "\\$&");
  }
  return { source: `^${source}$`, wildcards };
}

// A `[...]` class at `start`: ranges, lists, `[!...]` negation. A
// negated class never matches `/`, as `?` does not. Undefined when
// the class is unterminated, empty, or a range runs backwards, so
// the `[` reads as a literal, as it always has.
function readClass(
  glob: string,
  start: number,
): { source: string; end: number } | undefined {
  let at = start + 1;
  const negated = glob[at] === "!";
  if (negated) at++;
  const membersStart = at;
  // A `]` first among the members is one of them, not the end.
  if (glob[at] === "]") at++;
  while (at < glob.length && glob[at] !== "]") at++;
  if (at >= glob.length) return undefined;
  const raw = glob.slice(membersStart, at);
  if (raw === "") return undefined;
  let body = "";
  for (let p = 0; p < raw.length; p++) {
    const member = raw[p] ?? "";
    if (member === "-" && p > 0 && p < raw.length - 1) {
      const before = raw[p - 1] ?? "";
      const after = raw[p + 1] ?? "";
      if (before > after) return undefined;
      body += "-";
    } else if (
      member === "\\" ||
      member === "]" ||
      member === "[" ||
      member === "^" ||
      (member === "-" && (p === 0 || p === raw.length - 1))
    ) {
      body += `\\${member}`;
    } else body += member;
  }
  return { source: negated ? `[^${body}/]` : `[${body}]`, end: at };
}

// Only `**`, `*`, `?`, `{a,b}` and `[...]` are wildcards; any other
// character matches itself, a comma outside braces, a brace with no
// partner and an unterminated `[` included.
export function globToRegExp(glob: string): RegExp {
  return new RegExp(compile(glob).source);
}

// invariant: `compile` escapes every literal, so what comes before the
// first bare special character is the whole path when nothing follows it,
// and otherwise holds the directories every match is under.
const LITERAL_START = /^\^((?:\\.|[^\\.*+?()[\]{}|^$])*)(\$$)?/;

export function literalPrefix({ source }: RegExp): string {
  const [, start = "", whole] = LITERAL_START.exec(source) ?? [];
  // Every escape goes, since `RegExp.source` also spells a slash `\/`.
  const text = start.replace(/\\(.)/g, "$1");
  return whole === undefined ? text.slice(0, text.lastIndexOf("/") + 1) : text;
}

// A config key: each wildcard captures what it matched, so `$1`… in its
// values can refer back to it. `**/` captures its trailing slash.
export function captureGlob(glob: string): {
  pattern: RegExp;
  wildcards: number;
} {
  const { source, wildcards } = compile(glob, { capture: true });
  return { pattern: new RegExp(source), wildcards };
}

export function captureReferences(glob: string): number[] {
  return [...glob.matchAll(CAPTURE_REFERENCE)].map((match) => Number(match[1]));
}

export function expandGlob(
  glob: string,
  captures: readonly (string | undefined)[],
): RegExp {
  return new RegExp(compile(glob, { captures }).source);
}

export type Matcher = (path: string) => boolean;

// An empty or missing list matches nothing, never everything.
export function matcher(globs: string | readonly string[] = []): Matcher {
  const list = typeof globs === "string" ? [globs] : globs;
  if (list.length === 0) return () => false;
  const res = list.map(globToRegExp);
  return (path) => res.some((re) => re.test(path));
}
