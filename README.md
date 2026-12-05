# Resolay

Resolay (resonate + relay) is a self-hosted, open-source task tracker for teams of people and AI agents. Work lives in projects with Jira-style keys such as `ENG-123`. Each task has an assignee who owns it and an optional delegate who holds it right now, and either one can be a person or an agent. Handing work over is setting the delegate, with a note that appears in the task's timeline. Agents have their own accounts and tokens, use the same API as people, and post progress as comments. Integrations receive signed, retried webhooks fed from an ordered event log. Resolay ships as a Docker image with Postgres and has no seat or item limits.

**Status:** early development. The server runs, migrates its database, and handles setup, local accounts, invites, sessions, and personal access tokens. Tasks are not built yet.

**License:** [Apache-2.0](LICENSE) for the server, web app, SDK, CLI, and MCP server.

## Run with Docker Compose

```sh
cd docker
POSTGRES_PASSWORD=$(openssl rand -hex 24) docker compose up --detach
curl http://localhost:3000/readyz
```

The server applies pending database migrations on start, under a Postgres advisory lock, so several replicas can start at once. Set `RESOLAY_MIGRATE=off` to skip this and migrate separately.

| Endpoint                   | Answers                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`             | `200` while the process is up.                                                                                                |
| `GET /readyz`              | `200` when the database answers and every migration is applied, otherwise `503` with a problem document that names the cause. |
| `GET /api/v1/openapi.json` | The OpenAPI 3.1 contract.                                                                                                     |

### First run

Until the workspace exists, the server prints one line on start:

```
Setup: http://localhost:3000/setup#token=…
```

Pass that token to `POST /api/v1/setup` to create the workspace and its first admin. A restart before setup prints a new token. For automated installs, set `RESOLAY_SETUP_TOKEN` instead. Without HTTP, create the admin from a shell in the container:

```sh
docker compose exec resolay resolay-server admin create --email you@example.com --handle you
```

The first admin is the break-glass account. It signs in with its password only, and the API cannot demote or deactivate it. Everyone else joins through invites (`POST /api/v1/invites`), which an admin shares as a link valid for 7 days.

### Break-glass commands

Run these with `docker compose exec resolay` in front. Each one writes an audit record.

| Command                                             | Effect                                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `resolay-server admin create --email E --handle H`  | Creates an admin. Before setup, creates the workspace and its break-glass admin.         |
| `resolay-server admin reset-password --email E`     | Sets a new password, ends the user's sessions, and revokes their personal access tokens. |
| `resolay-server admin set-policy --local-login all` | Lets every user sign in with a password again.                                           |
| `resolay-server admin transfer-break-glass --to E`  | Makes another user with a password the break-glass admin, in place of the current one.   |
| `resolay-server admin deactivate --email E`         | Deactivates any user, the break-glass admin included, and ends their access.             |

`create` and `reset-password` print a generated password, or read one from stdin with `--password-stdin`.

### Configuration

| Variable                  | Required | Meaning                                                                                                                                                                                                                                                        |
| ------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`            | yes      | Postgres 18 connection string.                                                                                                                                                                                                                                 |
| `RESOLAY_PUBLIC_URL`      | yes      | External base URL. Used for links and for the `Origin` check on cookie requests. Session cookies are `Secure` when it is `https`.                                                                                                                              |
| `RESOLAY_SETUP_TOKEN`     | no       | Fixed setup token, at least 16 characters.                                                                                                                                                                                                                     |
| `RESOLAY_TRUSTED_PROXIES` | no       | Comma-separated IPs or CIDRs of your reverse proxies. From these peers only, the server takes the client address from `X-Forwarded-For`, which the sign-in throttle and the audit log use. Without it, every client behind a proxy shares the proxy's address. |
| `RESOLAY_MIGRATE`         | no       | `on` (default) or `off`.                                                                                                                                                                                                                                       |
| `PORT`                    | no       | HTTP port, `3000` by default.                                                                                                                                                                                                                                  |

## API authentication

| Caller  | Credential                                                                                                                                                                                                                    |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser | `resolay_session` cookie from `POST /api/v1/auth/login`. It expires 30 days after it was last renewed, and use renews it at most once a day. State-changing requests must send an `Origin` that matches `RESOLAY_PUBLIC_URL`. |
| Scripts | `Authorization: Bearer rsl_pat_…`, a personal access token. Create and revoke tokens from a signed-in session with `POST` and `DELETE /api/v1/me/tokens`. A token expires after 90 days unless set otherwise.                 |

Token scopes are `read`, `tasks:write`, `comments:write`, `webhooks:manage`, and `admin`. A token never holds a scope its user lacks. Ten failed sign-ins for one email from one address within 15 minutes block that pair for 15 minutes.

## Development

Requires Node.js 26 and pnpm 12. Tests start an embedded Postgres 18, so they need no Docker.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm --filter @resolay/schema openapi   # regenerate packages/schema/openapi.json
pnpm --filter @resolay/server db:generate   # generate a migration after changing apps/server/src/db/schema.ts
```

CI fails when `openapi.json` or the migrations differ from what these commands generate.
