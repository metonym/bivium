# How it works

bivium builds a static, file-level dependency graph: which file imports,
loads, or reads which.
It walks that graph backwards, from the files a change touches to the
tests that reach them.
It fails closed: a file it can't read is unknown,
and an unknown counts as depending on every change.

`why` prints one such walk, from the test down to the changed file:

```console
$ bunx bivium why e2e/accordion.test.ts
e2e/accordion.test.ts
└─ goto    e2e/fixtures/accordion.html             e2e/accordion.test.ts:13
   └─ html    e2e/fixtures/accordion.ts            e2e/fixtures/accordion.html:10
      └─ import  e2e/fixtures/Fixture.svelte       e2e/fixtures/accordion.ts:1
         └─ name    src/index.js#AccordionItem     e2e/fixtures/Fixture.svelte:2
            └─ export  src/AccordionItem.svelte    src/index.js:2
               ● changed
```

## What it reads

A one-pass lexer reads the code in these files:

- JavaScript and TypeScript: `.js`, `.ts`, `.jsx`, `.tsx`,
  and their `m` and `c` variants;
- `.svelte`: the scripts and the markup expressions;
- `.vue` and `.astro`: the scripts;
- `.html`: the scripts, and the `script[src]`,
  `link[href]` and `iframe[src]`.
  A root-absolute one, as Vite's `/src/main.ts`,
  resolves from the page's folder, or the nearest folder above it that
  has the file, since the folder a site is served from isn't in
  the page.

Only code counts: an import spelled in a string
or a comment adds no edge.
Each reference it follows becomes edges to files, a `pkg:`
node for a package, or an unknown:

| It follows | As |
|:---|:---|
| Static, side-effect and dynamic imports, `export … from`, `require()` | Edges to every file the specifier can load: each extension that exists, each `exports` condition |
| A missing `x.js` or `x.jsx` | Its TypeScript source, as TypeScript reads it: `x.ts`, `x.tsx` or `x.d.ts`, through any path, alias or `exports` target |
| A missing `x.mjs` or `x.cjs` | `x.mts` or `x.d.mts`; `x.cts` or `x.d.cts` |
| A value import that finds only a declaration file (`x.d.ts`) | Unknown: what runs isn't in the graph |
| `vi.mock()`, `vi.importActual()` and the rest of the family; Jest's `jest.mock()`, `jest.requireActual()` and the rest; bun:test's `mock.module()` | Edges |
| `import.meta.glob()` | Edges to every matching file, including one a change adds |
| JSDoc `@type {import("x")}` and `@import` | Edges, since TypeScript reads them |
| `%sveltekit.assets%/x` in a SvelteKit `app.html` | An edge to `static/x` in the project: the nearest directory with a `svelte.config.*` or a `package.json`. `%sveltekit.head%`, `%sveltekit.body%` and the rest aren't references |
| `page.goto("/x.html")` in a suite with `urls` | An edge to the page |
| `compilerOptions.paths` of the nearest `tsconfig.json`, with its relative `extends` | Edges to every target that exists, tried after `alias` and before the `exports` of a package in the repository. A `tsconfig.json` that doesn't parse maps nothing, and `check` lists it |
| `compilerOptions.baseUrl` of that `tsconfig.json` | An edge to the file under it, tried after the `exports` of a package in the repository |
| `#name` subpath imports, through the `imports` of the importing file's own `package.json` | Edges to every condition's target that exists; an unmatched `#name` is unknown |
| Named imports from a barrel: a module made only of re-exports | An edge to the one file that exports each name, when the package's `sideEffects` is `false` or a list without the barrel |
| A package in the dependencies of the file's own `package.json` or an ancestor's, a package in `external`, and a builtin | A `pkg:` node |
| Anything else | Unknown: the file depends on every change |

Some files change how others resolve or run, and no import says so.
bivium seeds the walk from them instead:
seeds are the nodes a walk starts from.

A root lockfile (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`)
isn't a source file.
A change to one seeds the packages it changed
(see [Lockfiles](#lockfiles)).

Nor is a `tsconfig.json`, a file one `extends`,
or a `package.json` under `roots` (the paths the graph reads).
Their options, `paths`, `type` or `exports` change how the files under
them resolve or run.
A change to one seeds the files it governs:
those it's the nearest of its kind to.

Three kinds of change to these files seed nothing:

- a change the parsed file doesn't show, such as formatting or comments;
- a change to a `package.json`'s metadata alone:
  `version`, `description`, `repository` and the like;
- a change to a `package.json`'s dependencies,
  which goes through the lockfile instead.

A file the lexer can't read cleanly goes to a regex extractor instead.
The regex over-approximates: it errs toward extra edges,
and an extra edge only selects more tests.

CSS isn't scanned.
A generated stylesheet reaches its inputs through `edges`,
and a [narrower](api.md#narrowers) can do better.

## Edits only some files can see

A changed file seeds the walk whole: everything that imports it,
directly or not, can observe the change.
Two kinds of edit to a script are narrower,
and bivium reads the file's version at the merge base to tell
them apart.
Anything else it can't prove harmless is a change to the whole file.

```console
$ bunx bivium plan
2 of 40 tests run for 1 changed file
since origin/main (merge base 1c0ffee) · config bivium.config.ts
src/utils/keyboard-shortcut.js: only comments or line breaks changed
…
```

### Comments only

When a JavaScript or TypeScript file, or a `.svelte` file's `<script>`,
is the same code as at the merge base, token for token,
only a file that reads it as text can observe the edit:
an `@reads` or `reads` entry, an import with a query (`?raw`),
an `@depends-on` or `edges` glob, or an `import.meta.glob`.
Its importers aren't selected.
The same code means the comments, and the spaces and line breaks between
tokens, are all that changed; a line break still counts
where there was none, and a component's markup counts as it's written.

A barrel, a module made only of re-exports, isn't read this way:
its change already selects by the names that moved.

This applies to a suite with `types: false`.
For a suite that checks types, JSDoc is a type in JavaScript,
so a comment is code.

A comment a tool reads is code too.
An edit to one, or a move, changes the whole file:

- bivium's annotations: `@depends-on`, `@reads`,
  `@lists`, `@glob-registry`;
- bundler and minifier hints: `@vite-ignore`,
  `webpack…` and `turbopack…` magic comments, `#__PURE__`,
  `@__NO_SIDE_EFFECTS__` and any other `#__…__` or `@__…__`;
- compiler pragmas: `@jsx`, `@jsxImportSource` and the rest of `@jsx…`,
  `@ts-…` (`@ts-check`, `@ts-expect-error`), a `/// <reference …>` line,
  `@flow`, `@noflow`, `@bun`, `@ngInject`;
- test environments: `@vitest-environment`, `@jest-environment`;
- coverage hints: `istanbul ignore`, `c8 ignore`, `v8 ignore`;
- `svelte-ignore`;
- comments a build keeps or reads: `@license`, `@preserve`, `/*!`,
  `sourceMappingURL=`, `sourceURL=`.

### Added exports only

When a module's only change is new `export const`,
`let` or `var` declarations whose values are literals,
loading it runs nothing new, so only a file that imports one of the new
names, or the module whole, can observe it.
That's a named import or re-export of a new name,
and any import that takes the whole module: `import * as`,
a default import, a side-effect import, `export *`, `require()`,
a dynamic `import()`, `vi.mock()`.
Text readers and globs see it, as for any change.
A barrel that re-exports a new name is a change of its own,
and selects the importers of that name.

A literal is a number, a string, a template without `${`, `true`,
`false`, `null`, `undefined`, `NaN` or `Infinity`,
or an array or object of them, joined by arithmetic and unary operators.
TypeScript adds simple annotations, as `: Array<string>`,
and `as const`.
The declarations are whole lines, between two top-level statements,
each ending with `;`, and no name they declare appears in the base
version of the file, comments included.

Everything else is a change to the whole module:

- a changed or removed export, or any other edit in the same file;
- a value that names a binding, calls, interpolates,
  or is a BigInt (mixing one with a number throws);
- `export function`: bivium doesn't parse a function's body,
  and one that doesn't parse would break every importer;
- `export class`, whose static fields run, `export default`,
  `export { … }` and any re-export;
- a declaration without `;`, or one that would continue the statement
  around it;
- a comment a tool reads, in the new lines.

For a suite that checks types, a comment edit elsewhere in the file
makes the change whole, as above.
A component's `<script>` declares no exports this way,
so a `.svelte` edit is only ever comments or the whole file.

## Lockfiles

A dependency bump changes a lockfile, and no file imports a lockfile,
so bivium reads it:

```console
$ bunx bivium plan
4 of 12 tests run for 1 changed file
since origin/main (merge base 1c0ffee) · config bivium.config.ts
bun.lock: @biomejs/biome 2.5.14 → 2.6.3, inert
bun.lock: svelte 5.57.1 → 5.57.2
…
```

bivium reads these lockfiles at the repository root:

- `bun.lock`;
- `package-lock.json`, v2 or v3;
- `pnpm-lock.yaml`, v6 or v9.

When one changes, bivium diffs it against the merge base.
It seeds the walk with the `pkg:` nodes of the packages whose entries
changed, and of every package that depends on one:
on the copy that changed, when the lockfile holds several.
A second `esrap` nested under one package is a change to that package
alone, not to `svelte`, which still resolves the first.
So a `svelte` bump selects what imports `svelte`,
or a package built on it.
A `package.json` whose only change is to its dependencies,
when the lockfile records them the same way,
counts as those packages changing.

A package a suite's [`setup`](config.md#setup-and-wiring) names selects
every test of the suite, and one its `wiring` files load runs the suite.

A changed package can also be used in ways the graph can't see:
a CLI a test spawns, a runner, a type package.
So when a change reaches a package that a `package.json` declares
or some file imports, and no test imports it, everything runs.
The plan names the
reason (`bun.lock: playwright 1.63.0 → 1.64.0, and no test imports it`).
A package in `inert` is the exception:
`inert` lists packages no test uses except by importing them,
such as linters and formatters.
bivium itself is always inert: a bump changes which tests later plans
pick, not what a test does.

`loadedByName` lists the packages a test loads other than by an import,
such as a test environment.
With it set, only a package with a `bin` in the lockfile,
or one it lists, counts as used that way.
A bump that reaches a library only a CMS config imports
then selects nothing.

Everything also runs for:

- a lockfile bivium can't parse;
- a lockfile whose settings other than its packages changed:
  `overrides`, patches, pnpm's `settings`, `catalogs`,
  or the version of pnpm itself;
- a `package.json` change the lockfile doesn't record.

Other lockfiles (`yarn.lock`, `bun.lockb`, `npm-shrinkwrap.json`) are
files like any other.
Outside the roots, a change to one runs everything.

## Shards

A suite with [`shards`](config.md#shards-and-timings) has its selection
split by the durations in its timings file.
Splitting files across shards so the slowest finishes first is makespan
scheduling on identical machines, and finding the best split is NP-hard.
bivium uses LPT, longest processing time first:
it sorts the files longest first, with ties by path,
and puts each on the shard with the least time so far,
the lowest-numbered of equals.
Graham proved in 1969 that the slowest shard then takes at most 4/3 −
1/(3m) of the best possible time on m shards: 1.17 times at 2 shards,
1.22 at 3, and closer to even when no one file is long next to
the total.
MULTIFIT and approximation schemes beat that bound by a few percent,
less than recorded durations vary between runs, so LPT's simple,
stable split wins.
A shared queue that every shard pulls from (work stealing) adapts to
that variance, but needs a service to coordinate it,
while a CI matrix fixes each job's input when the workflow starts.

A file with no recorded duration counts as the median of the suite's
recorded ones, and as 1 ms when there are none,
so the same input always gives the same shards.
With a target, the count is the fewest shards whose LPT split keeps the
slowest within it; no fewer than the total over the target can,
so the search starts there.

## What `cost` counts

`bivium cost` replays a window of history through the selection `plan`
makes, and charges each selected test to the changed files that
reach it.

The window is the current branch's first-parent history,
from `HEAD` back to the `--since` revision,
or to the first commit older than its date.
The walk stops at that first older commit,
so history imported with its old dates ends the window.
A merge is planned against its first parent, as a push of it is;
a repository's first commit has no parent, and isn't planned.
Uncommitted changes aren't in the window.

Each commit is planned as `plan` plans it checked out,
against its parent, with the config it had.
A config whose text differs from the working tree's is loaded from git,
its relative imports from the working tree.
A [narrower](api.md#narrowers) gets the commit as `head`:
`head.commit` names it, and `head.read` reads it.
One that reads files from `root` itself reads the working tree instead.
Its `cache` lasts the replay, so one that keeps a compile by `tree.id`
compiles each distinct tree
once ([Work per tree](api.md#work-per-tree)).
`--no-narrowers` skips them: a change one would narrow is charged every
test the graph reaches, an upper bound.

A selected test is charged to the changed files whose plan alone,
on that commit's graph, selects it, in equal parts when several do.
Equal parts keep each commit's charges adding up to the tests it ran,
so a file's share is a share of one total;
full credit to each file would count a test once per file that reaches
it, and a commit of ten files would weigh ten times its run.
`tests/change` still counts a test whole for each file it reaches,
so it says how many tests a change to the file reached.
Two rules cover what no single file explains:

- a full run is charged to the files that caused it:
  the config, a `wiring` file, a file outside the roots;
- a test that only several changes together reach is charged to every
  changed file that could reach a test.

A test weighs its duration in today's timings file,
the median of its suite's recorded tests when it has none,
and at least 1 ms, as a [shard](#shards) estimate does;
or 1 run, when a suite counted has no durations.
An edit to comments alone, or one that only appends exports,
selects what `plan` selects for it, often no test,
and then costs nothing.

## Not supported

What bivium leaves to other tools, and what to use instead:

| bivium doesn't | Instead |
| --- | --- |
| run your tests | `bivium run` hands the selection to your runner's command |
| read your runner's config | name its setup files in a suite's `setup` |
| scan CSS | `edges` from a stylesheet to its sources, or a [narrower](api.md#narrowers) |
| parse `yarn.lock` or `bun.lockb` | they're files like any other, so a change to one doesn't seed packages |
| select below the file | a test file is selected whole, every case in it |
| follow an import it can't read | the file counts as depending on every change, so its tests always run |
| see code read its own source at run time (`fn.toString()`, a stack trace's line numbers) | name the file in the test's `@reads`, so an edit to its comments selects the test |
| build or cache outputs | Nx, Turborepo, or Bazel, which skip whole projects |
| replay history with today's config | `cost` plans each commit with the config it had: `--since` a config change's commit shows what it saves, once commits follow it |

## Compared with

Tools that select or skip tests differ in what they select
and what they miss:

| | Selects | Misses |
|:---|:---|:---|
| `vitest --changed`, `jest --changedSince` | Tests whose module graph reaches a changed file, from the runner's own resolver | Disk reads, fixtures, pages a test visits, config and setup wiring |
| Playwright `--only-changed` | Test files whose imports changed | The pages a test opens, and what they load |
| Nx, Turborepo | Whole projects whose inputs changed | Nothing within a project's declared inputs, but it selects whole projects |
| Bazel | Targets whose declared inputs changed | Nothing, when every input is declared |
| bivium | Test files, across runners and file types, from one graph | Nothing it can see; what it can't see, it runs |

## Related

- [Tuning a plan](tuning.md): a change no test reaches, and `check`
- [Config](config.md): telling bivium what it can't see
- [CI](ci.md): the checkout and cache a plan needs
