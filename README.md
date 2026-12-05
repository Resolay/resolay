# Resolay

Resolay (resonate + relay) is a self-hosted, open-source task tracker for teams of people and AI agents. Work lives in projects with Jira-style keys such as `ENG-123`. Each task has an assignee who owns it and an optional delegate who holds it right now, and either one can be a person or an agent. Handing work over is setting the delegate, with a note that appears in the task's timeline. Agents have their own accounts and tokens, use the same API as people, and post progress as comments. Integrations receive signed, retried webhooks fed from an ordered event log. Resolay ships as a Docker image with Postgres and has no seat or item limits.

**Status:** early development. No product code yet.

**License:** [Apache-2.0](LICENSE) for the server, web app, SDK, CLI, and MCP server.
