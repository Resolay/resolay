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

## Tasks, views, projects, teams, initiatives, milestones and commitments

These commands call the API with the same variables as [`resolay mcp`](mcp.md#over-stdio). `--help` after any of them prints the usage.

| Command                                     | Does                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `resolay whoami`                            | Prints the calling person or agent.                                                      |
| `resolay task list`                         | Lists tasks. The options below narrow the list.                                          |
| `resolay task get TASK`                     | Prints one task. `--include relay,graph,comments,pullRequests` adds the parts you name.  |
| `resolay task create`                       | Creates a task. Needs `--team KEY` and `--title TEXT`.                                   |
| `resolay task update TASK`                  | Changes the fields you name. `--if-match VERSION` refuses a task that changed since.     |
| `resolay comment list TASK`                 | Lists a task's comments, oldest first. `--type TYPE` keeps one type.                     |
| `resolay comment create TASK`               | Posts a comment. Needs `--body TEXT` or `--body-file FILE`.                              |
| `resolay status list --team KEY`            | Lists a team's statuses in order.                                                        |
| `resolay view list`                         | Lists team views. `--team KEY` picks one team.                                           |
| `resolay view get ID`                       | Prints one view.                                                                         |
| `resolay view create --idempotency-key KEY` | Creates a view from JSON on standard input.                                              |
| `resolay view update ID --if-match VERSION` | Changes the fields in the JSON on standard input if the view is still at that `version`. |
| `resolay project list`                      | Lists projects. `--team KEY`, `--state STATE` and `--archived` narrow the list.          |
| `resolay project get ID`                    | Prints one project.                                                                      |
| `resolay team list`                         | Lists the teams you have joined.                                                         |
| `resolay team get KEY`                      | Prints one team. A key it used before also works.                                        |
| `resolay initiative list --project ID`      | Lists a project's initiatives. `--withdrawn` and `--linked` list other ones.             |
| `resolay initiative get ID`                 | Prints one initiative.                                                                   |
| `resolay initiative tasks ID`               | Prints the counts and a page of the tasks that an initiative requires.                   |
| `resolay initiative task ID TASK_ID`        | Prints a task and its place in an initiative.                                            |
| `resolay initiative include ID TASK_ID`     | Adds a task to an initiative, or restores an excluded one.                               |
| `resolay initiative exclude ID TASK_ID`     | Excludes a task from an initiative.                                                      |
| `resolay initiative projects ID`            | Lists the projects linked to an initiative.                                              |
| `resolay initiative project ID PROJECT_ID`  | Prints a project and whether it is linked.                                               |
| `resolay initiative link ID PROJECT_ID`     | Links a project to an initiative.                                                        |
| `resolay initiative unlink ID PROJECT_ID`   | Unlinks a project from an initiative.                                                    |
| `resolay initiative create --project ID`    | Creates an initiative from JSON on standard input.                                       |
| `resolay initiative update ID`              | Changes the fields in the JSON on standard input.                                        |
| `resolay milestone list --project ID`       | Lists a project's milestones.                                                            |
| `resolay milestone get ID`                  | Prints one milestone.                                                                    |
| `resolay milestone create --project ID`     | Creates a milestone from JSON on standard input.                                         |
| `resolay milestone update ID`               | Changes the fields in the JSON on standard input.                                        |
| `resolay milestone tasks ID`                | Prints the counts and a page of the tasks that a milestone requires.                     |
| `resolay milestone task ID TASK_ID`         | Prints a task and its place in a milestone.                                              |
| `resolay milestone include ID TASK_ID`      | Adds a task to a milestone, restores an excluded one, or moves one with `--from`.        |
| `resolay milestone exclude ID TASK_ID`      | Excludes a task from a milestone.                                                        |
| `resolay commitment list --project ID`      | Lists a project's commitments. `--state open` or `--state settled` narrows the list.     |
| `resolay commitment get ID --project ID`    | Prints one commitment.                                                                   |
| `resolay commitment create --project ID`    | Creates a commitment from JSON on standard input.                                        |
| `resolay commitment settle ID`              | Settles a commitment for good. Needs `--project ID` and JSON on standard input.          |
| `resolay task reorder TASK_ID --team KEY`   | Moves a task in the team's manual order. Needs `--before` or `--after`.                  |
| `resolay task report --since TIME`          | Prints the [task report](api.md#task-report) with counts.                                |
| `resolay event list`                        | Prints the new comments and hand-offs that concern you.                                  |
| `resolay comment edit COMMENT`              | Replaces the text of a comment.                                                          |
| `resolay comment delete COMMENT`            | Deletes a comment.                                                                       |
| `resolay comment resolve COMMENT`           | Resolves a comment thread. `comment reopen COMMENT` reopens it.                          |
| `resolay comment react COMMENT`             | Adds your `--emoji EMOJI` to a comment. `--no-active` removes it.                        |
| `resolay notification list`                 | Lists your inbox.                                                                        |
| `resolay notification mark ID`              | Marks a notification read or unread, or snoozes it.                                      |
| `resolay label list`                        | Lists workspace labels. `--team KEY` adds the labels of a team.                          |
| `resolay label create`                      | Creates a label. Needs `--name TEXT` and `--color COLOR`.                                |
| `resolay label update LABEL`                | Changes the name, color or group of a label.                                             |
| `resolay user list`                         | Lists people and agents. `--handle` and `--q` narrow the list.                           |
| `resolay user get ID`                       | Prints one person or agent.                                                              |
| `resolay workspace get`                     | Prints the workspace.                                                                    |
| `resolay template list --team KEY`          | Lists a team's task templates.                                                           |
| `resolay project create`                    | Creates a project. Needs `--name TEXT` and `--lead-team KEY`.                            |
| `resolay project update ID`                 | Changes the fields you name. Needs `--if-match VERSION`.                                 |
| `resolay project updates ID`                | Lists a project's updates, newest first.                                                 |
| `resolay project post ID`                   | Posts a project update. Needs `--health` and `--body` or `--body-file`.                  |
| `resolay project edit-post ID UPDATE_ID`    | Edits your project update. Needs `--if-match VERSION`.                                   |
| `resolay project react ID UPDATE_ID`        | Adds your `--emoji` to a project update. `--no-active` removes it.                       |

`TASK` is an identifier such as `ENG-42` or a task ID. `task list` takes the query parameters of `GET /api/v1/tasks` in the [OpenAPI document](api.md#openapi-document), written like `--updated-after`. `--team KEY` picks a team and `--project ID` a project, or `none` for tasks without one. Repeat `--status-type` for several types. An option that takes one value is refused when you give it twice. `--open`, `--blocked` and `--waiting` also have a negative form such as `--no-open`. This lists the open tasks that are with the caller:

```sh
resolay task list --holder me --open
```

`task create` and `task update` take the fields of the API, and `--help` lists their options. They name statuses, labels and members by ID. `--team KEY` picks the team of a new task. In `task update` it moves the task to that team, which gives it a new identifier, drops the labels of its old team and can change its status, assignee and delegate. An unknown or hidden key stops the command before it writes. This hands a task to the next holder:

```sh
resolay task update ENG-42 --if-match 7 --status "$STATUS_ID" --delegate "$REVIEWER_ID" \
  --handoff-note-file note.md --idempotency-key eng-42-review
```

An omitted option changes nothing. `none` clears `--assignee`, `--delegate`, `--parent`, `--project`, `--due-on`, `--duplicate-of` and `--label`, and `--clear-description` clears the description. `--label` replaces all labels, so repeat it for each label to keep. `--pull-request 'URL TITLE'` links a pull request with an optional title.

`--description-file`, `--handoff-note-file` and `--body-file` read UTF-8 text from a file, or from standard input with `-`. The shell then expands nothing in it. Empty or blank text is refused, also in `--description`.

Add `--workspace` to a `view` command for [workspace views](api.md#workspace-views), which take no `--team`. Repeat `--state` for several states. `--archived` lists only archived projects. `--time-zone ZONE` sets the zone in which `project list` and `project get` count overdue tasks.

`project create` and `project update` take the fields of a [project](api.md#projects-outcomes). `--lead-team KEY` names the lead team, and `--team KEY`, repeated, the participating teams, which include it. `none` clears `--lead`, `--start-on` and `--target-on`, and `--clear-description` clears the description.

`comment edit --if-match TIME` takes the `editedAt` of the comment you last saw, or its `createdAt`, and refuses a comment edited since. A command with no content to answer, such as `comment delete`, prints `{}`.

`event list` and `task report` answer as the `list_events` and `get_task_report` [MCP tools](mcp.md) do. `event list` covers the last 24 hours, or starts at `--since TIME` or `--after SEQ`; pass `nextAfter` as the next `--after`. Its `--limit` takes 1 to 500 and is 50 by default. `task report` takes `--outcome`, `--by`, `--view` with `--no-joined`, and `--include-quiet`.

`notification mark` takes `--read`, `--no-read` and `--snoozed-until-at TIME`, or `none` to end a snooze. Only people have notifications. `task reorder` takes task IDs, and `--before none` moves the task last.

`initiative create` and `initiative update` need `--idempotency-key KEY` and `--if-match ETAG`, quotes included: the `etag` of the whole `initiative list` answer to create, and of the initiative to update. The JSON has the fields of an [initiative](api.md#initiatives), which everyone who can open the project sees. A `notice` in the answer means that an earlier request with the same key saved it, and it may have changed since.

`initiative tasks` takes `--bucket` with the name of a count, and `--team` and `--project` with IDs. [Remaining work](api.md#remaining-work) explains the counts and when a list is complete.

`initiative list --linked` lists the initiatives that start in another project and link this one, if you can open that project. `homeOutcomeId` tells where each starts. The `etag` is for a creation in this project and does not cover the linked ones.

To withdraw an initiative, pass `{"withdrawn": true}` to `initiative update`, and `{"withdrawn": false}` to reinstate it.

`initiative include` and `initiative exclude` need `--idempotency-key KEY` and `--if-match ETAG`, with the `etag` that `initiative task` prints. See [what can be changed](api.md#change-what-an-initiative-requires). `initiative link` and `initiative unlink` take the same options, with the `etag` that `initiative project` prints. See [linked projects](api.md#link-projects).

`milestone create` and `milestone update` take the same two options as those of an initiative, with the `etag` that `milestone list` or `milestone get` prints. The JSON has the fields of a [milestone](api.md#milestones). `milestone tasks` takes `--bucket` and `--team`.

`milestone include` and `milestone exclude` take the same two options, with the `etag` that `milestone task` prints. To move a task, include it in the new milestone and name the old one with `--from MILESTONE_ID` and `--from-if-match ETAG`, the `etag` that `milestone task` prints for the old one. See [what can be changed](api.md#change-what-a-milestone-requires).

`commitment create` and `commitment settle` take the same two options, with the `etag` that `commitment list` or `commitment get` prints. The JSON is `{"text": "..."}` or `{"settlement": "..."}`. See [Commitments](api.md#commitments).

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

Reading needs the `read` scope, comments need `comments:write` and other writes need `tasks:write`. As [over MCP](mcp.md#administrative-access), a key with `admin` acts as an ordinary member: it reaches only joined teams, and cannot share a workspace view or change a shared one. Only people can set `personalDisplay`.

| Exit | stdout           | stderr                                                                                   |
| ---- | ---------------- | ---------------------------------------------------------------------------------------- |
| 0    | One line of JSON | Nothing                                                                                  |
| 1    | Nothing          | One line of JSON with a `title`. A server's refusal prints its [problem](api.md#errors). |
| 2    | Nothing          | Text that says what to fix. The CLI sent no request.                                     |

`"result":"unknown"` in an error means the change may have been saved, and the CLI does not try again. This follows a lost answer, a `408`, a `5xx`, or `409 idempotency-key-in-use` while an earlier request with that key still runs. Repeat a create, a `project post`, a `commitment settle`, a `task update`, an `initiative update`, a `milestone update`, `include`, `exclude`, `link` or `unlink` with the same key and input within 24 hours, and it is saved only once. `label create` takes no `--idempotency-key`: when its answer is lost, list the labels before you create again. Without `--idempotency-key`, every run of a task or comment command is a new write. Before you repeat a `view update` or another command that takes no key, read the item again. A `412` error for a view, a task or a project carries the current `version`, and `retryAfterSeconds` says how long to wait when the server gives a time.
