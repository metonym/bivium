// A barrel is a module made only of re-exports. A named import from one
// binds to `barrel#Name`, which depends on the one file that exports the
// name, instead of on every file the barrel re-exports.

export interface Barrel {
  // Exported name → specifier it's re-exported from.
  names: Map<string, string>;
  // `export * from` specifiers: their names are unknown here.
  stars: string[];
}

const COMMENTS = /\/\/.*$|\/\*[\s\S]*?\*\//gm;
const AS = /\s+as\s+/;
const TYPE_PREFIX = /^type\s+/;
const NAMED_EXPORT =
  /export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']\s*;?/g;
const STAR_EXPORT =
  /export\s+(?:type\s+)?\*(?:\s+as\s+([\w$]+))?\s+from\s*["']([^"']+)["']\s*;?/g;
const BARREL_FILE = /\.[cm]?[jt]sx?$/;
const ONLY_SEPARATORS = /^[\s;]*$/;
// A barrel's first statement, after any comments, must be an export:
// most modules fail this test before the full parse runs. The comments
// and space before it are matched on their own, by a regex that can't
// fail: as one regex that failed at a later `const`, it tried every way
// to split them, which doubled with each blank line and hung on a long
// license header.
const LEADING_TRIVIA = /(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y;
const EXPORT_KEYWORD = /export\b/y;

function startsWithExport(source: string): boolean {
  LEADING_TRIVIA.lastIndex = 0;
  LEADING_TRIVIA.test(source);
  EXPORT_KEYWORD.lastIndex = LEADING_TRIVIA.lastIndex;
  return EXPORT_KEYWORD.test(source);
}

export function parseBarrel(path: string, source: string): Barrel | undefined {
  return BARREL_FILE.test(path) ? parseReExports(source) : undefined;
}

// Only for a caller that already knows the file is a script:
// it skips `parseBarrel`'s extension test.
export function parseReExports(source: string): Barrel | undefined {
  if (!startsWithExport(source)) return undefined;
  const code = source.replace(COMMENTS, "");
  const barrel: Barrel = { names: new Map(), stars: [] };
  let rest = code.replace(NAMED_EXPORT, (_, list: string, from: string) => {
    for (const part of list.split(",")) {
      const name = part.trim().replace(TYPE_PREFIX, "").split(AS).pop();
      if (name) barrel.names.set(name, from);
    }
    return "";
  });
  rest = rest.replace(
    STAR_EXPORT,
    (_, name: string | undefined, from: string) => {
      if (name) barrel.names.set(name, from);
      else barrel.stars.push(from);
      return "";
    },
  );
  if (barrel.names.size + barrel.stars.length === 0) return undefined;
  return ONLY_SEPARATORS.test(rest) ? barrel : undefined;
}
