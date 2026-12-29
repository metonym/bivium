# Config

The config names your test suites and tells bivium the dependencies it
can't read from your imports.

```ts
// bivium.config.ts
import { defineConfig } from "bivium";

export default defineConfig({
  suites: {
    unit: {
      tests: "tests/**/*.test.ts",
      run: "vitest run {files}",
      root: "tests", // a changed file here that no test reaches runs the suite
      setup: ["tests/setup.ts"], // the runner loads it before every test
      types: false, // Vitest runs code, so type-only imports select nothing
    },
  },
  roots: ["src", "tests"], // a changed file outside them runs everything
  ignore: ["docs/**"], // no test can observe these
});
```

## The config file

bivium reads the first of `bivium.config.ts`, `.mts`, `.mjs`,
`.js` and `.json` it finds in the repository root.
`--config <file>` names another file.
A `.ts` config needs Bun or Node ≥ 22.18.
`defineConfig` returns the config unchanged, with its types checked.

Every glob key takes one glob or a list of globs.
An unknown key is an error: a misspelled key would otherwise select
fewer tests without saying so.
A glob's wildcards are `**` (across directories), `*` (within one), `?`
(one character that is not `/`), `{a,b}` (any of the alternatives)
and `[...]`
(one character from a set: a range `[a-d]`, a list `[abc]`, or a
negation `[!a-d]`, which never matches `/`).
An unterminated `[`, a brace with no partner and a comma outside braces
match themselves.

## Suites

Each entry under `suites` is one suite:
a set of test files and the command that runs them.
`plan` reports a selection per suite, and `run --suite <name>` runs one.

| Key | Sets | Default |
|:---|:---|:---|
| `tests` | The suite's test files | required |
| `run` | The command `bivium run` runs | none; `bivium run` needs one |
| `runAll` | The command for a full run, when every test is selected | `run`, with `root` for `{files}` |
| `root` | Where the orphan rule applies | the whole repository |
| `urls` | URL pattern → the page a `page.goto()` opens | none |
| `pages` | Pages only a `goto()` opens | none |
| `setup` | Files the runner loads before every test | none |
| `wiring` | Files whose change runs the whole suite: another harness, a runner config | none |
| `nonInputs` | Files the runner never reads, such as type-check inputs: no change selects a test through them | none |
| `types` | Whether the suite's tests can observe types | `true` |
| `output` | The step output `plan --github` writes | `<name>-tests` |
| `timings` | The file of each test's recorded duration | `.bivium/timings/<name>.json` |
| `shards` | How many CI jobs to split the selection into | none |
| `results` | `"shadow"` or `"local"`: keep a store of which tests passed on which inputs | no store |
| `report` | The JUnit XML or Playwright JSON report `run`'s command writes, for `results: "local"` | none |

### `run`

`bivium run` puts the selected files where `{files}` is:
`vitest run {files}` runs `vitest run tests/a.test.ts tests/b.test.ts`.
When the whole suite is selected, `{files}` becomes the suite's `root`,
`vitest run tests`, since a bare `vitest run` or `bun test` would run
every suite's tests; without a `root`, it becomes nothing.
Without `{files}`, the files go at the end of the command.
When the runner needs another command for a full run,
set `runAll`: `runAll: "playwright test --project=e2e"`.

### `root` and the orphan rule

The orphan rule runs a whole suite when a file under its `root` changes
and no test of the suite reaches it.
bivium takes such a file to be wired some other way,
such as a setup file or a runner config.
`root` is also where bivium reads `page.goto()` calls.

`root` takes paths, not globs: `e2e`, not `e2e/**`.
A glob is an error.
To keep the rule from running a suite for files that aren't test inputs,
see [A change no test reaches](tuning.md#a-change-no-test-reaches).

### `urls` and `pages`

For a browser suite, `urls` turns each `page.goto()` call under `root`
into an edge, a dependency the graph follows, to the page it opens.
A list value names the page first, then what else it loads that no
import says, such as a router's layouts:

```ts
urls: {
  "/*": ["app/(site)/*/page.tsx", "app/(site)/layout.tsx", "app/layout.tsx"],
},
```

The page must exist, or the `goto()` is unknown.
The rest become edges where their files exist.

`pages` lists the pages only a `goto()` opens.
A listed page that no test opens is wired to no test,
and so are the files only such pages load.
A change to one selects nothing, and doesn't run the suite by the
orphan rule.

### `setup` and `wiring`

bivium doesn't read the runner's config,
so name the files the runner loads on its own.
`setup` is for the files it loads before every test:
Vitest and Jest `setupFiles`, Mocha `--require`,
Playwright `globalSetup`.
Every test of the suite depends on them and on what they import.

The runner may load a package by name instead of a file,
as Bun's `preload` or Jest's `setupFiles` can.
Name it in `setup` after `pkg:`, so a new version of it,
or of what it depends on, runs every test:

```toml
# bunfig.toml
[test]
preload = ["svelte-bun/register", "./tests/setup-tests.ts"]
```

```ts
setup: ["pkg:svelte-bun", "tests/setup-tests.ts"],
```

`wiring` is for files whose change runs the whole suite,
such as a second harness or a runner config.
So does a new version of a package they load,
directly or through the files they import.

### `nonInputs`

`nonInputs` names files the suite's runner never reads,
such as type-check inputs, or a module a setup file loads only for
another script.
For that suite they're dead ends: a change to one selects none of its
tests, and nor does a change that reaches them only through one,
whoever imports it, a setup file included.
A suite that doesn't list them selects through them as usual.

```ts
unit: {
  tests: "tests/**/*.test.ts",
  setup: ["tests/setup-tests.ts"],
  // setup-tests.ts imports it only for `test:async`, which CI doesn't run.
  nonInputs: ["tests/setup-async.ts"],
},
```

`why` names the non-input where a chain stops:

```console
$ bunx bivium why tests/Button.test.ts tests/setup-async.ts --format chain
Not selected by a change to tests/setup-async.ts: a non-input of unit, so the walk stops there.
Its chains reach no test.
```

The orphan rule skips a non-input, and a file only non-inputs import.

### `types`

Set `types: false` on a suite that runs code and can't observe types:
Vitest, Jest, Playwright, `bun test`.
A change that reaches its tests only through type-only edges
then selects none of them.
Type-only edges are `import type`, `export type … from`, JSDoc types,
and declaration files.
The default, `true`, is what a type-checking suite needs,
such as `tsc` or `vitest --typecheck`.

An inline `import { type A }` is always an edge:
under `verbatimModuleSyntax`, it still loads the module.

With `types: false`, the orphan rule counts a type-only reach only for a
declaration file, since the runner may load any other file by name.
List a types-only module under `root` in `nonInputs`.

With `types: false`, an edit to a script's comments alone selects only
what reads it as text.
With `types: true`, JSDoc is a type,
so it selects the file's
importers
([Edits only some files can see](how-it-works.md#edits-only-some-files-can-see)).

### `shards` and `timings`

`shards` splits a suite's selection into shards, one per CI job,
balanced by how long each test took:

```ts
unit: {
  tests: "tests/**/*.test.ts",
  run: "bun test {files}",
  shards: { targetMs: 60_000, max: 3 },
},
```

| `shards` | Splits into |
|:---|:---|
| `3` | 3 shards |
| `{ targetMs: 60_000, max: 3 }` | the fewest shards whose slowest takes at most `targetMs`, up to `max` |

A count is a whole number from 1 to 256,
the most jobs GitHub Actions runs from one matrix, and so is `max`;
`targetMs` is a duration in milliseconds, above 0.
A split never has more shards than selected files,
since a shard with none would hand its runner nothing to name,
and most runners then run every test.
When `max` shards can't keep each within `targetMs`,
the plan takes the fewest that finish as soon as `max` would:
a file longer than the target alone sets the time,
and more shards past that sit idle.

`timings` is the file of each test's recorded duration,
in the format `bun test --timings` reads
and `bun test --update-timings` writes:

```json
{ "version": 1, "files": { "tests/a.test.ts": 1234, "tests/b.test.ts": 87 } }
```

Each key is a test's repository path; each value is milliseconds.
A sweep test's cases may also be recorded beside `files`, as `cases`:
`{ "<test>": { "<case>": <ms> } }`, by `bivium record` from a JUnit
or Playwright report, by each test's title.
A Bun suite run from the repository root can pass the same file to
`--timings` and refresh it with `--update-timings`.
A test with no entry counts as the median of the suite's recorded ones,
and a sweep case with no entry as the median of the recorded cases.
A missing file is a cold start: every test counts the same,
so a count splits by file count, and a target takes `max` shards
until a run records durations.
A file in any other shape counts as missing:
`plan` and `run` print a warning on stderr that names the file
and what's wrong, and go on, splitting by file count;
`record` warns too, and writes it afresh.

The default path is `.bivium/timings/<name>.json`:
`.bivium/` holds the cache too when there's no `node_modules`,
and the plan job reads it before any install.
A change to a suite's timings file selects nothing,
so a CI step can restore it before planning.
`bivium run` reads it whether or not the suite has `shards`,
to pass the files longest first.
[CI](ci.md#shards) has the workflow.

[`bivium record`](cli.md#record) writes the file from the runner's
reports: JUnit XML from `bun test`, Vitest or jest-junit,
or Playwright's JSON report.
It moves each recorded value halfway toward what the run measured,
so a run 30% slower than usual moves the entry 15%,
and the next plan's shards don't reshuffle over noise;
a test the reports don't have keeps its value,
and an entry for a file that isn't a test of the suite goes.
`bun test --update-timings` writes the same file for a Bun suite,
each value as the last run measured it.
A sweep test's [cases](#cases) split across shards by their recorded
durations, and the file runs in each shard that has its cases.
A shard's `cases` keeps each sweep's cases under its own test file,
since two sweeps can share one universe of cases.

### `results`

With `results: "shadow"`, bivium remembers which tests passed,
and on which inputs, in `.bivium/results/<name>.json`.
[`bivium record`](cli.md#record) writes the store from a run's reports,
and [`bivium plan`](cli.md#plan) says how many of the selected tests
already passed on the same inputs:

```text
unit results: 41 of 60 selected tests already passed on the same inputs; all run (shadow)
```

Every selected test still runs.
The number is what skipping them would save,
and `record` names each test that failed on inputs it had passed on,
which is what skipping it would have missed.

A test's inputs are its key, a hash of:

- the test and every file it reaches, by the graph `plan` walks,
  a sweep's [cases](#cases) included;
- every lockfile, `package.json` and `tsconfig.json`;
- every file whose change runs the whole suite:
  `wiring` and what it imports, `self`, files outside `roots`,
  and files under `root` that no test reaches;
- the suite's `run` command, the version of the runtime bivium runs on,
  and the platform and architecture.

A pass is stored only for a test file that ran whole and clean:
not one with a failure, a retry, or no case that passed,
nor a sweep that ran some of its cases.
A test that reaches a file whose dependencies bivium can't read has no
key, so it's never stored.
A key can't hold what the graph can't see, such as the network,
the clock, an environment variable, a file git ignores,
or a `node_modules` that differs from the lockfile.

### Skip locally

`results: "local"` does all that, and [`bivium run`](cli.md#run) skips a
test that already passed on the same inputs:

```ts
unit: {
  tests: "tests/**/*.test.ts",
  run: "bun test --reporter=junit --reporter-outfile=node_modules/.cache/unit.xml {files}",
  results: "local",
  report: "node_modules/.cache/unit.xml",
},
```

`run` stores its own passes, from the `report` its command writes,
in `.bivium/local/<name>.json`, so it needs no `record`.
Add `.bivium/` to `.gitignore`.

- A test that failed, or was retried, runs again.
- A test whose inputs changed while it ran isn't stored.
- A sweep is stored by its [cases](#cases),
  so a case that passed is left out of the next list.
- An untracked file that could affect every test is part of their keys.
- A file git ignores, such as a build's output,
  is part of a test's key when the test names
  it: `// @reads dist/api.json`.
  A glob that starts with a wildcard names none,
  and a file in `node_modules` counts only when the glob names that
  folder: the lockfile stands for the rest.
  `check` calls one that matches only ignored files dead,
  so list it in [`deadGlobs`](#what-check-allows).

Where `CI` is set, `run` skips and stores nothing,
and `plan` never leaves a test out, so a wrong skip costs a red pull
request and can't be merged.
`bivium run --no-skip` runs every selected test.

A stored pass goes after 90 days, or when the test fails on the same
inputs; the store keeps the newest 10,000.
A change to the store selects nothing.
[CI](ci.md#stored-results) has the workflow.

## What the graph reads

The graph is bivium's map of which file depends on which.
These keys set which files it reads and how it resolves imports.

| Key | Sets | Default |
|:---|:---|:---|
| `roots` | Paths the graph reads | the whole repository |
| `alias` | Specifier prefix → path, as the bundler aliases it | none |
| `extensions` | Suffixes tried after a specifier | the list below |
| `barrels` | Modules that may bind named imports | every module made only of re-exports |
| `external` | Packages a dependency installs that your code imports without declaring | none |

`roots` takes paths, directories or files, not globs.
A changed file outside the roots that isn't ignored runs everything.
That is the backstop for wiring the graph can't see,
such as a CI workflow.
`check` fails on an annotation or config glob that matches files outside
the roots, and names what to add.

`alias` is tried before tsconfig `paths` and `package.json` `exports`.
A key ending in `/` is a prefix, as Vite reads it:
`{ "@/": "src/" }` maps `@/x` to `src/x`.

`extensions` defaults to `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`,
`.mjs`, `.cjs`, `.d.ts`, `.svelte`, `.vue` and `.json`, in that order.
A list you set replaces it.

A barrel is a module made only of re-exports, such as an `index.ts`.
bivium can trace a named import from one to the single file that exports
the name, as [What it reads](how-it-works.md#what-it-reads) describes.
`barrels` limits which modules get that treatment.

`external` is for packages a dependency installs that your code imports
without declaring.
An import of any other package no `package.json` declares is unknown:
bivium counts the importing file as depending on every change.

## Files with a fixed effect

These keys mark files that need a rule of their own.

| Key | Names |
|:---|:---|
| `ignore` | Files no test can observe except through an edge, such as docs and stories |
| `self` | The selector's own files |
| `importOnly` | Files only an import reaches |

A change to an ignored file selects only the tests that reach it.
It never runs a suite by the orphan rule,
and doesn't select the tests whose dependencies are unknown.

A change to a `self` file runs everything,
since the selector can't be trusted to select itself.
The config file is always one.

Deleting an `importOnly` file never runs a suite by the orphan rule.
An importer still pointing at it can't resolve it,
so the importer's tests run anyway.

## Inputs imports don't show

A file is unknown when bivium can't read all of its dependencies,
such as a file that reads the disk.
bivium counts an unknown file as depending on every change,
so the tests that reach it run every time.
These keys declare what such files read,
or vouch that they read nothing in the repository.

| Key | Maps or names |
|:---|:---|
| `edges` | Generated file glob → its inputs |
| `reads` | File glob → the files it reads as text |
| `hermetic` | Files whose disk reads reach no file of the repository |

### `edges`

`edges` maps a generated file to the inputs a build makes it
from: `{ "dist/*.css": "styles/**" }`.
The generated file depends on its inputs transitively,
as with `@depends-on`.

A key may name files git doesn't list,
such as a gitignored generator output: `{ ".velite/*": "content/**" }`.
An import that resolves under the key, by extension or as an index,
then lands on that file instead of being unresolved.

In a value, `$1`, `$2`… stand for what the key's wildcards matched,
counted from the
left: `{ "examples/*/package.json": "examples/$1/**" }`.

### `reads`

`reads` maps a file to the files it reads as text,
as `@reads`
does: `{ "tests/*.test.ts": "tests/__snapshots__/$1.test.ts.snap" }`.
Only a direct change to a read file counts:
its imports and unknowns don't spread to the reader.
Values take `$1`… as in `edges`.

### A key that names one file

An `edges` or `reads` key with no wildcard names one file.
It declares what that file reads, as the file's own `@depends-on`
or `@reads` would, so the file's disk reads aren't unknown.

### `hermetic`

`hermetic` names files whose disk reads and non-literal imports reach no
file of the repository.
Examples are a library's `fs` calls on the paths its caller passes,
and a test that reads only the temporary files it writes.
These files add no unknown.
`check` still flags a repository path one of them spells that nothing
declares (see [Paths a test spells](tuning.md#paths-a-test-spells)).

## Packages and lockfiles

When a lockfile changes, bivium selects the tests that import each
changed package.
A changed package no test imports runs everything,
since a test may use it another way, such as a CLI it spawns.
These keys say which packages need that caution;
[Lockfiles](how-it-works.md#lockfiles) has the full rule.

| Key | Names | Example |
|:---|:---|:---|
| `inert` | Packages no test uses except by importing them | `["@biomejs/biome", "knip", "@types/*"]` |
| `loadedByName` | Packages a test may load other than by an import | `["jsdom", "ts-jest"]` |

`inert` is for linters, formatters and type packages.
A lockfile change that only they reach selects nothing.
With `loadedByName` set, only packages with a `bin` need listing.
bivium itself is always inert.

`loadedByName` is for a test environment,
or a plugin a config names by string.
Setting it, even to `[]`, says every other package without a `bin` is
loaded only by imports.
A lockfile change that reaches one no test imports
then selects only its importers.
A package with a `bin` always counts as one a test may run.

## What `check` allows

These keys list what `bivium check` accepts, each entry with a reason.

| Key | Each entry | Allows |
|:---|:---|:---|
| `deadGlobs` | `{ file, glob, reason }` | A [dead glob](tuning.md#dead-globs): one that matches no file, or only files bivium skips |
| `knownUnknowns` | `{ file, reason }` | A file with unknown dependencies |

In `deadGlobs`, `glob` is the glob as `file` spells it.

With `knownUnknowns` set, `check` fails on an unknown file some test
reaches that the list doesn't name.
Setting it to `[]` does what `--max-unknown 0` does.
`check` also fails on an entry whose dependencies are known,
so an unknown that appears can't take the place of one that went away.

## Plans and the cache

These keys set what a plan compares with, how it narrows,
and where it caches what it reads.

| Key | Sets | Default |
|:---|:---|:---|
| `narrowers` | Plugins that narrow what a change to some files selects | none |
| `base` | The base ref when a command names none | the upstream default branch |
| `cache` | The cache's directory, or `false` for none | `node_modules/.cache/bivium` |

The upstream default branch is `origin/HEAD`,
or else the first of `origin/main`, `origin/master`,
`main` and `master` that exists.
Without `node_modules`, the cache is `.bivium/cache`.
[Narrowers](api.md#narrowers) covers writing one.

## Annotations

An annotation is a comment in a source file that declares a dependency
its imports don't show.

```ts
// tests/tokens.test.ts
// @reads src/tokens.css
import { readFileSync } from "node:fs";

const css = readFileSync("src/tokens.css", "utf-8");
```

| Comment | Declares | A change that counts |
|:---|:---|:---|
| `// @depends-on <glob> [glob…]` | Inputs that aren't imports: files a script reads, a tool it spawns, pages a `goto()` opens | One to an input, or to what it depends on |
| `// @depends-on-each <glob> [glob…]` | The same, where each input is a [case](#cases) of its own, such as a page a sweep test opens | The same; it runs only the cases it reaches |
| `// @reads <glob> [glob…]` | Files read as text | A direct change to one, not to what it imports |
| `// @lists <glob> [glob…]` | Files whose names it lists, not their contents | Adding, deleting or renaming one |
| `// @glob-registry` | This file's `import.meta.glob` is a lookup table | None: it adds no edges |

A file that reads the disk without `@depends-on`,
`@reads` or `@lists` is unknown, unless it's `hermetic`.
So is a file that calls `goto()` with a URL the graph can't read,
such as one from a loop over a list of URLs.
An `@depends-on` in that file names the pages it opens.
The config's `edges` and `reads` say the same for files that can't hold
a comment.

`@lists` fits a convention test that checks every route has a handler.
An edit to a listed file doesn't select the test,
and doesn't run its suite by the orphan rule either.

`@glob-registry` is for an `import.meta.glob` used as a lookup table:
whatever loads an entry names it itself.

### Cases

A sweep test makes one test case per input,
such as a test that opens every fixture page.
With `@depends-on`, a change that reaches one page runs every
page's case.
`@depends-on-each` declares the same inputs and says each is a case of
its own, so a plan can pass the test the cases a change reaches:

```ts
// e2e/layout-sweep.test.ts
// @depends-on-each e2e/fixtures/*.html
import { readdirSync, readFileSync } from "node:fs";

// The pages to run: the ones bivium lists, or every page without a list.
const list = process.env.BIVIUM_CASES;
const cases = list && new Set(readFileSync(list, "utf-8").split("\n"));
const pages = readdirSync("e2e/fixtures")
  .filter((file) => file.endsWith(".html"))
  .filter((file) => !cases || cases.has(`e2e/fixtures/${file}`));

for (const page of pages) {
  test(page, async ({ page: tab }) => {
    await tab.goto(`/${page}`);
  });
}
```

A test runs only some of its cases when a change reaches it through
them alone.
A change to the test itself, to another of its dependencies,
or to a file it depends on through an unknown runs every case,
and so does a full run.
`plan --json` lists the cases each test needs under `cases`,
`plan --github` writes them as `<suite>-cases`,
and `bivium run` names a file of them in `BIVIUM_CASES`:
one repository path per line.
Two tests can share cases, so the list holds every case of a test that
needs them all.

## Related

- [Tuning a plan](tuning.md): which key to reach for
  when a change runs too much
- [Recipes](recipes.md): Vitest, Jest, Playwright, pnpm workspaces,
  generated code
- [How it works](how-it-works.md): what the graph follows
- [Not supported](how-it-works.md#not-supported): what bivium leaves to
  other tools
