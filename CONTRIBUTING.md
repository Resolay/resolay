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
pnpm docs:build   # build the documentation site from docs/
```

`pnpm e2e` starts an embedded Postgres and the built server on port 4319. Set `RESOLAY_E2E_PORT` to use another port. Install the browser once with `pnpm --filter @resolay/web exec playwright install chromium`. To run one file, name it, as in `pnpm e2e first-run`.

`pnpm e2e` runs on Chromium. CI also runs the Inbox, push, and offline tests on Firefox and WebKit. To run them yourself, install the browsers with `pnpm --filter @resolay/web exec playwright install --with-deps chromium firefox` and run `pnpm --filter @resolay/web exec playwright test --project=firefox`, or the same with `webkit`. Chromium is needed too, because the setup tests always run on it.

To work on the web app with hot reload, start the server on port 3000 with `RESOLAY_PUBLIC_URL=http://localhost:5173`, then run `pnpm --filter @resolay/web dev`. Vite serves the app on port 5173 and forwards `/api` to the server.

[TESTING.md](TESTING.md) describes the agent end-to-end test across two hosts and the agent outage test. [RELEASING.md](RELEASING.md) describes versions, image tags, and how a release is cut.

## Checks that CI runs

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs these checks on every pull request. Run them before you open one.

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
