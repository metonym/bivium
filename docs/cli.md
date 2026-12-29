# CLI

The `bivium` command picks the tests a change needs, runs them,
and explains each choice.

```sh
bivium plan origin/main               # which tests this branch needs
bivium run --suite unit               # run the unit suite's selection
bivium why tests/Button.test.ts       # how a change reaches this test
```

It has seven commands:

| Command | What it answers |
| --- | --- |
| [`plan`](#plan) | which tests of each suite a change can reach |
| [`run`](#run) | whether one suite's selected tests pass, in its runner |
| [`record`](#record) | how long each test took, kept for the next plan's shards |
| [`why`](#why) | how a change reaches one test, edge by edge |
| [`check`](#check) | what makes plans wider than they need to be |
| [`graph`](#graph) | which files reach the most tests |
| [`cost`](#cost) | which files' edits ran the most tests, over recent history |

## plan

`plan` prints the tests each suite needs for the changes since a base.

```sh
bivium plan [base] [--json] [--github] [--list]
```

`base` defaults to the config's `base`,
else the upstream default branch.

On a terminal, each suite gets a verdict first:
how many of its tests run, and for how many changed files;
or that all of them run, or none, and why.
A gray line says what it planned against: the base, its merge base,
and the config file.
Lines for each other full-run cause,
package change and narrower note follow it.
Then a table counts the selected tests by folder,
and a last line says how many tests it planned and what that took:

```console
$ bunx bivium plan
3 of 12 tests run for 1 changed file (unit)
no tests run (e2e): no change reaches a test
since origin/main (merge base 6b844dd) · config bivium.config.ts

  directory      unit
  tests/*           2
  tests/css/        1
                 ────
  2 directories     3

✓ Planned 3 tests · 323 ms · --list for the files
```

Piped, run by a coding agent, or with `--list`,
it prints the files instead.
The first line says what it planned against: the base, its merge base,
how many files changed, and the config file.
Then each suite gets one line:

| Selection | Means |
| --- | --- |
| `none` | no test of the suite reaches a change |
| `3 of 12 files` | these tests reach a change; the files follow, one per line |
| `all 12 files (each reaches a change)` | every test reaches a change |
| `all (full run)` | a cause runs the suite in full; a `Full run:` line above names it |

Options:

- `--list` prints the files on a terminal too, as a pipe gets them.
- `--json` prints the plan as data, with the fields below.
- `--github` also writes each suite's selection to `$GITHUB_OUTPUT` as
  `<output>=all`, `none`, or the files separated by spaces.
  `<output>` is the suite's `output`, `<name>-tests` by default.
  When a selected test needs only some of its [cases](config.md#cases),
  it writes `<name>-cases` too: the case list `run` would pass,
  separated by spaces.
  A suite with [`shards`](config.md#shards-and-timings) also gets
  `<name>-matrix` and `<name>-shards`, below.

| Field | Holds |
| --- | --- |
| `base`, `mergeBase` | the base ref, and the merge base the working tree is compared with |
| `config` | the config file |
| `changed` | the files changed since the merge base |
| `suites` | each suite's selection: `{ mode: "all" }`, `{ mode: "none" }`, or `{ mode: "some", files }` |
| `cases` | per suite, each selected test that needs only some of its [cases](config.md#cases) → those cases; a test not listed runs every case |
| `totals` | how many test files each suite has |
| `reasons` | why a suite runs in full, as sentences |
| `causes` | the same reasons as data, each a `FullRunCause`: `{ kind, suites, file?, package?, narrower?, message }` |
| `packages` | a line per package a lockfile or `package.json` change changed: `bun.lock: svelte 5.1.0 → 5.2.0` |
| `narrowed` | what each [narrower](api.md#narrowers) returned |
| `shards` | per suite with `shards`, its shards: `[{ shard, files, estimatedMs }]`, the files longest first |
| `timings` | per suite with `shards`, what balanced them: `{ file, timed, medianMs, problem? }`, the timings file, how many of the split files it has, what a file without an entry counts as, and what's wrong with a file that doesn't parse |
| `results` | per suite with [`results`](config.md#results), what its store has of the selection: `{ file, selected, passed, problem? }`, the store, how many tests are selected, those that already passed on the same inputs, and what's wrong with a store that doesn't parse; every selected test still runs |

```sh
bivium plan origin/main --json
```

### Shards

For a suite with `shards`, `--github` writes the selection split for a
CI matrix, beside `<name>-tests`:

| Output | Holds |
| --- | --- |
| `<name>-matrix` | a JSON array, one entry per shard: `{"shard":1,"files":"a b"}`, the files separated by spaces, longest first |
| `<name>-shards` | how many shards: `0` when no test is selected |

```text
unit-tests=all
unit-matrix=[{"shard":1,"files":"tests/t1.test.js tests/t5.test.js"},{"shard":2,"files":"tests/t2.test.js tests/t7.test.js"},{"shard":3,"files":"tests/t3.test.js tests/t6.test.js tests/t4.test.js"}]
unit-shards=3
```

A selection of `all` lists every test of the suite in the matrix,
so each shard runs files it names.
`none` gives `[]` and `0`; a matrix with no entries is an error in
GitHub Actions, so the job skips on `0` ([CI](ci.md#shards)).
A value with a line break is written between delimiters,
as GitHub reads one.

On a terminal, `plan` shows each shard's file count and estimated time,
under a line that says what balanced them:

```console
$ bunx bivium plan origin/main
300 of 1200 tests run for 3 changed files
since origin/main (merge base 26a0b6c) · config bivium.config.json

  directory      tests
  tests/area2/     100
  tests/area5/     100
  tests/area8/     100
                 ─────
  3 directories    300

4 shards · target 40.0 s, max 4 · 297 of 300 files timed
  shard  files  estimate
      1     75    30.8 s
      2     74    30.8 s
      3     75    30.8 s
      4     76    30.8 s

✓ Planned 300 tests · 113 ms · --list for the files
```

The estimate is the sum of each file's recorded duration,
with the median for a file that has none.
With no durations recorded, the line says the split is by file count,
and the estimate reads `n/a`.
A timings file that doesn't parse counts as missing,
after a warning on stderr that names it and what's wrong:

```text
bivium plan: .bivium/timings/unit.json: not a version 1 timings file (expected { "version": 1, "files": { "<path>": <ms> } }); splitting by file count. Delete it, or rewrite it with bun test --timings=.bivium/timings/unit.json --update-timings
```

Past 8 shards, the rest are counted; `--json` has each.
Piped, or for an agent, each shard is a
line: `  shard 1: 75 files, 30.8 s`.

## run

`run` runs a suite's `run` command on the tests `plan` selects for it.

```sh
bivium run [base] [--suite <name>] [--no-skip]
```

- `--suite <name>` picks the suite.
  Default: the first one in the config.
- `--no-skip` also runs the tests that already passed on the
  same inputs.

The selected files go where the command says `{files}`, or at its end,
longest first by the suite's [`timings`](config.md#shards-and-timings),
so a runner that starts files in the order it's given starts the
slowest first.
Without a timings file, they go in path order;
with one that doesn't parse, too, after a warning on stderr.
When every test is selected, the suite's `root` goes there instead,
so a runner that would run every suite's tests runs only this one's;
`runAll` in the config replaces the command for that case.
When no test is selected, `run` skips the command and exits 0.
Otherwise it exits with the command's status.

When a selected test needs only some of its [cases](config.md#cases),
`run` writes the case list to a temporary file,
one repository path per line, and names it in the command's
`BIVIUM_CASES` variable.
The list holds every case each selected test needs,
so a test runs the cases it finds there.
Without `BIVIUM_CASES`, every case runs, as in a full run.

In a suite with [`results: "local"`](config.md#skip-locally),
`run` stores which tests passed, and outside CI leaves out a selected
test that already passed on the same inputs:

```text
unit: skipped 41 of 60 files that passed on the same inputs; --no-skip runs them
```

When it leaves out every one, it skips the command and exits 0.

On a terminal, it opens as `plan` does, names the suites it didn't run,
echoes the command, then closes with the result:

```console
$ bivium run main
1 of 2 tests run for 1 changed file (unit)
since main (merge base f601cb4) · config bivium.config.ts
running unit · 2 more suites: --suite=e2e, --suite=visual
$ bun test tests/unit/name.test.ts

…the runner's output…

✓ unit passed · 247 ms
```

Piped, or for a coding agent, it prints the plan as text,
then the runner's output.

```sh
bivium run --suite e2e
```

Ctrl-C reaches the runner too, as one job;
`run` waits for the runner to stop, says what stopped it, and exits 130:

```console
✗ unit stopped by Ctrl-C · 1.04 s
```

A second Ctrl-C, while the runner cleans up, kills it and exits at once.
`SIGTERM` reaches only `run`, which passes it to the runner,
and exits 143.
Piped, or for a coding agent, the line is on
stderr: `bivium run: unit stopped by Ctrl-C after 1.04 s`.

## record

`record` merges a run's test reports into a suite's
[timings file](config.md#shards-and-timings): the durations `plan`
splits shards by, and `run` orders files by.

```sh
bivium record <suite> <report…> [--json]
```

A report is JUnit XML or Playwright's JSON report;
`record` tells which from what the file holds, not its name.
Each runner writes one this way:

| Runner | Report |
| --- | --- |
| `bun test` | `--reporter=junit --reporter-outfile=report.xml` |
| Vitest | `--reporter=junit --outputFile=report.xml` |
| Jest | the jest-junit reporter, with `addFileAttribute: "true"` or `suiteNameTemplate: "{filepath}"`, so it names each test's file |
| Playwright | `--reporter=json`, with `PLAYWRIGHT_JSON_OUTPUT_FILE=report.json` |

A test file's duration is its suite's `time` in a JUnit report,
which counts its hooks and setup, or the sum of its test cases'
when no suite gives one.
In Playwright's report, it's the sum of every attempt in every project,
retries included, since the shard spent that time.
A test's title also names its case when the test is a sweep,
in either report: the case path itself,
or the one case path ending with the title,
as a sweep that registers one test per fixture page titles each test by
its page's file name.
A title no case, or two cases, match is left out
and named with the unmatched paths.
Each case's duration is recorded beside the files in the timings file,
smoothed and dropped as files are, and `plan` splits a sweep's cases
across its shards by them, an unrecorded case at their median.

A report names files as its runner saw them,
relative to where it ran or absolute, so each path is read as:

1. a test of the suite, as written, from the repository root;
2. absolute and under the root (`--cwd`), relative to the root;
3. absolute from another checkout, as another machine's runner writes
   it: its longest tail that's a test;
4. relative to a folder below the root,
   as a runner started in a package writes it:
   the one test whose path ends with it.

The folder the report is in doesn't count,
since CI downloads it wherever a step puts it.
A path two tests end with is left out, and so is one no test has;
a line on stderr names them.

Several reports are one run's shards.
A file runs in one shard, so each comes from the report that has it;
when two do, the larger counts.
Each recorded value then moves halfway to what the run measured,
so 10 to 30% of noise between runs doesn't reshuffle the next plan's
shards, and a file that got slower is 75% of the way there after
two runs.
A file this run has no measurement of keeps its value;
an entry for a file that isn't a test of the suite goes.
The file is written to a temporary file and renamed over the old one,
so a reader never sees half of it.

```console
$ bunx bivium record e2e shards/e2e-1/report.json shards/e2e-2/report.json
✓ Recorded 3 of 3 e2e tests · 3 new, 0 dropped · 19.1 s in …/timings/e2e.json
```

The line counts the tests recorded out of the suite's,
those with no entry before, the entries dropped,
and what the file's durations add up to.
On a terminal it fits 80 columns, the path cut from the left;
piped, or for a coding agent, the path is whole and there's no `✓`.

`--json` prints the same as data:

| Field | Holds |
| --- | --- |
| `ok` | `true`; a failure exits 2 with `error` instead |
| `suite`, `timings` | the suite, and its timings file |
| `reports` | each report: `{ file, format, tests }`, the format `junit` or `playwright`, and how many of the suite's tests it has |
| `summary` | `{ tests, recorded, new, kept, dropped, cases, totalMs }`: the suite's tests, those measured, those with no entry before, those kept unmeasured, the entries dropped, the sweep cases' recorded, new and dropped counts, and the file's total |
| `unmatched` | the paths the reports name that no test of the suite has |
| `results` | for a suite with `results`: `{ file, stored, left, missed, problem? }`, the store, the tests stored, those that ran and weren't, and those that failed on inputs they had passed on |

For a suite with [`results`](config.md#results),
`record` also stores each test that passed, by its inputs,
and says how many it stored and left out.
Pass it every report of the run, from the checkout the tests ran in:
a report it isn't given can hold a failure it then can't see.
A test that failed on inputs it had passed on is named on stderr,
and its stored pass goes:

```text
bivium record: tests/a.test.ts failed on inputs it passed on before: skipping it would have missed this
```

`record` exits 2, and leaves the timings file as it was,
for a report it can't read (`BV_REPORT_UNREADABLE`),
one that's neither format (`BV_REPORT_UNRECOGNIZED`),
or one that names tests but none of the suite's (`BV_REPORT_NO_TESTS`),
such as jest-junit's default, which names `describe` blocks, not files.
It names every such report at once:

```text
bivium record: shards/e2e-3/report.json: no such file
bivium record: timings.json: JSON, but not Playwright's report: it has no suites; record reads JUnit XML (bun test --reporter=junit, Vitest's junit reporter, jest-junit) and Playwright's JSON reporter
```

## why

`why` shows the shortest chain of edges from a changed file to a test.
An edge is one link the graph follows,
such as an import or a `page.goto()`.

```sh
bivium why <test> [file] [--base <ref>] [--format <f>] [--all] [--json]
```

Each edge in the chain names what spells it and the line it's on.
A last line counts the other changes that reach the test.
Options:

- `file` starts the chain at this file instead of a changed one.
- `--base <ref>` sets the base to diff against.
- `--format <f>` picks the layout, from the table below.
- `--all` shows every change's chain, not only the shortest.
- `--json` prints the chain as data, as `--format json` does.

| Format | Shows |
| --- | --- |
| `tree` | the default: the chain drawn from the test down to the change |
| `chain` | the chain read from the change to the test |
| `source` | each hop's line of source |
| `json` | the chain as data |

A test that isn't selected gets a line saying so,
naming the suite's [non-input](config.md#noninputs) where a chain stops.
Given a `file`, `why` also counts the tests that file's chains reach,
and names one.

```sh
bivium why tests/Button.test.ts src/Button.svelte --format chain
```

[Reading `why`](#reading-why) has real output of each format.

## check

`check` lists what makes plans wider than they need to be,
each with where it is and how to fix it.

```sh
bivium check [--base <ref>] [--max-unknown <n>] [--all] [--json]
```

A node is a file, a barrel name, or a package in the graph.
A node has unknown dependencies (an unknown) when bivium can't read all
it depends on, such as an import it can't resolve or a read from disk.
Every test that reaches one runs on every change.
A changed file under a suite's `root` that no test reaches runs the
whole suite: the orphan rule.

`check` leads with a verdict: how many files it can't follow,
and how many tests those run on every change.
A gray line counts the rest.
Then each cause gets a section: the cause, how many,
up to three places it's at, and its fix once.
A place whose fix differs carries its own.
A last line says whether the check passes, and what failed:

```console
$ bunx bivium check
2 files bivium can't follow send 2 tests to every change

reads the disk without @depends-on · 2 files
  ├ test/u.test.js:1
  └ test/w.test.js:1
  fix name what it reads: `// @depends-on <glob>`, or `// @reads <glob>` for…

unresolved relative import · 1 import in 1 file
  └ test/u.test.js:2  "./gone.js"
  fix no file at that path: fix the import, or add an `edges` entry if a build…

✓ Check passes · checked in 152 ms · --all for every file
```

The sections cover:

- every unknown a test reaches, by cause,
  with where and how to fix each;
- unknowns no test depends on, apart and not counted toward
  `--max-unknown`: plans only run tests, so these widen nothing;
- files under a suite's `root` that no test reaches,
  each with a fix
  (see [A change no test reaches](tuning.md#a-change-no-test-reaches));
- `tsconfig.json` files that don't parse;
- [dead globs](tuning.md#dead-globs);
- [globs that match files outside `roots`](tuning.md#globs-outside-the-roots);
- repository paths a test spells that nothing declares.

`check` exits 1 on any of these:

- more than `n` unknowns reach a test, with `--max-unknown <n>`;
- with `knownUnknowns` set, an unknown a test reaches that it doesn't
  list, or an entry whose dependencies are all known;
- a dead glob `deadGlobs` doesn't allow,
  or a `deadGlobs` entry that matches none;
- a glob that matches files outside `roots`;
- a repository path a test spells that nothing declares.

Options:

- `--all` lists every place, and each fix whole.
  `--json` has the rest, such as the tests each unknown runs.
- `--max-unknown <n>` fails when more than `n` unknowns reach a test.
- `--base <ref>` sets the base.
  Default: `HEAD`.
- `--json` prints the report as data.
  `ok` matches the exit status, and `summary` holds the counts the text
  leads with.

```sh
bivium check --max-unknown 0
```

## graph

`graph` shows, for each file, how many of a suite's tests a change to it
selects: its fan-in.

```sh
bivium graph [--suite <name>] [--top <n>] [--json]
```

For each suite it lists the `n` files that reach the most tests,
and how all files spread from reaching none to reaching every test.
Tests that run on any change are left out and counted apart.
A few hub files that reach most tests are what make plans wide.
Options:

- `--suite <name>` shows only this suite.
  Default: every suite.
- `--top <n>` sets how many files to list per suite.
  Default: 10.
- `--json` prints each suite's `total` and `everyChange` tests,
  and every node with its `imports` and `importers` (its file edges),
  its `fanIn` per suite, and whether it's `unknown`.

```sh
bivium graph --suite e2e --top 5
```

## cost

`cost` replays recent commits through `plan` and ranks the files they
changed by the tests those changes selected.

```sh
bivium cost [--since <date|rev>] [--suite <name>] [--limit <n>] [--no-narrowers] [--json]
```

Each commit in the window is planned against its first parent,
as a push of it is, with the config the commit had:
the same selection `plan` makes, narrowers
and
[edits only some files can see](how-it-works.md#edits-only-some-files-can-see)
included.
Nothing runs.
Each selected test is credited to the changed files that reach it,
split equally when several
do ([what `cost` counts](how-it-works.md#what-cost-counts)).
[Tuning a plan](tuning.md#edits-worth-narrowing) uses the ranking.

On a terminal, a verdict leads: the file that cost the most, its share,
and the total.
A gray line says the window, how many commits it replayed and skipped,
and whether it ranked by recorded durations or by test count.
Then a table ranks the files:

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

| Column | Means |
| --- | --- |
| `changes` | the replayed commits that changed the file |
| `tests/change` | the tests each of those changes reached, on average, a test another changed file also reached counted whole |
| `time` or `runs` | its part of the tests run: recorded time, or test runs |
| `share` | that part, of the window's total |

It ranks by time when every suite it counts has a
[timings file](config.md#shards-and-timings) with durations in it,
and by test runs otherwise, since seconds and counts don't add;
the gray line names the suites with none.
A file whose changes selected no test isn't listed; `--json` has it.
Piped, or for a coding agent, the paths are whole,
and the last line has no `✓`.

Options:

- `--since <when>` starts the window after a revision,
  or at a date git reads, as `2026-09-01` or `"2 weeks ago"`.
  Default: 30 days ago.
- `--suite <name>` counts only this suite's tests.
  Default: every suite.
- `--limit <n>` sets how many files to list, 0 for all.
  Default: 20.
- `--no-narrowers` skips the [narrowers](api.md#narrowers):
  a change one would narrow counts every test the graph reaches through
  it, so its file's counts are an upper bound,
  and a gray line under the window says so.
  A narrower that compiles each commit can take most of a replay;
  one that keeps its compiles [per tree](api.md#work-per-tree) needs
  this less.
- `--json` prints every file as data, with the fields below.

| Field | Holds |
| --- | --- |
| `ok` | `true`; a failure exits 2 with `error` instead |
| `window` | `{ since, after?, revision?, commits }`: `--since` as given, the date or the commit it resolved to, and the commits in the window |
| `replayed` | how many commits it planned |
| `skipped` | each commit it couldn't plan: `{ commit, message }` |
| `suites`, `by` | the suites counted, and `durations` or `count` |
| `narrowers` | `ran`, or `skipped` with `--no-narrowers` |
| `total` | `{ testRuns, costMs? }`: what the window ran |
| `files` | each changed file, costliest first: `{ file, changes, testsPerChange, testRuns, costMs?, shareRatio, upperBound? }` |

`costMs` is there when it ranks by time,
and `upperBound: true` for a file a skipped narrower would
have narrowed.

```sh
bivium cost --since v2.4.0 --suite e2e --json
```

A commit whose config doesn't load is skipped, and counted,
with the config's error; so is one with no config.
The history comes from two git calls for the whole window,
and each file from git's objects, never the working tree.
The [extraction cache](config.md#plans-and-the-cache) keeps a file's
imports by its content, so a replay reads each version of a file once,
and a warm one reads none.
A replay of 606 commits of a 2,600-file repository takes 9.7 s warm
and 11.1 s cold, most of it building and walking each commit's graph.
A narrower adds what it does per commit: over 80 commits,
40 of them stylesheet edits, a narrower whose compile takes 100 ms took
the replay from 121 ms with `--no-narrowers` to 9.25 s compiling both
trees of each commit, and to 942 ms keeping a compile per tree,
of 7 distinct ones.

## Options for every command

These work with every command, before or after it:

- `--config <file>`: the config file.
  Default: `bivium.config.{ts,mts,mjs,js,json}`.
- `--cwd <dir>`: the repository.
  Default: the current directory.
- `--no-cache`: read every file, and skip the extraction cache.
- `--color` or `--no-color`: force color on or off.
  Default: on when stdout is a terminal and no coding agent runs it;
  `NO_COLOR` and `FORCE_COLOR` are read too.
- `--help` or `-h`: print usage.
- `--version` or `-v`: print the version.

An option takes its value as `--flag value` or `--flag=value`.
A switch such as `--json` also takes `=true` or `=false`.
A path can be repo-relative, relative to the current directory
(`./tests/a.test.ts`), or absolute.

An unknown command, option, suite, test, or `--format` is an error.
The message names what's close, when something
is: `unknown option --jsno (did you mean --json?)`.

## Exit status

The exit status says how a command ended:

| Status | Means |
| --- | --- |
| 0 | done |
| 1 | `check` found problems |
| 2 | a usage, configuration, or git error |

`run` exits with its command's status.

## JSON and errors

Every JSON output carries `schemaVersion`, which is `1`.
Dropping or retyping a field bumps it; adding a field doesn't.

With `--json`, an error goes to stdout as JSON too,
so a pipeline that parses stdout gets an object either way:

```json
{ "schemaVersion": 1, "error": { "kind": "git", "code": "BV_GIT_NO_BASE", "message": "bivium: no commit nosuchref here to diff against: fetch it." } }
```

`kind` says what to do about it:

| `kind` | Means |
| --- | --- |
| `usage` | bivium was called wrong |
| `config` | the config can't be read or is invalid; the message names the file and lists every unknown key at once |
| `git` | the base or its history is missing, or git refused, in its own words |
| `other` | a failure bivium didn't name |

`code` names the failure, such as `BV_UNKNOWN_OPTION`
or `BV_CONFIG_INVALID`.
A code never changes meaning.
The `BiviumErrorCode` type lists them all, each with what it means.
From the library, `plan()` throws a `BiviumError` with the same `code`
and `kind`.

## From an agent

Each command has a JSON form that answers one question:

- `bivium plan --json` gives the selection per suite and why:
  `causes` (typed) for each full run, `totals` for the scale,
  and `changed`, `base`, and `mergeBase`.
- `bivium why <test> --format json` gives the chain from a change to
  a test.
  Each link has a `kind`, such as `import` or `goto`, and an `at`,
  as `file:line`.
- `bivium check --json` gives `ok` and a `summary` of what widens plans,
  then each node with a `fix`.
- `bivium record <suite> <report…> --json` gives a `summary` of what it
  recorded, and the `unmatched` paths it left out.
- `bivium cost --json` gives each changed file's `testRuns`
  and `shareRatio` over the window, costliest first.

Read the exit status first: 0 done, 1 `check` found problems,
2 an error.
On 2, the JSON has `error.kind` and `error.code`.

## Reading `why`

`why` names each edge by what spells it:

| Edge | Spelled by |
| --- | --- |
| `import` | any other import: static, dynamic, `require()`, `vi.mock()`, `jest.mock()` or `mock.module()` |
| `type` | an `import type`, `export type … from`, a JSDoc type, or an edge to or from a declaration file |
| `setup` | a suite's setup file |
| `goto` | a page `page.goto()` opens |
| `html` | a module an HTML page loads: `script[src]`, `link[href]`, `iframe[src]` or an inline script's import |
| `name`, `export` | a named import bound to a barrel name, and the file that exports it |
| `glob` | `import.meta.glob` |
| `depends-on`, `reads`, `lists` | the annotations |
| `edges` | the config's `edges` |

A barrel is a module made only of re-exports, such as `src/index.js`.
A named import from one depends on a barrel name,
such as `src/index.js#AccordionItem`,
and through it on that name's file alone,
so a change to another export doesn't select it.

The same test in each format:

```console
$ bunx bivium why e2e/accordion.test.ts
e2e/accordion.test.ts
└─ goto    e2e/fixtures/accordion.html             e2e/accordion.test.ts:13
   └─ html    e2e/fixtures/accordion.ts            e2e/fixtures/accordion.html:10
      └─ import  e2e/fixtures/Fixture.svelte       e2e/fixtures/accordion.ts:1
         └─ name    src/index.js#AccordionItem     e2e/fixtures/Fixture.svelte:2
            └─ export  src/AccordionItem.svelte    src/index.js:2
               ● changed
+ 1 more change reaches this test: css/_accordion.scss (--all shows each chain)

$ bunx bivium why e2e/accordion.test.ts --format chain
src/AccordionItem.svelte changed
  exported as AccordionItem  src/index.js:2
  imported by                e2e/fixtures/Fixture.svelte:2
  imported by                e2e/fixtures/accordion.ts:1
  loaded by page             e2e/fixtures/accordion.html:10
  opened by                  e2e/accordion.test.ts:13  ← selected
+ 1 more change reaches this test: css/_accordion.scss (--all shows each chain)

$ bunx bivium why e2e/accordion.test.ts --format source
selected: e2e/accordion.test.ts ← src/AccordionItem.svelte (5 hops)

  --> e2e/accordion.test.ts:13  goto
13 | await page.goto("/accordion.html");
  --> e2e/fixtures/accordion.html:10  html
10 | <script type="module" src="./accordion.ts"></script>
  --> e2e/fixtures/accordion.ts:1  import
 1 | import Fixture from "./Fixture.svelte";
  --> e2e/fixtures/Fixture.svelte:2  name
 2 | import { Accordion, AccordionItem } from "carbon-components-svelte";
  --> src/index.js:2  export
 2 | export { default as AccordionItem } from "./AccordionItem.svelte";
  ● src/AccordionItem.svelte: changed
+ 1 more change reaches this test: css/_accordion.scss (--all shows each chain)
```

A test that depends on every change reaches an unknown.
For one, `chain` says why, where, and how to fix it, as `check` does:

```console
$ bunx bivium why tests/e2e.test.ts --format chain
tests/e2e.test.ts runs on every change
  because scripts/launcher.js:10  unresolved "./cli-entry.js"
    fix: no file at that path: fix the import, or add an `edges` entry if a build generates it
  reached via scripts/launcher.js
    depended on by  scripts/build.ts:1
    depended on by  tests/e2e.test.ts:2  ← selected
```

## Related

- [CI](ci.md): planning in GitHub Actions
- [Tuning a plan](tuning.md): fixing what `check` reports
- [API](api.md): the same plan from code
- [Not supported](how-it-works.md#not-supported): what bivium leaves to
  other tools
