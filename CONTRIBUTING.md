# Contributing to Resolay

Bug reports, fixes, and features are welcome. Report a security problem privately, as [SECURITY.md](SECURITY.md) describes, and not in a public issue.

## Set up

You need Node.js at the version in [`.nvmrc`](.nvmrc) and pnpm at the version in the `packageManager` field of [`package.json`](package.json). Tests start an embedded Postgres 18, so they need no Docker.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm --filter @resolay/schema openapi   # regenerate packages/schema/openapi.json
pnpm --filter @resolay/server db:generate   # generate a migration after changing apps/server/src/db/schema.ts
pnpm build   # build the packages, the server, and the web app
pnpm e2e   # run the Playwright tests in apps/web/e2e against the build
pnpm --filter @resolay/web captures   # screenshot the web acceptance screens
pnpm docs:build   # build the documentation site from docs/
```

`pnpm e2e` starts an embedded Postgres and the built server on port 4319. Set `RESOLAY_E2E_PORT` to use another port. Install the browser once with `pnpm --filter @resolay/web exec playwright install chromium`. To run one file, name it, as in `pnpm e2e first-run`. The `first run` tests set up the workspace through its setup page, so they run first. Every other project starts after the `workspace setup` project, which creates the workspace and its first admin through the API when `first run` did not, and turns the admin's two-factor authentication off when `first run` stopped with it on. A failing first-run test therefore skips nothing else.

`pnpm e2e` runs on Chromium. CI also runs the Inbox, push, and offline tests on Firefox and WebKit. To run them yourself, install the browsers with `pnpm --filter @resolay/web exec playwright install --with-deps chromium firefox` and run `pnpm --filter @resolay/web exec playwright test --project=firefox`, or the same with `webkit`. Chromium is needed too, because the setup tests always run on it.

A spec that creates or shows an API key or its prefix, an agent token or client secret, a webhook or single sign-on secret, an authenticator setup key or recovery codes, or an invite, sign-in or setup link calls `test.use(unrecorded)` from `apps/web/e2e/unrecorded.ts`, so it records no trace, screenshot or video. When an end-to-end job fails, CI deletes the `error-context.md` page snapshots from `apps/web/test-results`, and uploads the rest only when `apps/web/scripts/failure-artifacts.ts` finds no such key material and no seeded test passphrase in it, inside trace archives too. A trace of a test that signs in through the form holds the passphrase it typed, so that failure uploads nothing. The job log names every failed test.

### Web acceptance screens

`apps/web/e2e/acceptance/screens.ts` lists the 32 web acceptance screens. The captures and three end-to-end specs, `accessibility`, `keyboard-only` and `acceptance-layout`, use the same list and the same seeded workspace. Those specs run in the `acceptance` Playwright project and the captures in the `captures` project. Neither project records a trace, a screenshot or a video, because the screens show API key prefixes. A spec that opens the acceptance screens belongs in the `acceptance` project.

`pnpm --filter @resolay/web captures` screenshots each screen in six variants: 1440×900, 390×844, and 200% zoom of a 1440×900 window, each in the light and the dark theme. The navigation drawer and the two Settings drawers exist only below 768 pixels wide, and the task detail with its Properties section collapsed or expanded only below 1024 pixels, so those five screens have no 1440×900 variants. That makes 182 screenshots. The run writes only into a folder that is new, empty, or holds the `captures-manifest.json` an earlier run wrote. Before it changes anything there, it checks every path it would delete or write. It stops with an error that names the path, and leaves the folder as it was, when a file it would write is already there but missing from that manifest, or when a path it would delete or write, the manifest's included, is or passes through a symbolic link inside the folder. A folder that is itself a symbolic link counts as the folder it points to. Otherwise it deletes the files that manifest lists, writes a new manifest of this run's files, then writes `apps/web/captures/<screen>/<variant>.png` and an `index.html` that shows every screen next to its visual check and names the commit that was checked out. The captures spec claims the folder itself before it writes anything, and writes only files that its own run claimed, so `--no-deps` skips none of these checks. A screen fails instead of being saved when its key prefixes are not all masked, or when it shows a secret that is shown only once. Git ignores the folder. To write elsewhere, set `RESOLAY_CAPTURES_DIR` to an absolute path or to a path relative to `apps/web`. CI runs the captures after `pnpm e2e`, also when that fails, into a folder of its own run, and uploads only `index.html` and the screenshots as the `web-captures` artifact, kept for 14 days.

`pnpm e2e accessibility` runs `apps/web/e2e/accessibility.spec.ts`:

- At 1440×900 and 390×844, in both themes, axe finds no WCAG 2.2 A or AA violation on any screen.
- At 200% zoom of a 1440×900 and a 1280×800 window, the page does not scroll sideways, a region that scrolls sideways lies on screen, no action label is truncated, no line of text is cut by its own box or a clipping ancestor, even one a pixel high, or by the viewport, whose bottom edge counts for fixed content and for a page that cannot scroll, a table row's actions stay in view, and axe's target-size rule passes. Text that ends in an ellipsis is truncated, not cut.
- At both zoomed windows the keyboard alone creates a task, runs a command, opens Settings, and changes a status from a list row.

`pnpm e2e keyboard-only` runs `apps/web/e2e/keyboard-only.spec.ts`. It uses the app at 1440×900 and 390×844 with the keyboard alone and fails on any pointer input. It signs in, opens pages from the sidebar and the navigation drawer, switches the My tasks tabs, moves through rows and returns to the opened row with Back, opens the Properties section, creates and discards tasks, runs a command, reads, snoozes and archives in the Inbox, and walks Settings. Every stop, whether Tab or Shift+Tab reaches it, must be in view and show an outline or shadow that the same control, left in place, lacks without focus. On six screens Tab reaches every control once and then moves out of the page with a key press the page did not cancel, and Shift+Tab does the same in reverse. Tab cycles inside New task, the command menu and the drawer. Tests that change data act as new members, so the seeded viewer's screens stay as seeded.

`pnpm e2e acceptance-layout` runs `apps/web/e2e/acceptance-layout.spec.ts`. It checks the personal API key table at every size, that narrow task and Inbox titles take their row's usable width, that rows read and take focus in the order they show, that no text of a snoozed Inbox mention covers another or leaves its row at 390, 768 and 1440 pixels, that long menus stay inside a zoomed window, that the selected My tasks tab has a two pixel indicator in the primary color of each theme, that New task keeps each focused field and its error above its footer and shows a server error that belongs to no field whole beside its footer, and that board and status controls have 24 pixel targets.

To work on the web app with hot reload, start the server on port 3000 with `RESOLAY_PUBLIC_URL=http://localhost:5173`, then run `pnpm --filter @resolay/web dev`. Vite serves the app on port 5173 and forwards `/api` to the server.

[TESTING.md](TESTING.md) describes the agent end-to-end test across two hosts and the agent outage test. [RELEASING.md](RELEASING.md) describes versions, image tags, and how a release is cut.

## Checks that CI runs

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs these checks on pull requests. Run them before you open one.

| Check                 | Command                                                                           | Fails when                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Lint and format       | `pnpm lint`                                                                       | Biome reports a lint or format problem. `pnpm format` fixes most of them.                                   |
| Comment lint          | `pnpm lint`                                                                       | A source file has a comment. Express the intent in names, types, or tests instead.                          |
| Types                 | `pnpm typecheck`                                                                  | TypeScript reports an error.                                                                                |
| Tests                 | `pnpm test`                                                                       | A Vitest test fails.                                                                                        |
| OpenAPI drift         | `pnpm --filter @resolay/schema openapi`                                           | The command changes `packages/schema/openapi.json`. Commit the regenerated file.                            |
| MCP tool list drift   | `pnpm --filter @resolay/mcp tools`                                                | The command changes `packages/mcp/tools.json`. Commit the regenerated file.                                 |
| API stability         | `pnpm api:check`                                                                  | `openapi.json` or `tools.json` shows a breaking change since the previous release.                          |
| Migration drift       | `pnpm --filter @resolay/server db:generate`                                       | The command writes a new migration into `apps/server/drizzle`. Commit the generated migration.              |
| Documentation         | `pnpm docs:build`                                                                 | VitePress cannot build `docs/`, or a page links to a page that does not exist.                              |
| End-to-end            | `pnpm build`, then `pnpm e2e`                                                     | A Playwright test fails.                                                                                    |
| Firefox and WebKit    | `playwright test --project=firefox` and `--project=webkit`, as described above    | An Inbox, push, or offline test fails on that browser.                                                      |
| Image and agent tests | `scripts/compose-smoke.sh`, `scripts/agent-e2e.sh`, and `scripts/agent-outage.sh` | The image does not build, the compose stack does not become ready, or an agent run against the stack fails. |

While you plan a change, run `pnpm preflight --plan <file>...` to list the checks those files need. Before you push, run `pnpm preflight`. It runs the fast checks that the changes on your branch need, uncommitted files included, and names the heavy and CI-only checks it did not run. Add `--heavy` to run the heavy checks too.

`pnpm preflight` exits with 0 when every selected check ran and passed, 1 when a check failed, 2 on a usage error, and 3 when nothing failed but a selected check did not run.

On a pull request, CI runs what the change affects. `scripts/ci-scope.ts` compares the pull request's head with its merge base and applies the rules that `pnpm preflight` uses. Lint, types, and the generated-file checks always run. Vitest runs the tests that preflight would run for the change, and the documentation build runs when a file it reads changed. The `e2e` job runs the spec files that the rules select: a changed spec selects itself, and a changed screen selects the specs that exercise it and the three acceptance specs. The Firefox and WebKit jobs run when one of their spec files is selected, and the `image` job runs when a path it reads changed. Each job's summary names the commits it compared, what it selected, and the paths that selected it.

CI runs everything when it cannot tell what a change affects. That covers a path that no rule matches, a shared file such as `package.json` or a workflow, and a comparison that git cannot make. Every push to main and every release also runs everything.

The table `webScreens` in `scripts/preflight-rules.ts` maps each screen's source files to its spec files. A web source file that the table does not name runs every spec, so add a new screen and its specs to the table.

The docs and build checks write the same git-ignored build output as running those commands by hand.

The comment lint allows two directives: `@ts-expect-error` with a reason, and `biome-ignore`.

## Pull requests

- Say in the description what behavior the pull request changes. Reviewers read the description to learn what users and API clients will see, so name each changed route, field, command, and setting.
- Add or change tests with the behavior. Tests assert what a user or an API client can observe.
- Update the page under [`docs/`](docs/index.md) that describes the behavior, in the same pull request.

## API changes

The API under `/api/v1`, the events, the webhook headers, and the MCP tools are a contract with clients that upgrade on their own schedule. [Stability and deprecation](docs/api.md#stability-and-deprecation) is the full policy. In short:

- Additive changes are fine: a new operation, optional parameter, field, event type, or problem type.
- A breaking change is allowed only as the removal of an item that an earlier release already marked as deprecated.
- To deprecate an item, set `deprecated: true` on it in the route definition and start its description with "Deprecated: use `x` instead." [API stability check](docs/api-stability.md) shows the helpers that do both, and how to run the check that CI applies.
- Say in the pull request description when the change adds, deprecates, or removes anything in the contract.

## License of contributions

Resolay is licensed under [Apache-2.0](LICENSE). Under section 5 of that license, a contribution that you submit to the project is licensed under the same terms. The project asks for no contributor license agreement and no sign-off line on commits.

The site at https://docs.resolay.com is deployed from `main` and release tags by `.github/workflows/docs.yml`. The deploy job runs in the `docs` deployment environment, which holds the Cloudflare credentials and allows only `main` and `v*` tags.
