// A test runner's report, read for how long each test file took: JUnit
// XML, as bun test, Vitest and jest-junit write it, and Playwright's JSON
// reporter. The format is told by the content, since a CI artifact's name
// says nothing.
import { realpathSync } from "node:fs";
import { posix } from "node:path";

type ReportFormat = "junit" | "playwright";

// How a test file's run went, the worst of its cases. `unproven` when the
// report doesn't show it passing: no case ran, or the run broke off.
export type Outcome = "passed" | "unproven" | "flaky" | "failed";

const WORST_LAST: readonly Outcome[] = [
  "passed",
  "unproven",
  "flaky",
  "failed",
];

export function worse(a: Outcome | undefined, b: Outcome): Outcome {
  return a !== undefined && WORST_LAST.indexOf(a) > WORST_LAST.indexOf(b)
    ? a
    : b;
}

export interface ReportDurations {
  format: ReportFormat;
  // Milliseconds per test, by the repository path `toTest` gave.
  durationsMs: Map<string, number>;
  // Milliseconds per test title, by test file, from either format: a
  // sweep test's title names its case, which `record` maps onto the
  // case path the title matches.
  casesMs: Map<string, Map<string, number>>;
  // How each test the report has went, and the titles that passed: a
  // skipped case has a duration too.
  outcomes: Map<string, Outcome>;
  passedCases: Map<string, Set<string>>;
  // What the report names that `toTest` placed nowhere: a path, or a
  // suite's name when it gives no path.
  unmatched: string[];
}

// A path as a report spells it is relative to where its runner ran, so
// only the caller can map it onto a test's repository path.
export type ToTest = (path: string) => string | undefined;

const WINDOWS_DRIVE = /^[A-Za-z]:\//;
const PARENTS = /^(?:\.\.\/)+/;

const toPosix = (path: string) => path.split("\\").join("/");

// A report spells a path relative to where its runner ran, which the job
// that merges reports can't know. So a path is a test as written (a runner
// started at the repository root), or, absolute and under the root,
// relative to it. Otherwise it's the test it's the tail of: the longest
// tail of an absolute path from another checkout (another machine's
// workspace), or the one test that ends with a relative path (a runner
// started in a package's folder). A tail two tests end with places
// neither. The report's own folder says nothing: CI downloads it anywhere.
export function createTestResolver(
  roots: readonly string[],
  tests: readonly string[],
): ToTest {
  const known = new Set(tests);
  const rootPrefixes = [...new Set(roots.map(toPosix))].map(
    (root) => `${root.replace(/\/+$/, "")}/`,
  );
  let byTail: Map<string, string | null> | undefined;
  const tailIndex = () => {
    if (byTail !== undefined) return byTail;
    const index = new Map<string, string | null>();
    for (const test of tests) {
      let at = 0;
      for (;;) {
        const tail = test.slice(at);
        index.set(tail, index.has(tail) ? null : test);
        const slash = test.indexOf("/", at);
        if (slash === -1) break;
        at = slash + 1;
      }
    }
    byTail = index;
    return index;
  };
  return (spelled) => {
    const path = toPosix(spelled);
    if (path.startsWith("/") || WINDOWS_DRIVE.test(path)) {
      const root = rootPrefixes.find((prefix) => path.startsWith(prefix));
      if (root !== undefined) {
        const inside = posix.normalize(path.slice(root.length));
        return known.has(inside) ? inside : undefined;
      }
      for (
        let at = path.indexOf("/");
        at !== -1;
        at = path.indexOf("/", at + 1)
      ) {
        const tail = path.slice(at + 1);
        if (known.has(tail)) return tail;
      }
      return undefined;
    }
    const normal = posix.normalize(path);
    if (known.has(normal)) return normal;
    return tailIndex().get(normal.replace(PARENTS, "")) ?? undefined;
  };
}

// The root as the file system names it, since a report's absolute paths
// come from a runner that resolved links: macOS's /tmp and /var are.
export function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

interface XmlElement {
  name: string;
  attributes: Map<string, string>;
  children: XmlElement[];
}

const TAG = /<([A-Za-z_][\w.:-]*)/y;
const ATTRIBUTE = /\s+([A-Za-z_:][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
const TAG_END = /\s*(\/?)>/y;
const ENTITY = /&(?:#x([\da-fA-F]+)|#(\d+)|(lt|gt|amp|quot|apos));/g;
const NAMED: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

function decode(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(
    ENTITY,
    (
      whole: string,
      hex: string | undefined,
      decimal: string | undefined,
      name: string | undefined,
    ) => {
      if (name !== undefined) return NAMED[name] ?? whole;
      const code =
        hex === undefined
          ? Number.parseInt(decimal ?? "", 10)
          : Number.parseInt(hex, 16);
      return Number.isFinite(code) && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    },
  );
}

// Read past whole, since none holds a duration: the declaration,
// comments, CDATA (where a runner puts a test's output) and a doctype.
const SKIPPED: [string, string][] = [
  ["<?", "?>"],
  ["<!--", "-->"],
  ["<![CDATA[", "]]>"],
  ["<!", ">"],
];

// spec: the subset of XML 1.0 a JUnit report uses: elements, attributes
// in either quote, the five named entities and character references.
// Text is skipped, since a duration is always an attribute. A tag left
// open is an error, since a report cut short (a runner killed while it
// wrote) holds only some of the run.
function parseXml(text: string): XmlElement {
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let at = 0;
  for (;;) {
    const open = text.indexOf("<", at);
    if (open === -1) break;
    const skipped = SKIPPED.find(([start]) => text.startsWith(start, open));
    if (skipped !== undefined) {
      const [start, end] = skipped;
      const close = text.indexOf(end, open + start.length);
      if (close === -1) throw new Error(`a ${start} is never closed`);
      at = close + end.length;
      continue;
    }
    if (text[open + 1] === "/") {
      const close = text.indexOf(">", open);
      const name = text
        .slice(open + 2, close === -1 ? undefined : close)
        .trim();
      const top = stack.pop();
      if (close === -1 || top?.name !== name) {
        throw new Error(
          `</${name.slice(0, 40)}> where ${top ? `</${top.name}>` : "no tag"} belongs`,
        );
      }
      at = close + 1;
      continue;
    }
    TAG.lastIndex = open;
    const tag = TAG.exec(text);
    if (tag === null) throw new Error(`a "<" that starts no tag`);
    const element: XmlElement = {
      name: tag[1] ?? "",
      attributes: new Map(),
      children: [],
    };
    at = TAG.lastIndex;
    for (;;) {
      ATTRIBUTE.lastIndex = at;
      const attribute = ATTRIBUTE.exec(text);
      if (attribute === null) break;
      const [, name = "", double, single] = attribute;
      element.attributes.set(name, decode(double ?? single ?? ""));
      at = ATTRIBUTE.lastIndex;
    }
    TAG_END.lastIndex = at;
    const end = TAG_END.exec(text);
    if (end === null) throw new Error(`<${element.name}> is cut off`);
    at = TAG_END.lastIndex;
    const parent = stack.at(-1);
    if (parent !== undefined) parent.children.push(element);
    else if (root === undefined) root = element;
    else throw new Error(`a second root element, <${element.name}>`);
    if (end[1] !== "/") stack.push(element);
  }
  const unclosed = stack.at(-1);
  if (unclosed !== undefined) {
    throw new Error(`it ends before </${unclosed.name}>`);
  }
  if (root === undefined) throw new Error("it has no element");
  return root;
}

interface Placed {
  element: XmlElement;
  // The test the element is in, when its paths or names place it.
  test: string | undefined;
  // What it names, for one that names no test.
  label: string | undefined;
  children: Placed[];
}

interface Inherited {
  // The `file` of each enclosing suite, the nearest first.
  files: string[];
  // Each enclosing suite's name, the outermost first: Vitest names a file's
  // suite by its path, and jest-junit can (`suiteNameTemplate`).
  names: string[];
}

function firstTest(
  candidates: readonly (string | undefined)[],
  toTest: ToTest,
): string | undefined {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    const test = toTest(candidate);
    if (test !== undefined) return test;
  }
  return undefined;
}

const isJunit = (element: XmlElement) =>
  element.name === "testsuite" ||
  element.name === "testcase" ||
  element.name === "testsuites";

// Each runner says where a test case is in its own way: bun test with
// `file` on every element, Vitest with the path as the file's suite name
// and each case's `classname`, jest-junit with `file` on each case
// (`addFileAttribute`) or the path as the suite name. So a case takes the
// first that names a test; a suite, its own, else the one test all its
// cases are in.
function place(
  element: XmlElement,
  inherited: Inherited,
  toTest: ToTest,
): Placed {
  const file = element.attributes.get("file");
  if (element.name === "testcase") {
    const classname = element.attributes.get("classname");
    return {
      element,
      test: firstTest(
        [file, ...inherited.files, classname, ...inherited.names],
        toTest,
      ),
      label: file ?? inherited.files[0] ?? inherited.names[0] ?? classname,
      children: [],
    };
  }
  const name =
    element.name === "testsuite" ? element.attributes.get("name") : undefined;
  const inner: Inherited = {
    files: file === undefined ? inherited.files : [file, ...inherited.files],
    names: name === undefined ? inherited.names : [...inherited.names, name],
  };
  const children = element.children
    .filter(isJunit)
    .map((child) => place(child, inner, toTest));
  const own = firstTest([file, ...inherited.files, name], toTest);
  const inside = new Set(
    children.flatMap(({ test }) => (test === undefined ? [] : [test])),
  );
  const [only] = inside;
  return {
    element,
    test: own ?? (inside.size === 1 ? only : undefined),
    label: file ?? name,
    children,
  };
}

// spec: JUnit times are seconds, as a decimal.
function secondsAsMs(element: XmlElement): number | undefined {
  const time = element.attributes.get("time");
  if (time === undefined || time.trim() === "") return undefined;
  const seconds = Number(time);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

const FAILED = new Set(["failure", "error"]);
// compat: bun test and Surefire keep the attempts a retry got past.
const FLAKY = new Set([
  "flakyFailure",
  "flakyError",
  "rerunFailure",
  "rerunError",
]);

function outcomeOf(element: XmlElement): Outcome | "skipped" {
  const names = element.children.map(({ name }) => name);
  if (names.some((name) => FAILED.has(name))) return "failed";
  if (names.some((name) => FLAKY.has(name))) return "flaky";
  return names.includes("skipped") ? "skipped" : "passed";
}

const countOf = (element: XmlElement, name: string) =>
  Number(element.attributes.get(name) ?? 0) || 0;

interface Outcomes {
  set: (test: string, outcome: Outcome) => void;
  pass: (test: string, title: string) => void;
  // A failure that belongs to no test the report names.
  unplaced: () => void;
}

// Whether each test's cases passed, and how many failures the cases of
// `placed` account for. A suite that counts more than they do had one in
// no case, such as a hook's, so its test failed; when no test can be
// named, nothing in the report is proven.
//
// compat: bun test reports a file that doesn't parse as a suite with no
// case and no failure, so a test passes only when a case of it did.
function readOutcomes(placed: Placed, into: Outcomes): number {
  const { element, test, children } = placed;
  if (element.name === "testcase") {
    const outcome = outcomeOf(element);
    if (test !== undefined && outcome !== "skipped") {
      into.set(test, outcome);
      const title = element.attributes.get("name");
      if (outcome === "passed" && title) into.pass(test, title);
    }
    return outcome === "failed" ? 1 : 0;
  }
  const inside = children.reduce(
    (sum, child) => sum + readOutcomes(child, into),
    0,
  );
  const counted = countOf(element, "failures") + countOf(element, "errors");
  if (counted <= inside) return inside;
  if (test === undefined) into.unplaced();
  else into.set(test, "failed");
  return counted;
}

// A test's time is its outermost suite's, which counts its hooks and
// setup and, for concurrent cases, the wall time rather than their sum;
// its cases' times add up only where no suite of its gives one. A
// case's own time is recorded either way, since splitting prices cases
// one by one.
function addJunit(
  placed: Placed,
  covered: string | undefined,
  add: (test: string, ms: number) => void,
  addCase: (test: string, title: string, ms: number) => void,
  miss: (label: string) => void,
) {
  const { element, test } = placed;
  if (element.name === "testcase") {
    const ms = secondsAsMs(element);
    const name = element.attributes.get("name");
    if (test === undefined) {
      if (placed.label !== undefined) miss(placed.label);
    } else if (ms !== undefined) {
      if (test !== covered) add(test, ms);
      if (name !== undefined && name !== "") addCase(test, name, ms);
    }
    return;
  }
  const file = element.attributes.get("file");
  if (test === undefined && file !== undefined) miss(file);
  const ms = element.name === "testsuite" ? secondsAsMs(element) : undefined;
  const claims = test !== undefined && test !== covered && ms !== undefined;
  if (claims) add(test, ms);
  for (const child of placed.children) {
    addJunit(child, claims ? test : covered, add, addCase, miss);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

// spec: Playwright's JSON reporter (`JSONReport` in its
// testReporter.d.ts): `suites` per file, each with `specs` and nested
// `suites`; a spec's `file` is relative to `config.rootDir`, and each test
// (one per project) has a result per attempt, `duration` in milliseconds.
// Every attempt counts, since a retry takes its shard's time too.
//
// spec: a test's `status` is its outcome: `expected`, `unexpected`,
// `flaky` or `skipped`. A test the run never got to, or was stopped in, is
// `skipped` too, though its `expectedStatus` isn't.
function playwrightOutcome(test: Record<string, unknown>): Outcome | "skipped" {
  const results = records(test.results);
  if (test.status === "unexpected") return "failed";
  if (test.status === "flaky" || results.length > 1) return "flaky";
  if (test.status === "expected" && results.length === 1) return "passed";
  return test.status === "skipped" && test.expectedStatus === "skipped"
    ? "skipped"
    : "unproven";
}

function addPlaywright(
  report: Record<string, unknown>,
  add: (
    path: string,
    file: string,
    title: string | undefined,
    ms: number,
    outcomes: (Outcome | "skipped")[],
  ) => void,
) {
  const config = report.config;
  const rootDir =
    isRecord(config) && typeof config.rootDir === "string"
      ? config.rootDir
      : undefined;
  const visit = (suite: Record<string, unknown>) => {
    for (const spec of records(suite.specs)) {
      const file =
        typeof spec.file === "string"
          ? spec.file
          : typeof suite.file === "string"
            ? suite.file
            : undefined;
      if (file === undefined) continue;
      let ms = 0;
      for (const test of records(spec.tests)) {
        for (const result of records(test.results)) {
          const duration = result.duration;
          if (
            typeof duration === "number" &&
            Number.isFinite(duration) &&
            duration >= 0
          ) {
            ms += duration;
          }
        }
      }
      const title = typeof spec.title === "string" ? spec.title : undefined;
      add(
        rootDir === undefined ? file : posix.join(rootDir, file),
        file,
        title,
        ms,
        records(spec.tests).map(playwrightOutcome),
      );
    }
    for (const inner of records(suite.suites)) visit(inner);
  };
  for (const suite of records(report.suites)) visit(suite);
}

const BOM = /^﻿/;

// Throws an Error that says why the text is no report it reads, since a
// caller names the file.
export function parseReport(text: string, toTest: ToTest): ReportDurations {
  const start = text.replace(BOM, "").trimStart();
  const durationsMs = new Map<string, number>();
  const casesMs = new Map<string, Map<string, number>>();
  const outcomes = new Map<string, Outcome>();
  const passedCases = new Map<string, Set<string>>();
  const setOutcome = (test: string, outcome: Outcome) =>
    outcomes.set(test, worse(outcomes.get(test), outcome));
  const passCase = (test: string, title: string) => {
    const titles = passedCases.get(test) ?? new Set<string>();
    passedCases.set(test, titles);
    titles.add(title);
  };
  const distrust = () => {
    for (const test of outcomes.keys()) setOutcome(test, "unproven");
  };
  const unmatched = new Set<string>();
  const add = (test: string, ms: number) =>
    durationsMs.set(test, (durationsMs.get(test) ?? 0) + ms);
  const addCase = (test: string, title: string, ms: number) => {
    const byTitle = casesMs.get(test) ?? new Map<string, number>();
    casesMs.set(test, byTitle);
    byTitle.set(title, (byTitle.get(title) ?? 0) + ms);
  };
  if (start.startsWith("<")) {
    const root = parseXml(start);
    if (root.name !== "testsuites" && root.name !== "testsuite") {
      throw new Error(`XML, but not JUnit: its root is <${root.name}>`);
    }
    const placed = place(root, { files: [], names: [] }, toTest);
    addJunit(placed, undefined, add, addCase, (label) => unmatched.add(label));
    let unplaced = false;
    readOutcomes(placed, {
      set: setOutcome,
      pass: passCase,
      unplaced: () => {
        unplaced = true;
      },
    });
    if (unplaced) distrust();
    return {
      format: "junit",
      durationsMs,
      casesMs,
      outcomes,
      passedCases,
      unmatched: [...unmatched],
    };
  }
  if (start.startsWith("{")) {
    let report: unknown;
    try {
      report = JSON.parse(start);
    } catch (error) {
      throw new Error(
        `not JSON: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!isRecord(report) || !Array.isArray(report.suites)) {
      throw new Error("JSON, but not Playwright's report: it has no suites");
    }
    addPlaywright(report, (path, file, title, ms, ran) => {
      const test = toTest(path);
      if (test === undefined) unmatched.add(file);
      else {
        add(test, ms);
        if (title !== undefined && title !== "") addCase(test, title, ms);
        for (const outcome of ran)
          if (outcome !== "skipped") setOutcome(test, outcome);
        if (title && ran.length > 0 && ran.every((one) => one === "passed"))
          passCase(test, title);
      }
    });
    // An error outside any test, such as a file that didn't load.
    if (records(report.errors).length > 0) distrust();
    return {
      format: "playwright",
      durationsMs,
      casesMs,
      outcomes,
      passedCases,
      unmatched: [...unmatched],
    };
  }
  throw new Error("neither JUnit XML nor Playwright's JSON report");
}
