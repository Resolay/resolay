# Contributing to Resolay

Bug reports, fixes, and features are welcome. Report a security problem privately, as [SECURITY.md](SECURITY.md) describes, and not in a public issue.

## Set up

You need Node.js at the version in [`.nvmrc`](.nvmrc) and pnpm at the version in the `packageManager` field of [`package.json`](package.json). `pnpm test` starts an embedded Postgres 18, so it needs no Docker.

```sh
pnpm install
pnpm check
pnpm test
pnpm --filter @resolay/schema openapi   # regenerate packages/schema/openapi.json
pnpm --filter @resolay/server db:generate   # generate a migration after changing apps/server/src/db/schema.ts
pnpm build   # build the packages, the server, and the web app
pnpm docs:build   # build the documentation site from docs/
```

Run `pnpm check` after a change. Vite+ runs the `lint` and `typecheck` scripts in parallel.

The browser tests need Docker with CPU and memory limits. Rootless Docker requires cgroup v2 and systemd for these limits. This runs those of the [full checks](#the-full-checks), in Chromium, Firefox and WebKit:

```sh
scripts/e2e.sh
```

The script passes its arguments to `playwright test`, so `scripts/e2e.sh first-run` runs one file and `scripts/e2e.sh --project=firefox` one browser. It builds an image from your working tree, uncommitted changes included, with the browsers and the built app, and runs the tests in one container on a private internal network with no outbound route. The container uses GLib's base network monitor so WebKit starts online and Playwright can switch it offline and back. The script returns the exit code of the tests. Whether they pass, fail or are interrupted, it removes the container, network and image, and fails when it cannot. A failed local run leaves its logs and traces in a new folder under `test-results`, which its last line names. Docker keeps the build cache.

| Variable      | Default | Sets                                                           |
| ------------- | ------- | -------------------------------------------------------------- |
| `E2E_CPUS`    | `4`     | The CPU limit, capped by default at the number Docker reports  |
| `E2E_MEMORY`  | `4g`    | The memory that the container may use                          |
| `E2E_TIMEOUT` | `30m`   | The deadline for the build and tests together (exit code 124)  |
| `E2E_SHARDS`  | `1`     | The parts the tests are split into, which run at the same time |
| `E2E_PART`    | `1/1`   | Which share of the tests to run, such as `2/4`                 |

The full checks repeat the browser tests that changed since the previous release in Chromium, with three seeds that delay API responses. Copy the command from the job log to repeat a run, or choose a test by its first line with `E2E_DELAY_SEED=4 scripts/e2e.sh --project=workspace board-card-drag.spec.ts:289`.

The `first run` tests set up the workspace through its setup page, so they run first. Every other project except `authentik checklist` starts after the `workspace setup` project, which creates the workspace and its first admin through the API when `first run` did not, and turns the admin's two-factor authentication off when `first run` stopped with it on. A failing first-run test therefore skips nothing else.

If a browser job fails in CI, look for its files under **Artifacts**, for example `e2e-failures-workspace-2`. Choose **Re-run failed jobs** to repeat the failed jobs and the `e2e` check.

The root commands `test`, `typecheck`, `build`, `api:check`, `formal`, `preflight` and `docs:build`, and the browser tests run through `scripts/clean-run.ts`, which gives each run its own temporary directory. After the run it ends the processes that are still in the runner's process group and removes the directory, and it fails a passing run when it had to end a process or cannot remove the directory. It does not look for processes that started a group of their own, as Postgres backends do.

The directory lies in `TMPDIR`, or on disk in `~/.cache/resolay` when `TMPDIR` is not set or is in memory. A `vitest` or `playwright` started directly gets a directory there in the same case. When a run is stopped with `SIGKILL`, a later run that uses `~/.cache/resolay` removes its directory there once the run and its process group have ended; a directory left in a `TMPDIR` that you chose stays.

All of these commands except `docs:build` take one of the places that the checkouts of one user share, one for each 8 GB of memory, and wait for a free one. A command that another one starts uses the same place. A `vitest` or `playwright` started directly takes no place, and nothing waits in CI. A run stopped with `SIGKILL` gives its place back, although its command may still run. `RESOLAY_RUN_PLACES` sets the number of places, and `0` turns the limit off.

A spec that creates or shows an API key or its prefix, an agent token or client secret, a webhook or single sign-on secret, an authenticator setup key or recovery codes, or an invite, sign-in or setup link calls `test.use(unrecorded)` from `apps/web/e2e/unrecorded.ts`, so it records no trace, screenshot or video. When an end-to-end job fails, CI deletes the `error-context.md` page snapshots and shard logs, and takes the rest out of the container and uploads it only when `apps/web/scripts/failure-artifacts.ts` finds no such key material and no seeded test passphrase in it, inside trace archives too. A trace of a test that signs in through the form holds the passphrase it typed, so that failure uploads nothing. The job log names every failed test.

### Web acceptance screens

`apps/web/e2e/acceptance/screens.ts` lists the 39 web acceptance screens. The captures and three end-to-end specs, `accessibility`, `keyboard-only` and `acceptance-layout`, use the same list and the same seeded workspace. Those specs run in the `acceptance` Playwright project and the captures in the `captures` project. Neither project records a trace, a screenshot or a video, because the screens show API key prefixes. A spec that opens the acceptance screens belongs in the `acceptance` project.

`scripts/e2e.sh --project=captures` screenshots each screen in six variants: 1440×900, 390×844, and 200% zoom of a 1440×900 window, each in the light and the dark theme. The navigation drawer and the two Settings drawers exist only below 768 pixels wide, and the task detail with its Properties section collapsed or expanded only below 1024 pixels, so those five screens have no 1440×900 variants. That makes 224 screenshots. The run writes `captures/<screen>/<variant>.png` into its folder under `test-results`, with an `index.html` that shows every screen next to its visual check and names the commit that was checked out. A screen fails instead of being saved when its key prefixes are not all masked, or when it shows a secret that is shown only once. CI does not run the captures, and `pnpm preflight` does not select them.

`scripts/e2e.sh accessibility` runs `apps/web/e2e/accessibility.spec.ts`:

- At 1440×900 and 390×844, in both themes, axe finds no WCAG 2.2 A or AA violation on any screen.
- At 200% zoom of a 1440×900 and a 1280×800 window, the page does not scroll sideways, a region that scrolls sideways lies on screen, no action label is truncated, no line of text is cut by its own box or a clipping ancestor, even one a pixel high, or by the viewport, whose bottom edge counts for fixed content and for a page that cannot scroll, a table row's actions stay in view, and axe's target-size rule passes. Text that ends in an ellipsis is truncated, not cut.
- At 200% zoom of a 1280×800 window the keyboard alone creates a task, runs a command, opens Settings, and changes a status from a list row.

`scripts/e2e.sh keyboard-only` runs `apps/web/e2e/keyboard-only.spec.ts`. It uses the app at 1440×900 and 390×844 with the keyboard alone and fails on any pointer input. It signs in, opens pages from the sidebar and the navigation drawer, switches the My tasks tabs, moves through rows and returns to the opened row with Back, opens the Properties section, creates and discards tasks, runs a command, reads, snoozes and archives in the Inbox, and walks Settings. Every stop, whether Tab or Shift+Tab reaches it, must be in view and show an outline or shadow that the same control, left in place, lacks without focus. On eight screens Tab reaches every control once and then moves out of the page with a key press the page did not cancel, and Shift+Tab does the same in reverse. Tab cycles inside New task, the command menu and the drawer. Tests that change data act as new members, so the seeded viewer's screens stay as seeded.

`scripts/e2e.sh acceptance-layout` runs `apps/web/e2e/acceptance-layout.spec.ts`. It checks the personal API key table at every size, that narrow task and Inbox titles take their row's usable width, that rows read and take focus in the order they show, that no text of a snoozed Inbox mention covers another or leaves its row at 390, 768 and 1440 pixels, that long menus stay inside a zoomed window, that the selected My tasks tab has a two pixel indicator in the primary color of each theme, that New task keeps each focused field and its error above its footer and shows a server error that belongs to no field whole beside its footer, and that board and status controls have 24 pixel targets.

To work on the web app with hot reload, start the server on port 3000 with `RESOLAY_PUBLIC_URL=http://localhost:5173`, then run `pnpm --filter @resolay/web dev`. Vite serves the app on port 5173 and forwards `/api` to the server.

[TESTING.md](TESTING.md) has the rules for tests and describes the tests that need a running server. [RELEASING.md](RELEASING.md) describes versions, image tags, and how a release is cut.

## Code guidance

- Keep abstractions that isolate an external boundary or share behavior across current callers. Inline pass-through wrappers and remove extension points with no current use.
- Return early for guard conditions, combine branches that do the same work, and remove fallbacks that validated inputs cannot reach.
- Validate `unknown` inputs at the boundary and use discriminated unions to require the fields each variant needs. For decisions that must handle every variant, ensure a missing variant causes a type error. Use partial projections when omitted cases have a defined meaning.
- In a refactor, preserve observable behavior and existing test assertions.
- Do not add a file to the complexity exemptions in `biome.json`. Remove a file from them when its functions meet the limit.

## Checks that CI runs

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs these checks on every pull request and in the merge queue. Run them before you open one. A pull request shows at most 10 check rows, so a new check joins an existing job or the [full checks](#the-full-checks).

| Check                 | Command                                                                           | Fails when                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Lint and format       | `pnpm lint`                                                                       | Biome reports a lint or format problem. `pnpm format` fixes most of them.                                   |
| Comment lint          | `pnpm lint`                                                                       | A source file has a comment. Express the intent in names, types, or tests instead.                          |
| Co-authored-by        | CI only (pull requests and merge queue)                                           | A commit message or pull request body has a `Co-authored-by:` line.                                         |
| Types                 | `pnpm typecheck`                                                                  | TypeScript reports an error.                                                                                |
| Tests                 | `pnpm test`                                                                       | A Vitest test fails.                                                                                        |
| OpenAPI drift         | `pnpm --filter @resolay/schema openapi`                                           | The command changes `packages/schema/openapi.json`. Commit the regenerated file.                            |
| MCP tool list drift   | `pnpm --filter @resolay/mcp tools`                                                | The command changes `packages/mcp/tools.json`. Commit the regenerated file.                                 |
| API stability         | `pnpm api:check`                                                                  | `openapi.json` or `tools.json` shows a breaking change since the previous release.                          |
| Migration drift       | `pnpm --filter @resolay/server db:generate`                                       | The command writes a new migration into `apps/server/drizzle`. Commit the generated migration.              |
| Migration impact      | `pnpm test`                                                                       | A migration lacks its valid [impact file](#migration-impact) or exceeds it, or a file has no migration.     |
| Documentation         | `pnpm docs:build`                                                                 | VitePress cannot build `docs/`, or a page links to a page that does not exist.                              |
| Browser tests         | `scripts/e2e.sh --test-list=e2e/pull-request.txt`                                 | A Playwright test fails in Chromium. CI adds [changed test files](#the-full-checks), this command does not. |
| Image and agent tests | `scripts/compose-smoke.sh`, `scripts/agent-e2e.sh`, and `scripts/agent-outage.sh` | The image does not build, the compose stack does not become ready, or an agent run against the stack fails. |
| Upgrade test          | `scripts/upgrade-test.sh`, as [TESTING.md](TESTING.md#upgrade-test) describes     | Data, a session or a token fails after the upgrade, or the newest release fails on the updated database.    |

### The full checks

[`.github/workflows/full.yml`](.github/workflows/full.yml) runs every check of a pull request and these:

- The Vitest tests with the tag `full`, as in `test("name", { tags: ["full"] }, …)`. Tag a Vitest test `full` only when its failure does not have to stop a merge. Add the tag `migrations` to also run a Vitest test on pull requests that change a migration.
- Every browser test in Chromium. In a pull request, CI runs the cases that [`pull-request.txt`](apps/web/e2e/pull-request.txt) names and every case of the spec files that the change adds or edits, except `captures.spec.ts` and `authentik-checklist.spec.ts`. The job warns when one of these two or a shared file changes, since they add no cases. Deleted files add nothing and give no warning. A change of many files can take longer than five minutes. Put a test in the list only if its failure must stop a merge, and take out one that matters less.
- In Firefox and WebKit, only the spec files that `testMatch` selects for the `firefox` and `webkit` projects in [`playwright.config.ts`](apps/web/playwright.config.ts). A new spec runs only in Chromium until you add it there.
- The [acceptance tests](#web-acceptance-screens) of widths, accessibility and keyboard use.
- The browser tests that changed since the previous release, with delayed API responses.
- The upgrade from the newest patch of every earlier minor release.
- The [formal models](formal/README.md).
- The [Authentik checklist tests](TESTING.md#the-tests-of-the-script).

It runs nightly at 16:00 UTC on `main`, and on the push of a `Release X.Y.Z` commit, whose tag needs all of it. To run it on a branch that changes one of these areas, use `gh workflow run full.yml --ref <branch>`.

While you plan a change, run `pnpm preflight --plan <file>...` to list the checks those files need. Before you push, run `pnpm preflight`. It runs the fast checks that the changes on your branch need, uncommitted files included, and names the heavy and CI-only checks it did not run. Add `--heavy` to run the heavy checks too.

To check your commits with `main` merged into them, run `git fetch origin main` and then `pnpm preflight --merged`. It names the files that conflict, or runs `pnpm typecheck` on the merged files in a temporary folder. It leaves your branch, index, and working tree as they are.

To review new duration estimates for [the browser reporter](apps/web/scripts/shard.ts) and [the Vitest sequencer](vitest.config.ts), run `gh run list --workflow ci.yml --event pull_request --status success --limit 10 --json databaseId --jq '.[].databaseId' | xargs -I '{}' gh run view '{}' --log | node scripts/shard-weights.ts`. The output gives seconds per browser case and per server file.

[Steadiness](.github/workflows/steadiness.yml) repeats browser, unit, and server tests at normal speed and with fewer CPUs, with a fresh instance for each first-run round. It runs nightly at 00:17 UTC, and the Actions tab lets you choose the round count and optionally narrow the run by file path. The summary lists failures, and the report artifact includes counts for every test.

`pnpm preflight` exits with 0 when every selected check ran and passed, 1 when a check failed, 2 on a usage error, and 3 when nothing failed but a selected check did not run. It also selects checks that run only in the full checks.

The docs check writes the same git-ignored build output as running that command by hand.

The comment lint allows two directives: `@ts-expect-error` with a reason, and `biome-ignore`.

## Pull requests

- Say in the description what behavior the pull request changes. Reviewers read the description to learn what users and API clients will see, so name each changed route, field, command, and setting.
- For a simplification, report before and after counts of branches and nonblank production lines in the pull request description, using the pull request base for the before counts. Use the same scope and counting rules, including moved code and extracted helpers.
- Add or change tests with the behavior, by the rules in [TESTING.md](TESTING.md).
- Update the page under [`docs/`](docs/index.md) that describes the behavior, in the same pull request.

## API changes

The API under `/api/v1`, the events, the webhook headers, and the MCP tools are a contract with clients that upgrade on their own schedule. [Stability and deprecation](docs/api.md#stability-and-deprecation) is the full policy. In short:

- Additive changes are fine: a new operation, optional parameter, field, event type, or problem type.
- A breaking change is allowed only as the removal of an item that an earlier release already marked as deprecated.
- To deprecate an item, set `deprecated: true` on it in the route definition and start its description with "Deprecated: use `x` instead." [API stability check](docs/api-stability.md) shows the helpers that do both, and how to run the check that CI applies.
- Say in the pull request description when the change adds, deprecates, or removes anything in the contract.

## Migration impact

Commit a file `apps/server/drizzle/<tag>.impact.json` with each new migration, where `<tag>` is its tag in `meta/_journal.json`. The image contains it, so an operator can read what an update does to a database before running it:

```json
{
  "data": "none",
  "rewrites": ["workspace"],
  "rollback": { "oldest": "0.30.0", "breaksWhen": [] }
}
```

- `data`: the most destructive effect that applies to existing data.
  - `delete`: removes rows, or drops a column or a table, even when no row is deleted.
  - `rewrite`: changes existing values, or changes a column in a way that rewrites the table, such as a new type or `USING`.
  - `backfill`: fills an added column with a statement such as `UPDATE`.
  - `none`: none of these. A column that gets its value only from `ADD COLUMN ... DEFAULT` belongs here.
- `rewrites`: the existing tables that PostgreSQL rewrites in full, also when `data` is `none`.
- `rollback.oldest`: the oldest release that runs on the migrated database by changing only the image. It runs when its features work and no data is lost, not only when it starts. When no earlier release does, name the release that will contain the migration, which is the next minor release.
- `rollback.breaksWhen`: sentences that state when that rollback stops being possible. Include what depends on use after the update, such as a new kind of value that an older release cannot read.

The file does not change the advice to operators: [going back](docs/operating/upgrade.md#go-back-to-the-earlier-version) means restoring the backup.

`apps/server/test/migration-effects.test.ts` compares `data` and `rewrites` with what each migration does to a database without rows. A statement counts even when it matches no row, and `INSERT ... ON CONFLICT DO UPDATE` counts as an `UPDATE`. The comparison misses what depends on rows, everything that row triggers do, also in other tables, and `CLUSTER`. Derive these and `rollback` from the SQL and from the code of the releases you name.

## License of contributions

Resolay is licensed under [Apache-2.0](LICENSE). Under section 5 of that license, a contribution that you submit to the project is licensed under the same terms. The project asks for no contributor license agreement and no sign-off line on commits.

The site at https://docs.resolay.com is deployed from `main` by `.github/workflows/docs.yml`. The deploy job runs in the `docs` deployment environment, which holds the Cloudflare credentials and allows only `main` and `v*` tags.
