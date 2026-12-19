# CLI

`pnpm build` builds the `resolay` binary at `packages/cli/dist/main.js`.

| Command             | Does                                                |
| ------------------- | --------------------------------------------------- |
| `resolay mcp`       | Serves the MCP tools over stdio. See [MCP](mcp.md). |
| `resolay --help`    | Prints the usage.                                   |
| `resolay --version` | Prints the version.                                 |

`resolay mcp` writes only MCP messages to stdout. When the [MCP](mcp.md) variables are missing, conflict, or are malformed, it prints one line to stderr that names what to set and exits with status 2.
