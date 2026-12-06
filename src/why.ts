import { mapLimit } from "./bounded.ts";
import { fixFor } from "./check.ts";
import type { Computed } from "./compute.ts";
import type { PathMap, ResolvedConfig, ResolvedSuite } from "./config.ts";
import { BiviumError } from "./errors.ts";
import { READS_IN_FLIGHT } from "./git.ts";
import { globToRegExp } from "./glob.ts";
import {
  affectedBy,
  gotoPage,
  type Via,
  type WalkOptions,
  walksByTypes,
} from "./graph.ts";
import {
  annotationLine,
  callLine,
  causesOf,
  fileOf,
  gotoLine,
  lineText,
  sourceOf,
  specifierLine,
  textLine,
} from "./locate.ts";
import { createResolver, type Resolver } from "./resolve.ts";
import { extract, finish, formatOf, SCANNED } from "./scan.ts";
import { sorted } from "./sorted.ts";
import { type Paint, PLAIN, plural } from "./terminal.ts";

// invariant: `node` depends on the next link's node, so a chain's links
// run from the test toward the change.
interface Link {
  node: string;
  kind: Via["kind"];
  // `file:line` where the edge is spelled, when it can be found, and the
  // line itself.
  at?: string;
  text?: string;
}

interface Cause {
  cause: string;
  at?: string;
  text?: string;
  fix: string;
}

interface Chain {
  links: Link[];
  // The node the chain ends at, and why it seeds the walk.
  root: string;
  cause: string;
  // For a test that depends on everything: why, and where.
  unknown: Cause[];
}

type Explanation =
  | { kind: "full"; suite: string; reasons: string[] }
  | {
      kind: "unselected";
      suite: string;
      from?: string;
      changed: number;
      // For a given file: how many tests of each suite its chains reach,
      // and one of them, from this suite if it can be.
      reaches?: Record<string, number>;
      example?: string;
      // The suite's non-input a chain would reach the test through, where
      // the walk stops.
      nonInput?: string;
    }
  | ({
      kind: "chain";
      suite: string;
      test: string;
      // The other changes whose chains reach the test, and with `all`, their
      // chains. Empty for a given file, and for a test that depends on
      // every change.
      more: string[];
      others: Chain[];
    } & Chain);

interface Context {
  root: string;
  config: ResolvedConfig;
  computed: Computed;
  resolve: Resolver;
}

const CONFIG_EDGES = "edges in the config";
const CONFIG_SETUP = "setup in the config";
// These kinds come from the config, so no line of the file spells them.
const CONFIGURED: Partial<Record<Via["kind"], string>> = {
  edges: CONFIG_EDGES,
  setup: CONFIG_SETUP,
};
const CONFIG_READS = "reads in the config";

async function edgeAt(
  context: Context,
  node: string,
  via: Via,
): Promise<{ at?: string; text?: string }> {
  const spelled = CONFIGURED[via.kind];
  if (spelled !== undefined) return { at: spelled };
  if (via.kind === "unknown") return {};
  const file = fileOf(node);
  const source = SCANNED.test(file)
    ? await sourceOf(context.root, file)
    : undefined;
  // Whether a config `reads` entry gives `node` this edge: a file that
  // can't hold a comment, or a reader whose own `@reads` doesn't name it.
  const configured = (maps: PathMap[]) =>
    maps.some((map) => map.targets(node)?.some((re) => re.test(via.from)));
  if (via.kind === "reads" && configured(context.config.reads)) {
    const declared =
      source !== undefined &&
      extract(formatOf(file), source).reads.some((glob) =>
        globToRegExp(glob).test(via.from),
      );
    if (!declared) return { at: CONFIG_READS };
  }
  if (source === undefined) return {};
  const line = edgeLine(context, node, via, source);
  return line === undefined
    ? {}
    : { at: `${file}:${line}`, text: lineText(source, line) };
}

function edgeLine(
  { config, resolve }: Context,
  node: string,
  via: Via,
  source: string,
): number | undefined {
  const file = fileOf(node);
  const extraction = extract(formatOf(file), source);
  const matches = (glob: string) => globToRegExp(glob).test(via.from);
  if (
    via.kind === "reads" ||
    via.kind === "depends-on" ||
    via.kind === "lists"
  ) {
    const tag = `@${via.kind}`;
    const globs = {
      reads: extraction.reads,
      "depends-on": extraction.dependsOn,
      lists: extraction.lists,
    }[via.kind];
    const glob = globs.find(matches);
    return (
      (glob === undefined ? undefined : annotationLine(source, tag, glob)) ??
      textLine(source, tag)
    );
  }
  if (via.kind === "glob") {
    const relative = finish(file, extraction).globs;
    const glob = extraction.globs[relative.findIndex(matches)];
    return (
      (glob === undefined ? undefined : specifierLine(source, glob)) ??
      callLine(source, "import.meta.glob")
    );
  }
  const target = fileOf(via.from);
  if (via.kind === "goto") {
    const argument = extraction.gotos.find((candidate) =>
      gotoPage(config, file, candidate)?.includes(target),
    );
    return gotoLine(source, argument, target);
  }
  const loads = (specifier: string) => {
    const resolved = resolve(file, specifier);
    return (
      resolved !== undefined &&
      "files" in resolved &&
      resolved.files.includes(target)
    );
  };
  if (via.kind === "export") {
    const barrel = extraction.barrel;
    if (!barrel) return undefined;
    // The name's own re-export first; failing that, any other, since one
    // with side effects runs on any import from the barrel.
    const own = barrel.names.get(node.slice(node.indexOf("#") + 1));
    const specifier = [
      ...(own === undefined ? [] : [own]),
      ...barrel.names.values(),
      ...barrel.stars,
    ].find(loads);
    return specifier === undefined
      ? undefined
      : specifierLine(source, specifier);
  }
  const imported = extraction.imports.find(({ specifier }) => loads(specifier));
  return imported === undefined
    ? undefined
    : specifierLine(source, imported.specifier);
}

function rootCause(
  computed: Computed,
  rootNode: string,
  from: string | undefined,
) {
  if (from !== undefined) return "given";
  if (computed.changed.includes(rootNode)) return "changed";
  const bumped = computed.plan.packageCauses.get(rootNode);
  if (bumped !== undefined) return bumped;
  const setting = computed.plan.settingCauses.get(rootNode);
  if (setting !== undefined) return setting;
  if (computed.barrelNames.includes(rootNode)) return "barrel name moved";
  for (const { narrower, result } of computed.narrowed) {
    if ("seeds" in result && result.seeds.includes(rootNode)) {
      return `seeded by the ${narrower.name} narrower`;
    }
  }
  return "changed";
}

type Walk = { seeds: string[]; quiet?: string[] } & Pick<
  WalkOptions,
  "layout" | "opaque" | "types" | "sealed"
>;

// The walks `planTests` ran for the suite, rebuilt: a change to how it
// walks must change this too. Without `cut`, they go on through the
// suite's non-inputs, to find where a chain stops.
function walks(
  computed: Computed,
  { name, types, isNonInput }: ResolvedSuite,
  from: string | undefined,
  cut: boolean,
): Walk[] {
  const { plan, graph } = computed;
  const stop = cut ? { opaque: isNonInput } : {};
  if (from !== undefined) return [{ seeds: [from], types, ...stop }];
  const { quiet, layout } = plan;
  const sealed = types ? plan.sealed.types : plan.sealed.runtime;
  const narrowings = plan.narrowings.get(name);
  if (!narrowings) {
    return [{ seeds: plan.seeds, quiet, layout, types, sealed, ...stop }];
  }
  const matched = new Set(narrowings.flatMap((narrowing) => narrowing.matched));
  return [
    {
      seeds: plan.seeds.filter((seed) => !matched.has(seed)),
      quiet,
      layout,
      types,
      sealed,
      ...stop,
    },
    ...narrowings.map((narrowing) => {
      const { opaque } = narrowing.narrower;
      return {
        seeds: [...narrowing.matched, ...narrowing.seeds].filter(
          (seed) => graph.has(seed) || computed.changed.includes(seed),
        ),
        opaque: cut
          ? (node: string) => opaque(node) || isNonInput(node)
          : opaque,
        layout,
        types,
      };
    }),
  ];
}

// The first of the suite's non-inputs, from the change's end, on the
// shortest chain that would reach `test` if the walk went on through them.
function nonInputOn(
  computed: Computed,
  suite: ResolvedSuite,
  from: string | undefined,
  test: string,
): string | undefined {
  const found = shortestChain(
    computed,
    walks(computed, suite, from, false),
    test,
  );
  if (!found) return undefined;
  const nodes = [found.root, ...found.edges.map(([node]) => node).reverse()];
  return nodes.find(suite.isNonInput);
}

// A file with unknown dependencies ends the chain, since it depends on
// every change, whichever one the walk started from.
function shortestChain(
  computed: Computed,
  candidates: Walk[],
  test: string,
): { edges: [string, Via][]; root: string } | undefined {
  for (const { seeds, ...options } of candidates) {
    const parents = new Map<string, Via>();
    const reached = affectedBy(computed.graph, seeds, { ...options, parents });
    if (!reached.has(test)) continue;
    const edges: [string, Via][] = [];
    let node = test;
    for (let via = parents.get(node); via; via = parents.get(node)) {
      edges.push([node, via]);
      node = via.from;
      if (via.kind === "unknown") break;
    }
    return { edges, root: node };
  }
  return undefined;
}

// The seeds other than `except` whose walk alone reaches `test`. A walk
// from several seeds reaches what the walks from each reach, so this is
// every change that would select the test by itself.
function reachers(
  computed: Computed,
  candidates: Walk[],
  test: string,
  except: string,
): string[] {
  const found = new Set<string>();
  const unseen = (seed: string) => seed !== except && !found.has(seed);
  for (const { seeds, quiet = [], ...options } of candidates) {
    for (const seed of seeds.filter(unseen)) {
      if (affectedBy(computed.graph, [seed], options).has(test)) {
        found.add(seed);
      }
    }
    for (const seed of quiet.filter(unseen)) {
      const reached = affectedBy(computed.graph, [], {
        ...options,
        quiet: [seed],
      });
      if (reached.has(test)) found.add(seed);
    }
  }
  return sorted(found);
}

async function chainOf(
  context: Context,
  { edges, root }: { edges: [string, Via][]; root: string },
  from: string | undefined,
): Promise<Chain> {
  const last = edges.at(-1);
  const [links, causes] = await Promise.all([
    mapLimit(edges, READS_IN_FLIGHT, async ([node, via]): Promise<Link> => ({
      node,
      kind: via.kind,
      ...(await edgeAt(context, node, via)),
    })),
    last?.[1].kind === "unknown"
      ? causesOf(context.root, context.computed, last[0])
      : [],
  ]);
  return {
    links,
    root,
    cause: rootCause(context.computed, root, from),
    unknown: causes.map((cause) => ({ ...cause, fix: fixFor(cause.cause) })),
  };
}

function unselected(
  config: ResolvedConfig,
  computed: Computed,
  suite: string,
  from: string | undefined,
  nonInput: string | undefined,
): Explanation {
  const changed = computed.changed.length;
  const stop = nonInput === undefined ? {} : { nonInput };
  if (from === undefined) {
    return { kind: "unselected", suite, changed, ...stop };
  }
  // What the file's own chains reach: a test that runs on every change
  // would be selected by any file, so it says nothing about this one.
  const options = { includeUnknown: false };
  const reachedBy = walksByTypes(computed.graph, [from], options);
  const reaches: Record<string, number> = {};
  let example: string | undefined;
  for (const { name, isTest, isNonInput, types } of config.suites) {
    const uncut = reachedBy(types);
    const reached = [...uncut].some(isNonInput)
      ? affectedBy(computed.graph, [from], {
          ...options,
          types,
          opaque: isNonInput,
        })
      : uncut;
    const tests = sorted(reached).filter((node) => isTest(node));
    if (tests.length === 0) continue;
    reaches[name] = tests.length;
    if (name === suite || example === undefined) example = tests[0];
  }
  return {
    kind: "unselected",
    suite,
    from,
    changed,
    reaches,
    ...(example !== undefined && { example }),
    ...stop,
  };
}

export async function explain(
  root: string,
  config: ResolvedConfig,
  computed: Computed,
  test: string,
  from?: string,
  { all = false }: { all?: boolean } = {},
): Promise<Explanation> {
  const suite = config.suites.find((candidate) => candidate.isTest(test));
  if (!suite) {
    throw new BiviumError(
      "BV_UNKNOWN_TEST",
      `bivium why: ${test} is no suite's test`,
    );
  }
  if (!computed.graph.has(test)) {
    throw new BiviumError("BV_UNKNOWN_FILE", `bivium why: no file ${test}`);
  }
  if (from === undefined && computed.plan.full.includes(suite.name)) {
    return { kind: "full", suite: suite.name, reasons: computed.plan.reasons };
  }
  const candidates = walks(computed, suite, from, true);
  const found = shortestChain(computed, candidates, test);
  if (!found) {
    const stop = nonInputOn(computed, suite, from, test);
    return unselected(config, computed, suite.name, from, stop);
  }
  const context: Context = {
    root,
    config,
    computed,
    resolve: createResolver({
      files: new Set(computed.graph.keys()),
      config,
      packages: computed.packages,
      tsconfigs: computed.tsconfigs,
    }),
  };
  const everything = found.edges.at(-1)?.[1].kind === "unknown";
  const more =
    from !== undefined || everything
      ? []
      : reachers(computed, candidates, test, found.root);
  const [chain, others] = await Promise.all([
    chainOf(context, found, from),
    mapLimit(all ? more : [], READS_IN_FLIGHT, (seed) => {
      const alone = candidates.map((walk) => ({
        ...walk,
        seeds: walk.seeds.filter((candidate) => candidate === seed),
        ...(walk.quiet && {
          quiet: walk.quiet.filter((candidate) => candidate === seed),
        }),
      }));
      const other = shortestChain(computed, alone, test);
      return other === undefined
        ? Promise.resolve(undefined)
        : chainOf(context, other, undefined);
    }),
  ]);
  return {
    kind: "chain",
    suite: suite.name,
    test,
    ...chain,
    more,
    others: others.filter((other) => other !== undefined),
  };
}

type Format = "tree" | "chain" | "source";

const FORMATS: readonly Format[] = ["tree", "chain", "source"];

export function isFormat(value: string): value is Format {
  return FORMATS.some((format) => format === value);
}

// Each reads from the change toward the test (`a` imported by `b`), so
// `steps` lists the links reversed.
const VERBS: Record<Exclude<Via["kind"], "export">, string> = {
  import: "imported by",
  type: "type-imported by",
  setup: "a setup file of",
  goto: "opened by",
  html: "loaded by page",
  name: "imported by",
  glob: "globbed by",
  "depends-on": "depended on by",
  edges: "an input of",
  reads: "read as text by",
  lists: "listed by",
  unknown: "depends on every change",
};

const LIST = 3;

function nameOf(node: string) {
  return node.slice(node.indexOf("#") + 1);
}

// A row's text as it prints and as it's measured, since paint adds
// columns no terminal shows; and where it's spelled, if anywhere.
type Row = [shown: string, plain: string, at: string | undefined];

function aligned(rows: Row[], paint: Paint): string[] {
  const width = Math.max(
    0,
    ...rows.filter(([, , at]) => at !== undefined).map(([, t]) => t.length),
  );
  return rows.map(([shown, plain, at]) =>
    at === undefined
      ? shown
      : `${shown}${" ".repeat(width - plain.length)}    ${paint.dim(at)}`,
  );
}

function tree(test: string, chain: Chain, paint: Paint): string[] {
  const rows: Row[] = [[paint.bold(test), test, undefined]];
  const row = (indent: string, glyph: string, shown: string, plain: string) =>
    [
      `${indent}${paint.dim(glyph)}${shown}`,
      `${indent}${glyph}${plain}`,
    ] as const;
  const width = Math.max(
    0,
    ...chain.links
      .filter((link) => link.kind !== "unknown")
      .map((link) => link.kind.length),
  );
  let indent = "";
  for (const [i, link] of chain.links.entries()) {
    const next = chain.links[i + 1]?.node ?? chain.root;
    if (link.kind === "unknown") {
      const every = "depends on every change:";
      rows.push([...row(indent, "└─ ", every, every), undefined]);
      for (const { cause, at } of chain.unknown) {
        const plain = `${indent}   ✗ ${cause}`;
        rows.push([`${indent}   ${paint.bad("✗")} ${cause}`, plain, at]);
      }
      indent += "   ";
      rows.push([...row(indent, "└─ ", next, next), undefined]);
      indent += "   ";
      break;
    }
    const kind = link.kind.padEnd(width);
    rows.push([
      ...row(
        indent,
        "└─ ",
        `${paint.faint(kind)}  ${next}`,
        `${kind}  ${next}`,
      ),
      link.at,
    ]);
    indent += "   ";
  }
  const end = `${indent}● ${chain.cause}`;
  rows.push([end, end, undefined]);
  return aligned(rows, paint);
}

function verbOf(link: Link) {
  return link.kind === "export"
    ? `exported as ${nameOf(link.node)}`
    : VERBS[link.kind];
}

function whereOf(link: Link) {
  const configured = CONFIGURED[link.kind];
  if (configured !== undefined) return `${link.node} (${configured})`;
  return link.at ?? link.node;
}

function steps(links: Link[], paint: Paint): string[] {
  const rows = [...links]
    .reverse()
    .map((link): [string, string] => [verbOf(link), whereOf(link)]);
  const width = Math.max(0, ...rows.map(([verb]) => verb.length));
  return rows.map(([verb, where], i) =>
    i === rows.length - 1
      ? `${paint.faint(verb.padEnd(width))}  ${paint.bold(where)}  ← selected`
      : `${paint.faint(verb.padEnd(width))}  ${paint.dim(where)}`,
  );
}

function header({ root, cause }: Chain) {
  if (cause === "changed") return `${root} changed`;
  if (cause === "given") return `if ${root} changes`;
  return `${root}: ${cause}`;
}

function chained(test: string, chain: Chain, paint: Paint): string[] {
  const unknownAt = chain.links.findIndex((link) => link.kind === "unknown");
  const unknownLink = chain.links[unknownAt];
  if (unknownLink === undefined) {
    return [
      header(chain),
      ...steps(chain.links, paint).map((step) => `  ${step}`),
    ];
  }
  const node = unknownLink.node;
  const where = chain.unknown.map(({ at }) => at ?? node);
  const width = Math.max(0, ...where.map((at) => at.length));
  const lines = [`${paint.bold(test)} runs on every change`];
  for (const { at, cause, fix } of chain.unknown) {
    lines.push(
      `  because ${paint.dim((at ?? node).padEnd(width))}  ${cause}`,
      `    ${paint.good("fix")}: ${fix}`,
    );
  }
  if (unknownAt > 0) {
    lines.push(
      `  reached via ${node}`,
      ...steps(chain.links.slice(0, unknownAt), paint).map(
        (step) => `    ${step}`,
      ),
    );
  }
  return lines;
}

const LINE_NUMBER = /:(\d+)$/;

function lineNumber(at: string | undefined) {
  return at === undefined ? undefined : LINE_NUMBER.exec(at)?.[1];
}

function sourced(test: string, chain: Chain, paint: Paint): string[] {
  const unknownAt = chain.links.findIndex((link) => link.kind === "unknown");
  const unknownLink = chain.links[unknownAt];
  const hops =
    unknownLink === undefined ? chain.links : chain.links.slice(0, unknownAt);
  const numbers = [...chain.links, ...chain.unknown].map(({ at }) =>
    lineNumber(at),
  );
  const width = Math.max(0, ...numbers.map((n) => n?.length ?? 0));
  const gutter = " ".repeat(width);
  const cited = (at: string | undefined, text: string | undefined) => {
    const n = lineNumber(at);
    return n === undefined || text === undefined
      ? []
      : [`${paint.dim(`${n.padStart(width)} |`)} ${text}`];
  };
  const count = plural(hops.length, "hop", "hops");
  const lines =
    unknownLink === undefined
      ? [
          `selected: ${paint.bold(test)} ← ${chain.root} (${count}${chain.cause === "changed" ? "" : `, ${chain.cause}`})`,
        ]
      : [
          `selected: ${paint.bold(test)} ← every change (${unknownAt === 0 ? "its dependencies can't be read" : `${count} to ${unknownLink.node}, whose dependencies can't be read`})`,
        ];
  lines.push("");
  for (const link of hops) {
    const configured = CONFIGURED[link.kind];
    const where = configured === undefined ? (link.at ?? link.node) : link.node;
    const kind = configured ?? link.kind;
    lines.push(
      `${gutter}${paint.dim("-->")} ${paint.dim(where)}  ${paint.faint(kind)}`,
      ...cited(link.at, link.text),
    );
  }
  if (unknownLink === undefined) {
    lines.push(`${gutter}● ${chain.root}: ${chain.cause}`);
    return lines;
  }
  const node = unknownLink.node;
  for (const { cause, at, text, fix } of chain.unknown) {
    lines.push(
      `${gutter}${paint.bad("✗")} ${paint.dim(at ?? node)}  ${cause}`,
      ...cited(at, text),
      `${gutter} = ${paint.good("fix")}: ${fix}`,
    );
  }
  return lines;
}

const RENDER: Record<
  Format,
  (test: string, chain: Chain, paint: Paint) => string[]
> = {
  tree,
  chain: chained,
  source: sourced,
};

function moreLine(more: string[], all: boolean) {
  const shown = more.slice(0, LIST).join(", ");
  const rest = more.length > LIST ? ", …" : "";
  const changes = plural(
    more.length,
    "more change reaches",
    "more changes reach",
  );
  const hint = all ? "" : " (--all shows each chain)";
  return `+ ${changes} this test: ${shown}${rest}${hint}`;
}

function unselectedMessage(
  explanation: Extract<Explanation, { kind: "unselected" }>,
) {
  const { suite, from, changed, reaches, example, nonInput } = explanation;
  const stopped =
    nonInput === undefined
      ? undefined
      : nonInput === from
        ? `a non-input of ${suite}, so the walk stops there`
        : `its chain runs through ${nonInput}, a non-input of ${suite}, so the walk stops there`;
  if (from === undefined) {
    if (nonInput !== undefined) {
      return `Not selected: the chain from a change runs through ${nonInput}, a non-input of ${suite}, so the walk stops there.`;
    }
    return changed === 0
      ? "Not selected: nothing changed."
      : `Not selected: ${changed === 1 ? "the changed file doesn't reach" : `none of the ${changed} changed files reaches`} it.`;
  }
  const counts = Object.entries(reaches ?? {}).map(
    ([suite, count]) => `${count} ${suite}`,
  );
  const total = Object.values(reaches ?? {}).reduce((a, b) => a + b, 0);
  return [
    `Not selected by a change to ${from}: ${stopped ?? "no chain reaches it"}.`,
    total === 0
      ? "Its chains reach no test."
      : `Its chains reach ${plural(total, "test", "tests")} (${counts.join(", ")}), such as ${example}.`,
  ].join("\n");
}

export function formatExplanation(
  explanation: Explanation,
  format: Format = "tree",
  paint: Paint = PLAIN,
): string {
  if (explanation.kind === "full") {
    return [
      `The ${explanation.suite} suite runs in full:`,
      ...explanation.reasons.map((reason) => `  ${reason}`),
    ].join("\n");
  }
  if (explanation.kind === "unselected") return unselectedMessage(explanation);
  const { test, more, others } = explanation;
  const render = RENDER[format];
  const lines = render(test, explanation, paint);
  if (more.length > 0) {
    lines.push(paint.dim(moreLine(more, others.length > 0)));
  }
  for (const other of others) lines.push("", ...render(test, other, paint));
  return lines.join("\n");
}
