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

## Views, projects, teams, initiatives and milestones

These commands call the API with the same variables as [`resolay mcp`](mcp.md#over-stdio). `--help` after any of them prints the usage.

| Command                                     | Does                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `resolay view list`                         | Lists team views. `--team KEY` picks one team.                                           |
| `resolay view get ID`                       | Prints one view.                                                                         |
| `resolay view create --idempotency-key KEY` | Creates a view from JSON on standard input.                                              |
| `resolay view update ID --if-match VERSION` | Changes the fields in the JSON on standard input if the view is still at that `version`. |
| `resolay project list`                      | Lists projects. `--team KEY`, `--state STATE` and `--archived` narrow the list.          |
| `resolay project get ID`                    | Prints one project.                                                                      |
| `resolay team list`                         | Lists the teams you have joined.                                                         |
| `resolay team get KEY`                      | Prints one team. A key it used before also works.                                        |
| `resolay initiative list --project ID`      | Lists a project's initiatives.                                                           |
| `resolay initiative get ID`                 | Prints one initiative.                                                                   |
| `resolay initiative tasks ID`               | Prints the counts and a page of the tasks that an initiative requires.                   |
| `resolay initiative task ID TASK_ID`        | Prints a task and its place in an initiative.                                            |
| `resolay initiative include ID TASK_ID`     | Adds a task to an initiative, or restores an excluded one.                               |
| `resolay initiative exclude ID TASK_ID`     | Excludes a task from an initiative.                                                      |
| `resolay initiative create --project ID`    | Creates an initiative from JSON on standard input.                                       |
| `resolay initiative update ID`              | Changes the fields in the JSON on standard input.                                        |
| `resolay milestone list --project ID`       | Lists a project's milestones.                                                            |
| `resolay milestone get ID`                  | Prints one milestone.                                                                    |
| `resolay milestone create --project ID`     | Creates a milestone from JSON on standard input.                                         |
| `resolay milestone update ID`               | Changes the fields in the JSON on standard input.                                        |
| `resolay milestone tasks ID`                | Prints the counts and a page of the tasks that a milestone requires.                     |

Add `--workspace` to a `view` command for [workspace views](api.md#workspace-views), which take no `--team`. Repeat `--state` for several states. `--archived` lists only archived projects. `--time-zone ZONE` sets the zone in which both `project` commands count overdue tasks.

`initiative create` and `initiative update` need `--idempotency-key KEY` and `--if-match ETAG`, quotes included: the `etag` of the whole `initiative list` answer to create, and of the initiative to update. The JSON has the fields of an [initiative](api.md#initiatives), which everyone who can open the project sees. A `notice` in the answer means that an earlier request with the same key saved it, and it may have changed since.

`initiative tasks` takes `--bucket` with the name of a count, and `--team` and `--project` with IDs. [Remaining work](api.md#remaining-work) explains the counts and when a list is complete.

`initiative include` and `initiative exclude` need `--idempotency-key KEY` and `--if-match ETAG`, with the `etag` that `initiative task` prints. See [what can be changed](api.md#change-what-an-initiative-requires).

`milestone create` and `milestone update` take the same two options as those of an initiative, with the `etag` that `milestone list` or `milestone get` prints. The JSON has the fields of a [milestone](api.md#milestones). `milestone tasks` takes `--bucket` and `--team`.

Here `project` is a [project that teams share](api.md#projects-outcomes), which API version 1 names `outcome`. That version names a Team `project`, but the CLI names it `team`.

A list prints one page. `--limit` takes 1 to 200 and is 50 by default. Pass `nextCursor` as `--cursor` for the next page, until it is `null`.

A newer server can send items with values that this CLI does not know. The page leaves them out and counts them in `unreadableCount`. The command still exits 0, and `nextCursor` still leads to the next page. Update the CLI to read them.

```sh
resolay view create --idempotency-key urgent-1 <<'EOF'
{"teamId":"<team ID>","name":"Urgent","filter":[{"field":"priority","operator":"is","values":["1"]}]}
EOF
echo '{"name":"Now"}' | resolay view update "$VIEW_ID" --if-match 1
```

The JSON has the fields of [team views](api.md#saved-views) or [workspace views](api.md#workspace-views). A workspace view has no `teamId`. Its `filter` changes only the conditions you name, while a team view's `filter` is replaced whole.

Reading needs the `read` scope and saving needs `tasks:write`. As [over MCP](mcp.md#administrative-access), a key with `admin` acts as an ordinary member: it reaches only joined teams, and cannot share a workspace view or change a shared one. Only people can set `personalDisplay`.

| Exit | stdout           | stderr                                                                                   |
| ---- | ---------------- | ---------------------------------------------------------------------------------------- |
| 0    | One line of JSON | Nothing                                                                                  |
| 1    | Nothing          | One line of JSON with a `title`. A server's refusal prints its [problem](api.md#errors). |
| 2    | Nothing          | Text that says what to fix. The CLI sent no request.                                     |

`"result":"unknown"` in an error means the change may have been saved, and the CLI does not try again. This follows a lost answer, a `408`, a `5xx`, or `409 idempotency-key-in-use` while an earlier request with that key still runs. Repeat a create, an `initiative update`, a `milestone update`, `include` or `exclude` with the same key and input within 24 hours, and it is saved only once. Before you repeat a `view update`, get the view again. A `412` error for a view carries the current `version`, and `retryAfterSeconds` says how long to wait when the server gives a time.
