# Resolay

Resolay (resonate + relay) is a self-hosted, open-source task tracker for teams of people and AI agents. Work lives in projects, and every task gets a short key such as `ENG-123`. Each task has an assignee who owns it and an optional delegate who holds it right now, and either one can be a person or an agent. Handing work over is setting the delegate, with a note that appears in the task's timeline. Agents have their own accounts and tokens, use the same API as people, and post progress as comments. Integrations receive signed, retried webhooks fed from an ordered event log. Resolay ships as a Docker image with Postgres.

**Status:** early development. The server runs, migrates its database, and handles setup, local accounts, invites, sessions, personal access tokens, agents that get tokens with OAuth 2.0 client credentials, single sign-on through OpenID Connect, the event log, signed webhooks, projects with members, statuses, and labels, and tasks with hand-offs, sub-tasks, dependencies, comments, and a timeline. The web app covers setup, sign-in, invites, your inbox, project task lists and boards, task pages with hand-offs and comments, project settings, and agent management. Agents work through the API, the SDK, and the MCP server, and a person connects an MCP client with its URL and a sign-in in the browser.

**License:** [Apache-2.0](LICENSE) for the server, web app, SDK, CLI, and MCP server.

## Quick start

You need Docker with the compose plugin and a checkout of this repository.

Read these two points before you run the commands:

- **The commands are for a trial on your own machine.** The compose file publishes port 3000 as plain HTTP on every interface of the host. On a host that others can reach, follow [Put a reverse proxy with TLS in front](https://docs.resolay.com/install/reverse-proxy) before the first `docker compose up`.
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

Open that URL to create the workspace and its first admin. [Install with Docker Compose](https://docs.resolay.com/install/docker-compose) and [First run](https://docs.resolay.com/install/first-run) have the details. To serve Resolay on your own host name, [put a reverse proxy with TLS in front](https://docs.resolay.com/install/reverse-proxy).

## Documentation

The documentation is at https://docs.resolay.com; its source is in [`docs/`](docs/).

| Topic                   | Pages                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install                 | [Docker Compose](https://docs.resolay.com/install/docker-compose), [reverse proxy and TLS](https://docs.resolay.com/install/reverse-proxy), [configuration](https://docs.resolay.com/install/configuration), [first run](https://docs.resolay.com/install/first-run)                                                                                                                      |
| Sign-in                 | [Password sign-in](https://docs.resolay.com/sign-in/password), [break-glass](https://docs.resolay.com/sign-in/break-glass), [single sign-on](https://docs.resolay.com/sso/) with [Authentik](https://docs.resolay.com/sso/authentik), [Okta](https://docs.resolay.com/sso/okta), [Generic OIDC](https://docs.resolay.com/sso/generic-oidc), and [SAML](https://docs.resolay.com/sso/saml) |
| Use Resolay             | [Web app](https://docs.resolay.com/guide/web-app), [projects](https://docs.resolay.com/guide/projects), [tasks](https://docs.resolay.com/guide/tasks)                                                                                                                                                                                                                                     |
| Agents and integrations | [Agents](https://docs.resolay.com/agents), [events and webhooks](https://docs.resolay.com/webhooks), [chat notifications](https://docs.resolay.com/chat-notifications), [MCP](https://docs.resolay.com/mcp), [SDK](https://docs.resolay.com/sdk), [CLI](https://docs.resolay.com/cli), [API](https://docs.resolay.com/api), [API stability check](https://docs.resolay.com/api-stability) |
| Operate                 | [Server commands](https://docs.resolay.com/operating/server-commands), [audit log](https://docs.resolay.com/operating/audit-log), [upgrade](https://docs.resolay.com/operating/upgrade), [backup and restore](https://docs.resolay.com/operating/backup-and-restore), [verifying images](https://docs.resolay.com/verifying-images)                                                       |
| Security                | [Threat model](https://docs.resolay.com/security/threat-model)                                                                                                                                                                                                                                                                                                                            |

## Project

- [CONTRIBUTING.md](CONTRIBUTING.md) covers the development setup, the checks that CI runs, and the rules for API changes.
- [SECURITY.md](SECURITY.md) says how to report a vulnerability.
- [RELEASING.md](RELEASING.md) lists the image tags and how versions change.
- [TESTING.md](TESTING.md) describes the agent end-to-end test across two hosts and the agent outage test.
