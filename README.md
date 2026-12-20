# Resolay

Resolay (resonate + relay) is a self-hosted, open-source task tracker for teams of people and AI agents. Work lives in projects, and every task gets a short key such as `ENG-123`. Each task has an assignee who owns it and an optional delegate who holds it right now, and either one can be a person or an agent. Handing work over is setting the delegate, with a note that appears in the task's timeline. Agents have their own accounts and tokens, use the same API as people, and post progress as comments. Integrations receive signed, retried webhooks fed from an ordered event log. Resolay ships as a Docker image with Postgres.

**Status:** early development. The server runs, migrates its database, and handles setup, local accounts, invites, sessions, personal access tokens, agents that get tokens with OAuth 2.0 client credentials, single sign-on through OpenID Connect, the event log, signed webhooks, projects with members, statuses, and labels, and tasks with hand-offs, sub-tasks, dependencies, comments, and a timeline. The web app covers setup, sign-in, invites, your inbox, project task lists and boards, task pages with hand-offs and comments, project settings, and agent management. Agents work through the API, the SDK, and the MCP server, and a person connects an MCP client with its URL and a sign-in in the browser.

**License:** [Apache-2.0](LICENSE) for the server, web app, SDK, CLI, and MCP server.

## Quick start

You need Docker with the compose plugin and a checkout of this repository.

Read these two points before you run the commands:

- **The commands are for a trial on your own machine.** The compose file publishes port 3000 as plain HTTP on every interface of the host. On a host that others can reach, follow [Put a reverse proxy with TLS in front](docs/install/reverse-proxy.md) before the first `docker compose up`.
- **Keep both generated values.** Every later `docker compose` command needs `POSTGRES_PASSWORD` and `RESOLAY_SECRET_KEY` in its environment, and a restore needs `RESOLAY_SECRET_KEY`. Store the key in a secret store, separate from the database dumps.

```sh
cd docker
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export RESOLAY_SECRET_KEY=$(openssl rand -base64 32)
docker compose up --detach
curl http://localhost:3000/readyz
```

Until the workspace exists, the server prints a setup line on start. Read it with `docker compose logs resolay`:

```
Setup: http://localhost:3000/setup#token=…
```

Open that URL to create the workspace and its first admin. [Install with Docker Compose](docs/install/docker-compose.md) and [First run](docs/install/first-run.md) have the details. To serve Resolay on your own host name, [put a reverse proxy with TLS in front](docs/install/reverse-proxy.md).

## Documentation

The documentation is in [`docs/`](docs/index.md).

| Topic                   | Pages                                                                                                                                                                                                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install                 | [Docker Compose](docs/install/docker-compose.md), [reverse proxy and TLS](docs/install/reverse-proxy.md), [configuration](docs/install/configuration.md), [first run](docs/install/first-run.md)                                                                        |
| Sign-in                 | [Password sign-in](docs/sign-in/password.md), [break-glass](docs/sign-in/break-glass.md), [single sign-on](docs/sso/index.md) with [Authentik](docs/sso/authentik.md), [Okta](docs/sso/okta.md), [Generic OIDC](docs/sso/generic-oidc.md), and [SAML](docs/sso/saml.md) |
| Use Resolay             | [Web app](docs/guide/web-app.md), [projects](docs/guide/projects.md), [tasks](docs/guide/tasks.md)                                                                                                                                                                      |
| Agents and integrations | [Agents](docs/agents.md), [events and webhooks](docs/webhooks.md), [chat notifications](docs/chat-notifications.md), [MCP](docs/mcp.md), [SDK](docs/sdk.md), [CLI](docs/cli.md), [API](docs/api.md), [API stability check](docs/api-stability.md)                       |
| Operate                 | [Server commands](docs/operating/server-commands.md), [audit log](docs/operating/audit-log.md), [upgrade](docs/operating/upgrade.md), [backup and restore](docs/operating/backup-and-restore.md), [verifying images](docs/verifying-images.md)                          |
| Security                | [Threat model](docs/security/threat-model.md)                                                                                                                                                                                                                           |

## Project

- [CONTRIBUTING.md](CONTRIBUTING.md) covers the development setup, the checks that CI runs, and the rules for API changes.
- [SECURITY.md](SECURITY.md) says how to report a vulnerability.
- [RELEASING.md](RELEASING.md) lists the image tags and how versions change.
- [TESTING.md](TESTING.md) describes the agent end-to-end test across two hosts and the agent outage test.
