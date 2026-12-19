# MCP over HTTP

The Resolay server serves its MCP tools at `POST /mcp`, over the MCP Streamable HTTP transport. An MCP client connects with the server's URL and a bearer token, and needs nothing installed. The tools are the same ones `resolay mcp` serves over stdio. The [README](../README.md#mcp) lists them and the API call each one makes.

## Connect

Point the client at `/mcp` under the server's public URL, and send the token in the `Authorization` header.

With Claude Code:

```sh
claude mcp add --transport http resolay https://resolay.example.test/mcp --header "Authorization: Bearer rsp_..."
```

With a client that takes a JSON configuration:

```json
{
  "mcpServers": {
    "resolay": {
      "url": "https://resolay.example.test/mcp",
      "headers": { "Authorization": "Bearer rsp_..." }
    }
  }
}
```

## Tokens

Two kinds of token work:

- A person's personal access token, `rsp_…`. A signed-in person creates one with `POST /api/v1/me/tokens`.
- An agent's access token, `rso_…`, from `POST /oauth/token`. It lasts 30 days and has no refresh token, so the client needs a new one in its header before it expires.

An agent's client secret, `rss_…`, does not work as a bearer token. A browser session does not work either, because `/mcp` reads only the `Authorization` header and never the session cookie.

Each tool call is an API call made with the token. The token's scopes and the caller's permissions apply to it as to any other API request. A token without `tasks:write` gets the API's `forbidden` problem from `save_task`, and an agent sees only the projects it has joined. `get_notifications` and `mark_notification` work only with a person's token.

## Read-only endpoint

`POST /mcp/readonly` serves only the tools that read:

`get_task`, `list_tasks`, `list_comments`, `list_projects`, `get_project`, `list_task_statuses`, `get_task_status`, `list_task_labels`, `list_users`, `get_user`, `whoami`, `get_workspace`, and `get_notifications`.

A client connected there cannot change anything, whatever its token's scopes.

## Answers

| Status | Meaning                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | The JSON-RPC answer, as `application/json`. A tool the API refuses answers with `isError` and the API's problem document.                                                                                                                                                                                     |
| `202`  | The body was a notification or a response, such as `notifications/initialized`. There is no answer body.                                                                                                                                                                                                      |
| `400`  | The body is not JSON, is not a JSON-RPC message, or is a batch: send one message per request. Also a request other than `initialize` whose `MCP-Protocol-Version` header names a revision the server does not support; only this error lists the supported revisions. `initialize` does not check the header. |
| `401`  | No `Authorization` header, or a token that is unknown, expired, revoked, or not an `rsp_` or `rso_` token. The body is the `unauthenticated` problem document.                                                                                                                                                |
| `403`  | The request has an `Origin` header that is not the origin of `RESOLAY_PUBLIC_URL`. A request without `Origin` passes. The same host on another port is another origin.                                                                                                                                        |
| `405`  | `GET`, `DELETE`, or any method other than `POST`. The answer carries `Allow: POST` and a JSON-RPC error.                                                                                                                                                                                                      |
| `406`  | The `Accept` header does not name both `application/json` and `text/event-stream`.                                                                                                                                                                                                                            |
| `413`  | The body is larger than 4 MiB.                                                                                                                                                                                                                                                                                |
| `415`  | The `Content-Type` is not `application/json`.                                                                                                                                                                                                                                                                 |

The `400`, `405`, `406`, `413`, and `415` answers carry a JSON-RPC error with a null `id`. `406` and `415` are decided before the body is read.

A `401` carries the header `WWW-Authenticate: Bearer realm="resolay"`. When the request sent a credential, the header adds `error="invalid_token"`.

No answer carries a CORS header, so a web page on another site cannot call `/mcp`.

## Sessions and protocol

There are no sessions. The server never assigns an `Mcp-Session-Id`. Each request stands alone. The server checks its token, answers it, and keeps nothing for the next one. Answers are JSON, never an event stream. A client sends `Content-Type: application/json` and `Accept: application/json, text/event-stream`, as the transport requires. Without them the answer is `406` or `415`.

The server supports the MCP protocol revisions 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, and 2024-10-07.

## Behind a reverse proxy

Send `/mcp` and `/mcp/readonly` to Resolay as you send `/api`. Set `RESOLAY_PUBLIC_URL` to the URL clients use, since the `Origin` check compares against it.
