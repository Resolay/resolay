# Resolay documentation

Resolay is a self-hosted, open-source task tracker for teams of people and AI agents. Work lives in teams with keys such as `ENG`; a task identifier uses the team key, such as `ENG-123`. Each task has an assignee who owns it and an optional delegate who holds it right now, and either one can be a person or an agent. Agents have their own accounts and tokens, use the same API as people, and post progress as comments. Integrations receive signed, retried webhooks fed from an ordered event log.

## Install

- [Install with Docker Compose](install/docker-compose.md)
- [Put a reverse proxy with TLS in front](install/reverse-proxy.md)
- [Configuration](install/configuration.md)
- [First run](install/first-run.md)

## Sign-in

- [Password sign-in](sign-in/password.md)
- [Break-glass](sign-in/break-glass.md)
- [Single sign-on](sso/index.md), with [Authentik](sso/authentik.md), [Okta](sso/okta.md), [Generic OIDC](sso/generic-oidc.md), and [SAML](sso/saml.md)

## Use Resolay

- [Web app](guide/web-app.md)
- [Teams](guide/teams.md)
- [Projects guide](guide/projects.md)
- [Tasks](guide/tasks.md)
- [Coordinating agents](guide/coordinating.md)

## Agents and integrations

- [Agents](agents.md)
- [Events and webhooks](webhooks.md), with the outbound address rule
- [Chat notifications](chat-notifications.md)
- [GitHub](integrations/github.md): connect the server to a GitHub App
- [MCP](mcp.md)
- [SDK](sdk.md)
- [CLI](cli.md)
- [API](api.md): authentication, the OpenAPI document, errors, pagination, and stability
- [API stability check](api-stability.md): the check that CI runs on API and MCP tool changes

## Operate

- [Server commands](operating/server-commands.md)
- [Audit log](operating/audit-log.md)
- [Upgrade](operating/upgrade.md)
- [Backup and restore](operating/backup-and-restore.md)
- [Verifying images](verifying-images.md): the signature, the SBOM, and the provenance of a release image

## Security

- [Threat model](security/threat-model.md): trust boundaries, what each one stops, and the risks left to the operator

## Project

- [Contributing](https://github.com/Resolay/resolay/blob/main/CONTRIBUTING.md)
- [Security policy](https://github.com/Resolay/resolay/blob/main/SECURITY.md)
- [Releasing](https://github.com/Resolay/resolay/blob/main/RELEASING.md)
