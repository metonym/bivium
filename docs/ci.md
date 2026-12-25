# CI

In CI, bivium plans in a job of its own, before any install,
and hands each test job its suite's selection.
A job whose selection is `none` doesn't run.

```yaml
jobs:
  plan:
    runs-on: ubuntu-latest
    outputs:
      unit: ${{ steps.plan.outputs.unit-tests }}
      e2e: ${{ steps.plan.outputs.e2e-tests }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          # History back to the merge base; see "The checkout" below.
          fetch-depth: 0
          filter: blob:none
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
      - id: merge-base
        run: echo "sha=$(git merge-base origin/main HEAD)" >> "$GITHUB_OUTPUT"
      - uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/cache
          key: bivium-${{ steps.merge-base.outputs.sha }}
          restore-keys: bivium-
      - id: plan
        # --bun: run on Bun, which loads a TypeScript config whatever Node
        # the runner has.
        run: bunx --bun bivium plan origin/main --github
  unit:
    needs: plan
    if: needs.plan.outputs.unit != 'none'
    runs-on: ubuntu-latest
    steps:
      # …install, then run all tests or the selected files:
      - run: bunx vitest run ${{ needs.plan.outputs.unit != 'all' && needs.plan.outputs.unit || '' }}
```

`--github` writes each suite's selection to a step output named
`<suite>-tests`, such as `unit-tests`;
a suite's `output` key renames it.
The value is `all`, `none`, or the selected files, separated by spaces.
The `unit` job skips on `none`, runs every test on `all`,
and otherwise passes the files to Vitest.

A suite whose selected tests need only some of their
[cases](config.md#cases) also gets `<suite>-cases`: the case paths,
separated by spaces.
A job that runs the runner itself writes them to a file, one per line,
and names it in `BIVIUM_CASES`; when the output is empty,
it sets nothing, and every case runs:

```yaml
      - run: |
          if [ -n "$CASES" ]; then
            printf '%s\n' $CASES > "$RUNNER_TEMP/cases.txt"
            export BIVIUM_CASES="$RUNNER_TEMP/cases.txt"
          fi
          bunx playwright test ${{ needs.plan.outputs.e2e != 'all' && needs.plan.outputs.e2e || '' }}
        env:
          CASES: ${{ needs.plan.outputs.e2e-cases }}
```

The `plan` job passes it on as it does the selections,
under `outputs`: `e2e-cases: ${{ steps.plan.outputs.e2e-cases }}`.

Three decisions shape the workflow: the checkout, the cache,
and the cost of a plan.
A suite too slow for one job can also run in [shards](#shards).

## The checkout

A plan compares the branch with its merge base:
the commit where the branch forked from the base branch.
So the job needs the history back to that commit,
not only the commit under test.

`actions/checkout` fetches one commit by default (`fetch-depth: 1`),
with no base branch.
The plan then stops and names what's missing.
Without the base, it prints the first line;
with the base but not the history back to the fork, the second:

```text
bivium: no commit origin/main here to diff against: fetch it. The clone is shallow: fetch the history (actions/checkout: `fetch-depth: 0`).
bivium: origin/main and HEAD share no commit here, so there's no merge base to diff against. The clone is shallow: fetch the history (actions/checkout: `fetch-depth: 0`).
```

`fetch-depth: 0` fetches every commit.
Only a job that plans needs it.
A job that runs every test anyway, such as a push to the default branch,
can keep one commit:

```yaml
fetch-depth: ${{ github.event_name == 'pull_request' && '0' || '1' }}
```

Git stores history as three kinds of object:

- **commits**;
- **trees**: each directory's file names,
  with the ID of each file's content;
- **blobs**: the contents.

A plan needs the commits, to find the merge base, and the trees,
to list what changed.
It needs few blobs: the working tree's, which the checkout has,
and the merge base's version of a few changed files.
Those are a lockfile, a `package.json`, a `tsconfig.json`,
a barrel (a module made only of re-exports),
and what a [narrower](api.md#narrowers) reads.
So pick the clone by how big the history is:

| History | Checkout | What a plan pays |
| :--- | :--- | :--- |
| Small: a full clone takes a second or two | `fetch-depth: 0` | Nothing more: every old version is already on disk |
| Large: years of commits, big files | `fetch-depth: 0` and `filter: blob:none` | A fetch from the remote for the old versions it reads, when a change needs any: about a second, sometimes several |

`filter: blob:none` makes a partial clone: every commit and tree,
and only the blobs the checkout needs.
Git fetches any other blob when something reads it,
and fetches for reads made at once run in parallel.
On a large history, the old contents are most of the download,
and the filter skips them.
On a small one, the filter costs a round trip to the remote for contents
a full clone has for free.

## The cache

The cache holds what bivium extracted from each file,
its imports and annotations, keyed by the file's git blob.
A warm plan reads only the files a branch changed.

Key the cache on the merge base.
A pull request can restore caches from the default branch,
and the default branch's run at the merge base is the one to hit.
`restore-keys: bivium-` falls back to the newest cache
when no key matches exactly.

The cache lives in `node_modules/.cache/bivium`
when `node_modules` exists, and in `.bivium/cache` otherwise.
The plan job runs before any install, so its cache is `.bivium/cache`.
bivium writes a `.gitignore` there, so the cache never shows up as
a change.

## A push to the default branch

A pull request plans against its merge base.
A push to the default branch has no branch to compare,
and planning it against `origin/main` selects nothing.
Plan it against the last commit whose run of this workflow passed:
the tests its changes reach run, and so does any test that failed since,
whose inputs a later push didn't touch.
`github.event.before`, the commit before the push, would miss that test,
and the branch would stay red without it running.

```yaml
  plan:
    permissions:
      contents: read
      actions: read
    steps:
      # …checkout with history, as above
      - id: base
        # The newest commit whose run of this workflow passed on main;
        # with none yet, the first commit, so every suite runs.
        run: |
          sha=$(gh run list --workflow "$WORKFLOW" --branch main \
            --status success --limit 1 --json headSha --jq '.[0].headSha')
          echo "sha=${sha:-$(git rev-list --max-parents=0 HEAD | tail -n 1)}" >> "$GITHUB_OUTPUT"
        env:
          GH_TOKEN: ${{ github.token }}
          WORKFLOW: ${{ github.workflow }}
      - id: plan
        run: bunx --bun bivium plan "$BASE" --github
        env:
          BASE: ${{ github.event_name == 'push' && steps.base.outputs.sha || 'origin/main' }}
```

`actions: read` lets the token list the workflow's runs.
On a run of green pushes, each plans against the one before it,
so a push runs only what it changed;
on one repository's 53 pushes in a row,
that was 22 to 27% of a full run's unit test time
and 34 to 39% of its end-to-end time.
A push after a red one reruns both pushes' changes.

## Shards

A suite with [`shards`](config.md#shards-and-timings) gets its selection
split by recorded durations, one shard per job.
The plan job restores the timings file before it plans,
and a matrix job runs one shard each.
For a Bun suite, `bun test --update-timings` records the durations;
for any other runner,
see [another runner's durations](#another-runners-durations):

```yaml
jobs:
  plan:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      actions: read
    outputs:
      unit-matrix: ${{ steps.plan.outputs.unit-matrix }}
      unit-shards: ${{ steps.plan.outputs.unit-shards }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          filter: blob:none
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
      - uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/timings
          key: bivium-timings-${{ github.run_id }}
          restore-keys: bivium-timings-
      # …the base step from "A push to the default branch"
      - id: plan
        # A push plans against the last green commit, so it runs, and
        # records, the tests its changes reach.
        run: bunx --bun bivium plan "$BASE" --github
        env:
          BASE: ${{ github.event_name == 'push' && steps.base.outputs.sha || 'origin/master' }}
  unit:
    needs: plan
    if: needs.plan.outputs.unit-shards != '0'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
    strategy:
      fail-fast: false
      matrix:
        include: ${{ fromJSON(needs.plan.outputs.unit-matrix) }}
    name: unit (shard ${{ matrix.shard }})
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
      - run: bun ci
      # This shard's durations alone, in a file of its own.
      - run: bun test --parallel --timings="$RUNNER_TEMP/timings.json" --update-timings ${{ matrix.files }}
      - if: github.ref == 'refs/heads/master'
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: timings-unit-${{ matrix.shard }}
          path: ${{ runner.temp }}/timings.json
  timings:
    needs: unit
    if: github.ref == 'refs/heads/master'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    # The cache and artifacts take the runner's own token, not this one.
    permissions: {}
    steps:
      - uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/timings
          key: bivium-timings-${{ github.run_id }}
          restore-keys: bivium-timings-
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          pattern: timings-unit-*
          path: shards
      # Each shard's durations over the last ones, so a test this run
      # didn't select keeps its entry.
      - run: |
          file=.bivium/timings/unit.json
          mkdir -p .bivium/timings
          [ -f "$file" ] || echo '{"version":1,"files":{}}' > "$file"
          jq -s '{version: 1, files: (map(.files) | add)}' "$file" shards/*/timings.json > merged.json
          mv merged.json "$file"
      - uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/timings
          key: bivium-timings-${{ github.run_id }}
```

Each action is pinned to a release's commit, with the version beside it:
a tag can be moved, a commit can't.
The `unit` job skips when `unit-shards` is `0`:
GitHub Actions fails a job whose matrix has no entries,
and a job-level `if` skips it before the matrix is read.
Each shard's `files` are explicit, even on a full run,
so the same job runs any runner:
`npx playwright test ${{ matrix.files }}` balances Playwright the
same way.
The files come longest first, so `bun test --parallel` starts the
slowest first within the shard too.

A cache entry can't be overwritten, so each run saves under its own key,
and `restore-keys` picks the newest.
A pull request restores what the default branch saved,
and only the default branch saves, so a branch's runs can't skew the
durations another branch splits by.

Without a timings file, a count splits by file count,
and a target takes `max` shards.
Each run on the default branch records the tests it ran,
and later plans balance by them.

### Another runner's durations

A runner other than `bun test` writes a report instead,
and [`bivium record`](cli.md#record) merges every shard's into the
timings file.
For a Playwright suite `e2e`, whose `e2e-matrix`
and `e2e-shards` the plan job passes on as it does `unit`'s.
Each matrix entry names its shard's sweep cases in `cases`,
an object mapping each sweep test file to its cases on this shard,
space-joined (`{}` when none were split).
A job writes each test's entry to that test's cases file;
a suite with one sweep test writes that entry, as here:

```yaml
  e2e:
    needs: plan
    if: needs.plan.outputs.e2e-shards != '0'
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: read
    strategy:
      fail-fast: false
      matrix:
        include: ${{ fromJSON(needs.plan.outputs.e2e-matrix) }}
    name: e2e (shard ${{ matrix.shard }})
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
      - run: bun ci
      - run: bunx playwright install --with-deps chromium
      - run: |
          if [ -n "$CASES" ]; then
            printf '%s\n' $CASES > "$RUNNER_TEMP/cases.txt"
            export BIVIUM_CASES="$RUNNER_TEMP/cases.txt"
          fi
        env:
          CASES: ${{ matrix.cases['e2e/sweep.test.ts'] }}
      - run: bunx playwright test --reporter=json ${{ matrix.files }}
        env:
          PLAYWRIGHT_JSON_OUTPUT_FILE: ${{ runner.temp }}/report.json
      # Uploaded when a test fails too: its durations still count.
      - if: ${{ !cancelled() && github.ref == 'refs/heads/master' }}
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: report-e2e-${{ matrix.shard }}
          path: ${{ runner.temp }}/report.json
  timings:
    needs: e2e
    if: ${{ !cancelled() && github.ref == 'refs/heads/master' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
    steps:
      # record reads the config, and the suite's tests, to drop a deleted
      # test's entry.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
      - uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/timings
          key: bivium-timings-${{ github.run_id }}
          restore-keys: bivium-timings-
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          pattern: report-e2e-*
          path: reports
      - run: bunx --bun bivium record e2e reports/*/report.json
      - uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/timings
          key: bivium-timings-${{ github.run_id }}
```

The checkout needs no history: `record` lists the files,
and diffs nothing.
With several suites, one `timings` job runs `record` for each,
or the Bun step above for a Bun suite, then saves once,
since a run's cache key can be saved only once.
Vitest and Jest write JUnit XML the same way
([`record`](cli.md#record) has each runner's flags).

`record` and `--update-timings` differ in how a value changes:
`record` moves each entry halfway to what the run measured,
so one slow run doesn't reshuffle the next plan's shards,
and drops a deleted test's entry; `--update-timings` writes what the
last run took, and the merge above keeps every entry.
A Bun suite can use `record` too:
`bun test --reporter=junit --reporter-outfile=report.xml` writes a
report it reads.

## Stored results

A second push to a pull request reruns every test the branch's changes
reach, though most passed on the push before.
A suite with [`results: "shadow"`](config.md#results) counts them:
`plan` reads the store the last push saved, and `record` adds to it.
Every selected test still runs.

The plan job restores the store before it plans,
in the `plan` job above:

```yaml
      - uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/results
          key: bivium-results-${{ github.run_id }}-${{ github.run_attempt }}
          restore-keys: bivium-results-
```

Each test job uploads its report on a pull request too, pass or fail,
and one job records them all:

```yaml
  results:
    needs: e2e
    if: ${{ !cancelled() && github.event_name == 'pull_request' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
      - uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/results
          key: bivium-results-${{ github.run_id }}-${{ github.run_attempt }}
          restore-keys: bivium-results-
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          pattern: report-e2e-*
          path: reports
      - run: bunx --bun bivium record e2e reports/*/report.json
      - uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
        with:
          path: .bivium/results
          key: bivium-results-${{ github.run_id }}-${{ github.run_attempt }}
```

Only pull requests save a store, since a pull request's tests reach
files only it has changed: no other branch has run them on the
same inputs.
GitHub keeps a cache a `pull_request` run saves to that pull request,
so a fork can't store a pass for anyone else.
Don't save the store from `pull_request_target` or `workflow_run`:
those save it for the default branch, where every branch restores it.

The key holds the runtime's version, so plan and record on the same one,
or no stored pass ever matches.

## What a plan costs

Measured on an Apple M-series laptop under load
(median of five, wall time):

| Repository | Files | Bun, no cache | Bun, warm | Node 24, no cache | Node 24, warm | Cache |
|:---|---:|---:|---:|---:|---:|---:|
| carbon-components-svelte | 4,680 | 0.15 s | 0.09 s | 0.27 s | 0.13 s | 452 KB |
| generated TypeScript, 23 MB | 7,000 | 0.14 s | 0.08 s | 0.30 s | 0.12 s | 896 KB |

At this size the cache saves under 0.2 s, so it's optional.
Bun plans a cold repository in about half the time Node 24 takes,
so `bunx --bun` pays for itself.
Planning inside a test job, with no extra job and no install,
costs well under a second.
A cold plan of the generated repository peaks at 88 MB of RSS on Bun
and 124 MB on Node.

## Related

- [CLI](cli.md): `plan --github` and the other commands
- [Config](config.md): a suite's `output`, `shards` and `timings`,
  and `cache`
- [How it works](how-it-works.md): what a plan reads
- [Not supported](how-it-works.md#not-supported): what bivium leaves to
  other tools
