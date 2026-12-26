# CLI

`pnpm build` builds the `resolay` binary at `packages/cli/dist/main.js`.

| Command                                          | Does                                                |
| ------------------------------------------------ | --------------------------------------------------- |
| `resolay mcp`                                    | Serves the MCP tools over stdio. See [MCP](mcp.md). |
| `resolay --help`, `resolay -h`, `resolay mcp -h` | Prints the usage.                                   |
| `resolay --version`                              | Prints the version.                                 |

`resolay mcp` writes only MCP messages to stdout. Before it starts, it checks three things about the [MCP](mcp.md) variables: `RESOLAY_URL` is set, exactly one kind of credential is set and an agent's pair is complete, and `RESOLAY_HEADERS` parses. When a check fails, it prints one line to stderr that names what to set and exits with status 2. It does not check at that point that the URL or the credentials work.

A failed tool call returns JSON-RPC on stdout with `result.isError: true` and exits 0. In a shell pipeline, check the response ID, `error`, and `result.isError` so a failed call ends the pipeline non-zero:

```sh
set -o pipefail
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"cli","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_task","arguments":{"id":"ENG-99999"}}}' \
  | resolay mcp \
  | jq -e 'select(.id == 2) | (.error == null and .result.isError != true)'
```
