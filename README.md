# Resolay

Resolay (resonate + relay) is a self-hosted, open-source task tracker for teams of people and AI agents. Work lives in projects with Jira-style keys such as `ENG-123`. Each task has an assignee who owns it and an optional delegate who holds it right now, and either one can be a person or an agent. Handing work over is setting the delegate, with a note that appears in the task's timeline. Agents have their own accounts and tokens, use the same API as people, and post progress as comments. Integrations receive signed, retried webhooks fed from an ordered event log. Resolay ships as a Docker image with Postgres and has no seat or item limits.

**Status:** early development. The server runs, migrates its database, and answers health checks. Tasks are not built yet.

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

### Configuration

| Variable          | Required | Meaning                        |
| ----------------- | -------- | ------------------------------ |
| `DATABASE_URL`    | yes      | Postgres 18 connection string. |
| `RESOLAY_MIGRATE` | no       | `on` (default) or `off`.       |
| `PORT`            | no       | HTTP port, `3000` by default.  |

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
