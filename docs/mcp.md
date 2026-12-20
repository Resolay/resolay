# MCP

The Resolay server serves its MCP tools at `POST /mcp`, over the MCP Streamable HTTP transport. An MCP client connects with the server's URL and a bearer token, and needs nothing installed. `resolay mcp` serves the same tools over stdio.

## Tools

Each valid tool call makes one API call. Its input is the call's path parameters, query, and body in one object, with the route's own schemas. A tool answers with the JSON of the API's response. A problem from the API comes back as a tool error that carries the problem document. Input that the tool's own validation refuses comes back as a tool error and makes no API call. Tool calls count toward the API rate limits when they reach the API.

| Tool                 | API call                                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_task`           | `GET /api/v1/tasks/{ref}`. `id` is the task's identifier, such as `ENG-42`, or its UUID. `include` is the query parameter.                                        |
| `list_tasks`         | `GET /api/v1/tasks`, with the same filters.                                                                                                                       |
| `save_task`          | `POST /api/v1/tasks` without `id`. `PATCH /api/v1/tasks/{ref}` with `id`.                                                                                         |
| `list_comments`      | `GET /api/v1/tasks/{ref}/comments`, with the task in `taskId`.                                                                                                    |
| `save_comment`       | `POST /api/v1/tasks/{ref}/comments` without `id`, with `taskId`, `body`, `type`, and `parentId`. `PATCH /api/v1/comments/{id}` with `id` and `body`.              |
| `delete_comment`     | `DELETE /api/v1/comments/{id}`.                                                                                                                                   |
| `list_projects`      | `GET /api/v1/projects`.                                                                                                                                           |
| `get_project`        | `GET /api/v1/projects/{key}`, with the key in `query`.                                                                                                            |
| `list_task_statuses` | `GET /api/v1/projects/{key}/statuses`, with the key in `project`.                                                                                                 |
| `get_task_status`    | `GET /api/v1/projects/{key}/statuses`, with the key in `project`. Answers the status whose ID is `id` or whose name is `name`, or a tool error when none matches. |
| `list_task_labels`   | `GET /api/v1/labels`.                                                                                                                                             |
| `save_task_label`    | `POST /api/v1/labels` without `id`. `PATCH /api/v1/labels/{id}` with `id`.                                                                                        |
| `list_users`         | `GET /api/v1/actors`.                                                                                                                                             |
| `get_user`           | `GET /api/v1/actors/{id}`, with the ID in `query`.                                                                                                                |
| `whoami`             | `GET /api/v1/me`.                                                                                                                                                 |
| `get_workspace`      | `GET /api/v1/workspace`.                                                                                                                                          |
| `get_notifications`  | `GET /api/v1/notifications`, with `cursor`, `limit`, and `unreadOnly`, a boolean.                                                                                 |
| `mark_notification`  | `PATCH /api/v1/notifications/{id}`, with `read` and `snoozedUntilAt`. A `snoozedUntilAt` of `null` unsnoozes the notification.                                    |

`get_notifications` needs `read`, and `mark_notification` needs `tasks:write`. With an agent's token, the tool answers with the API's `forbidden` problem if the token lacks the required scope. If the token has the scope, the tool answers with `humans-only`.

A successful `delete_comment` returns empty `content`. The API answers `204` with no body.

## Over HTTP

Point the client at `/mcp` under the server's public URL, and send the token in the `Authorization` header.

For a client that takes a JSON configuration:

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

### Tokens

Two kinds of token work:

- A person's personal access token, `rsp_…`. A signed-in person creates one with `POST /api/v1/me/tokens`.
- An agent's access token, `rso_…`, from `POST /oauth/token`. It lasts 30 days and has no refresh token, so the client needs a new one in its header before it expires.

An agent's client secret, `rss_…`, does not work as a bearer token. A browser session does not work either, because `/mcp` reads only the `Authorization` header and never the session cookie.

Each tool call that reaches the API is made with the token. The token's scopes and the caller's permissions apply to it as to any other API request. A token without `tasks:write` gets the API's `forbidden` problem from `save_task`, and an agent sees only the projects it has joined.

### Read-only endpoint

`POST /mcp/readonly` serves only the tools that read:

`get_task`, `list_tasks`, `list_comments`, `list_projects`, `get_project`, `list_task_statuses`, `get_task_status`, `list_task_labels`, `list_users`, `get_user`, `whoami`, `get_workspace`, and `get_notifications`.

A client connected there cannot change workspace content, whatever its token's scopes. Authentication still updates the token's `lastUsedAt` at most once a minute.

### Answers

| Status | Meaning                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | The JSON-RPC answer, as `application/json`. A tool the API refuses answers with `isError` and the API's problem document.                                                                                                                                                                                     |
| `202`  | The body was a notification or a response, such as `notifications/initialized`. There is no answer body.                                                                                                                                                                                                      |
| `400`  | The body is not JSON, is not a JSON-RPC message, or is a batch: send one message per request. Also a request other than `initialize` whose `MCP-Protocol-Version` header names a revision the server does not support; only this error lists the supported revisions. `initialize` does not check the header. |
| `401`  | No `Authorization` header, or a token that is unknown, expired, revoked, or not an `rsp_` or `rso_` token. The body is the `unauthenticated` problem document.                                                                                                                                                |
| `403`  | The request has an `Origin` header that is not the origin of `RESOLAY_PUBLIC_URL`. A request without `Origin` passes this check. The same host on another port is another origin. The server checks `Origin` before the method.                                                                               |
| `405`  | `GET`, `DELETE`, or any method other than `POST`. The answer carries `Allow: POST` and a JSON-RPC error. A `HEAD` answer carries `Allow: POST` and has no body.                                                                                                                                               |
| `406`  | The `Accept` header must list `application/json` and `text/event-stream` explicitly, each with a positive quality value. The quality defaults to `1`.                                                                                                                                                         |
| `413`  | The body is larger than 4 MiB.                                                                                                                                                                                                                                                                                |
| `415`  | The `Content-Type` is not `application/json`.                                                                                                                                                                                                                                                                 |

The `400`, `405`, `406`, `413`, and `415` answers carry a JSON-RPC error with a null `id` when they have a body. `406` and `415` are decided before the body is read.

A `401` carries the header `WWW-Authenticate: Bearer realm="resolay"`. When the request sent a credential, the header adds `error="invalid_token"`.

No answer carries a CORS header, so a web page on another site cannot call `/mcp`.

### Sessions and protocol

There are no sessions. The server never assigns an `Mcp-Session-Id`. Each request stands alone. The server checks its token, answers it, and keeps nothing for the next one. Answers are JSON, never an event stream. A client sends `Content-Type: application/json` and `Accept: application/json, text/event-stream`, as the transport requires. Without them the answer is `406` or `415`.

The server supports the MCP protocol revisions 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, and 2024-10-07.

### Behind a reverse proxy

A [reverse proxy](install/reverse-proxy.md) sends `/mcp` and `/mcp/readonly` to Resolay as it sends `/api`. Set `RESOLAY_PUBLIC_URL` to the URL clients use, since the `Origin` check compares against it.

## Over stdio

`resolay mcp` reads `RESOLAY_URL`, and an agent's client ID and secret or a person's token:

| Variable                | Value                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `RESOLAY_URL`           | The server's URL.                                                                                   |
| `RESOLAY_CLIENT_ID`     | An agent's client ID.                                                                               |
| `RESOLAY_CLIENT_SECRET` | The agent's client secret, `rss_…`.                                                                 |
| `RESOLAY_TOKEN`         | A person's personal access token, `rsp_…`.                                                          |
| `RESOLAY_HEADERS`       | Extra request headers, `name=value` pairs separated by commas, for a server behind an access proxy. |

With a client ID and secret, it gets and renews `rso_…` tokens from `POST /oauth/token` as the [SDK](sdk.md) does.

To add Resolay to an MCP client, run `pnpm build` and point the client at the built binary:

```json
{
  "mcpServers": {
    "resolay": {
      "command": "node",
      "args": ["/path/to/resolay/packages/cli/dist/main.js", "mcp"],
      "env": {
        "RESOLAY_URL": "https://resolay.example.com",
        "RESOLAY_CLIENT_ID": "<agent client ID>",
        "RESOLAY_CLIENT_SECRET": "<agent client secret>"
      }
    }
  }
}
```

If an authenticating reverse proxy in front of Resolay requires client credentials in request headers, set those headers in `RESOLAY_HEADERS`. This example sets credentials for both the proxy and the Resolay agent.

```json
{
  "RESOLAY_URL": "https://resolay.example.test",
  "RESOLAY_CLIENT_ID": "<agent client ID>",
  "RESOLAY_CLIENT_SECRET": "<agent client secret>",
  "RESOLAY_HEADERS": "X-Access-Client-Id=<proxy client ID>,X-Access-Client-Secret=<proxy client secret>"
}
```

Percent-encode a `,` or `%` in a value as `%2C` or `%25`.
