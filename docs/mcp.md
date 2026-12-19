# MCP

`resolay mcp` serves Resolay's tools to an MCP client over stdio. It reads `RESOLAY_URL`, and an agent's client ID and secret or a person's token:

| Variable                | Value                                                                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `RESOLAY_URL`           | The server's URL.                                                                                   |
| `RESOLAY_CLIENT_ID`     | An agent's client ID.                                                                               |
| `RESOLAY_CLIENT_SECRET` | The agent's client secret, `rss_…`.                                                                 |
| `RESOLAY_TOKEN`         | A person's personal access token, `rsp_…`.                                                          |
| `RESOLAY_HEADERS`       | Extra request headers, `name=value` pairs separated by commas, for a server behind an access proxy. |

With a client ID and secret, it gets and renews `rso_…` tokens from `POST /oauth/token` as the [SDK](sdk.md) does.

Each tool makes one API call. Its input is the call's path parameters, query, and body in one object, with the route's own schemas. A tool answers with the JSON of the API's response. A problem from the API comes back as a tool error that carries the problem document. Input that the route's schema refuses comes back as a tool error, and the tool makes no call.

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

`get_notifications` and `mark_notification` work with a person's `RESOLAY_TOKEN`. With an agent's client ID and secret, they answer the API's `humans-only` problem.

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

For a server behind an access proxy, `RESOLAY_HEADERS` carries the headers the proxy requires. Behind Cloudflare Access with a service token, the `env` is:

```json
{
  "RESOLAY_URL": "https://resolay.example.test",
  "RESOLAY_CLIENT_ID": "<agent client ID>",
  "RESOLAY_CLIENT_SECRET": "<agent client secret>",
  "RESOLAY_HEADERS": "CF-Access-Client-Id=<service token client ID>,CF-Access-Client-Secret=<service token client secret>"
}
```

Percent-encode a `,` or `%` in a value as `%2C` or `%25`.
