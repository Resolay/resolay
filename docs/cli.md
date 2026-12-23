# CLI

`pnpm build` builds the `resolay` binary at `packages/cli/dist/main.js`.

| Command             | Does                                                |
| ------------------- | --------------------------------------------------- |
| `resolay mcp`       | Serves the MCP tools over stdio. See [MCP](mcp.md). |
| `resolay --help`    | Prints the usage.                                   |
| `resolay --version` | Prints the version.                                 |

`resolay mcp` writes only MCP messages to stdout. Before it starts, it checks three things about the [MCP](mcp.md) variables: `RESOLAY_URL` is set, exactly one kind of credential is set and an agent's pair is complete, and `RESOLAY_HEADERS` parses. When a check fails, it prints one line to stderr that names what to set and exits with status 2. It does not check at that point whether the URL or the credentials work.
