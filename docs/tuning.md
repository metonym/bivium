# Tuning a plan

Tuning a plan is telling bivium how your files are wired,
so a change runs only the tests it can reach.
When a plan runs more than that, bivium can name the cause,
and `bivium check` lists each cause with its fix.

With a suite's default `root`, an edit to `README.md`
or `vitest.config.ts` runs the whole suite:

```console
$ bunx bivium plan
all 4 tests run: README.md: no unit test imports it
since origin/main (merge base 9236bd3) · config bivium.config.ts
full run: vitest.config.ts: no unit test imports it

✓ Planned 4 tests · 256 ms
```

`bivium check` lists those files before they change, each with a fix:

```console
$ bunx bivium check --all
bivium can follow every file a test reaches
2 files no test reaches

no test reaches: a change runs the whole suite · 2 files in suite unit
  ├ README.md
    fix if a test reads or runs it, say so with `reads` or `@depends-on` in that
        test or what loads it; if none can observe it, list it in the suite's
        `nonInputs`, or delete it if it's dead
  └ vitest.config.ts
    fix if the runner loads it, name it in the suite's `wiring` (or `setup`, if
        it runs before every test), which makes the full run deliberate

✓ Check passes · checked in 254 ms
```

## A change no test reaches

To stop a change to a file no test reaches from running a whole suite,
set the suite's `root` and say what the other files are.

The orphan rule is why it runs.
It applies to a changed file under a suite's `root` that no test of the
suite reaches.
bivium takes such a file to be wired some other way,
such as a runner config or a setup file, so the whole suite runs.
The default `root` is the whole repository,
so any file bivium can't trace to a test runs the suite.
That misses no test, and it runs the suite for a README edit.

Set `root` on every suite to the directories its tests
and sources live in:

```ts
// bivium.config.ts
import { defineConfig } from "bivium";

export default defineConfig({
  suites: {
    unit: {
      tests: "tests/**/*.test.ts",
      run: "vitest run {files}",
      root: "tests",
      wiring: ["vitest.config.ts"],
    },
  },
  roots: ["src", "tests"],
  ignore: ["README.md"],
});
```

Then say what each remaining file is:

| You changed… | and want… | Use |
|:---|:---|:---|
| a file no test can observe: docs, stories, a changelog | nothing to run, unless some test imports it | `ignore` |
| a file under the suite's `root` only another tool reads: type-check inputs | nothing to run for this suite | the suite's `nonInputs` |
| a runner config or a second harness | the whole suite | the suite's `wiring` |
| a setup file the runner loads before every test, or what it imports | every test of the suite | the suite's `setup` |
| the selector's config, or its own code | everything | `self` (the config file always is) |
| a declaration file, in a suite that runs code | nothing | the suite's `types: false` |
| a types-only module only `import type` reaches, in a suite that runs code | nothing | the suite's `types: false`, and the module in its `nonInputs` |
| a file a test lists but doesn't read (a route, a story) | the test, when one is added or deleted | `// @lists <glob>` in the test |
| a file a build turns into what tests load | the tests that load the output | `edges` from the output to its inputs |

`roots` is the backstop.
A file outside `roots` that isn't ignored runs everything,
for wiring the graph can't see, such as a CI workflow.

### What `check` lists

`bivium check` lists every file under a suite's `root` that no test
reaches and the config doesn't exempt.
Each gets a fix chosen by what the file looks like: a test's snapshot,
a runner's config, or anything else.
Work through the list when adopting bivium.
After that, an entry that appears is a gap someone added.

### Paths a test spells

A test can depend on a file without bivium seeing it.
A file that reads the disk itself is unknown:
bivium counts it as depending on every change.
But a test that hands a path to the code under test reads nothing the
graph can see, as in `typecheck({ workspace: "tests/fixtures" })`.
Neither does a `hermetic` file that reads the path.

So `check` reads the string literals in each test,
and in the files the tests reach under a suite's `root`,
for repository paths.
A string with a slash is tried relative to the repository root,
as `join(root, "tests/fixtures")` spells one, and relative to the file.
A bare name is tried relative to the file,
as `new URL("fixtures", import.meta.url)` spells one.

`check` fails on a path whose change wouldn't select the tests that
reach the file.
The report names the `reads`, `edges` or annotation that declares it.
A path whose change runs the suite anyway doesn't fail:
one that `wiring` or `self` names, or one the orphan rule covers.
For that last kind, the unreached file's fix names where it's spelled.

`check` skips three kinds of string:

- strings inside brackets, as data: `["src/a.ts", …]`, `map["key"]`;
- the directories the file itself is in;
- paths outside the graph.

A path a test only names, such as an expected output,
takes `// @lists <path>`.

## Dead globs

A dead glob is a pattern that looks fine and never selects its file,
such as a typo'd `@depends-on`, or one that points only at files
bivium skips.
`check` looks for them.
It tests these patterns against every file git lists,
tracked or untracked, inside the roots or not:

- every `@depends-on`, `@reads`, `@lists`
  and `import.meta.glob` pattern;
- every `edges` and `reads` value;
- every suite's `setup`.

It reports a pattern with one of these problems:

| Problem | Means |
|:---|:---|
| matches nothing | No file matches: a typo or a stale path |
| matches only ignored files | Every match is ignored and outside the graph, so a change to one selects nothing |
| partly ignored | Some matches are ignored and outside the graph, and a change to those selects nothing |

```console
$ bunx bivium check
bivium can follow every file a test reaches
2 dead globs

dead glob: a change to what it matches selects nothing · 2 globs in 1 file
  ├ tests/a.test.ts:1  depends-on docs/**: matches only ignored files (1…
    fix point it at files the selector reads, or allowlist it in `deadGlobs`…
  └ tests/a.test.ts:2  reads src/tokns.css: matches nothing
    fix fix the path

✗ 2 dead globs · checked in 241 ms · --all for every file
```

A config value with captures (`$1`) is dead only when it matches nothing
for every file its key matches.
A key that matches no file the graph reads is reported too,
under the config's file.

Two cases aren't dead.
An ignored file the graph reads still starts a walk to the tests that
reach it.
A change outside the roots runs everything; `check` reports that apart,
as a [glob outside the roots](#globs-outside-the-roots).

A glob that's dead on purpose goes in `deadGlobs` with a reason:

```ts
deadGlobs: [
  {
    file: "tests/css/tokens.test.ts",
    glob: "docs/src/**",
    reason: "docs-only changes skip CI",
  },
],
```

## Globs outside the roots

A change to a file outside `roots` runs everything,
so a glob that points outside them never selects only its file's tests.
`check` fails on such a glob, in the same places it looks for dead ones,
and names the path to add to `roots`:

```console
$ bunx bivium check
bivium can follow every file a test reaches
1 glob outside roots

glob outside `roots`: a change to a match runs everything · 1 glob in 1 file
  └ tests/scripts/strings.test.ts:1  reads i18n/strings.json: 1 match outside…
  fix add `i18n` to `roots`: a change outside them runs everything

✗ 1 glob outside roots · checked in 261 ms · --all for every file
```

A match that's ignored, a `self` file or a suite's `wiring` doesn't
count: a change to it already does what the config says.

## Edits worth narrowing

`check` lists what can widen a plan;
`bivium cost` says which widenings your history paid for.
It replays recent commits through `plan` and ranks the files they
changed by the tests those changes ran:

```console
$ bunx bivium cost
src/utils/format.ts leads at 57% of 37.8 s of tests over 11 commits
since 2026-10-31 · 11 commits replayed · by recorded durations

  file                     changes  tests/change    time  share
  src/utils/format.ts            3           7.3  21.6 s    57%
  src/components/chart.ts        1           4.0  6.20 s    16%
  src/components/table.ts        3           4.0  3.72 s    10%
  src/utils/uid.ts               1           3.0  3.36 s     9%
  src/components/modal.ts        1           1.0  2.90 s     8%

✓ Replayed 11 of 11 commits · 82 ms
```

A row is costly when its file changes often (`changes`),
or reaches many tests when it does (`tests/change`).
Start at the top: tuning the first few rows saves the most.
`bivium why <test> <file> --format chain` shows how the file reaches one
of its tests.

| The top row is… | Try |
|:---|:---|
| a file outside `roots`, or one no test reaches, running everything | `ignore` it if no test can observe it; `nonInputs` if only another tool reads it; `wiring` to run only its suite |
| a lockfile or `package.json`, with a package no test imports | `inert` for a linter or formatter, `loadedByName` for what tests load by name ([Packages](config.md#packages-and-lockfiles)) |
| a hub many tests import, such as a barrel or a shared util | import the file itself rather than the barrel, or split the module, so each change reaches only its importers |
| a stylesheet, or another input of a generated file every page loads | a [narrower](api.md#narrowers) |
| a fixture or snapshot many tests read | `reads` scoped to the tests that read it |

`cost` plans each commit with the config it had,
so a fix shows in the ranking from its commit on.
A change to the config runs every suite in full,
so the config's own row counts those runs too.

## Related

- [Config](config.md): every key named here
- [CLI](cli.md): `check`, `why` and `graph`
- [Recipes](recipes.md): settings for common runners
- [Not supported](how-it-works.md#not-supported): what bivium leaves to
  other tools
