# MCP

The Resolay server serves its MCP tools and [resources](#resources) at `POST /mcp`, over the MCP Streamable HTTP transport. An MCP client connects with the server's URL and needs nothing installed. A person signs the client in through the browser with [OAuth sign-in](#oauth-sign-in), as themselves or, for a workspace admin, [as an agent](#connect-as-an-agent), or the client sends a bearer token. `resolay mcp` serves the same tools and resources over stdio.

## Tools

Each valid tool call makes one API call, except [`update_tasks`](#many-tasks-in-one-call). Its input is the call's path parameters, query, and body in one object, with the route's own schemas. Most tools return the API response as JSON. `get_task_report` includes `quietOpen` in `counts.open` for matching tasks without a row. Set `includeQuiet` to true to return those tasks as open rows. The 5,000-row limit applies before the tool filters by outcome or closing actor. A problem from the API comes back as a tool error that carries the problem document. Input that the tool's own validation refuses comes back as a tool error and makes no API call. Tool calls count toward the API rate limits when they reach the API.

| Tool                       | API call                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_task`                 | `GET /api/v1/tasks/{ref}`. `id` is the task's identifier, such as `ENG-42`, or its UUID. Includes `currentHandoff` when an active hand-over to the caller carries a note. `include` is the query parameter.                                                                                                                                     |
| `get_task_report`          | [Task report](api.md#task-report) with counts and compact rows. Pass `since` with an offset. Set `joined` to false with a saved `view`. Filter by `outcome` and, for `completed` or `canceled`, by closing actor ID in `by`.                                                                                                                    |
| `list_tasks`               | `GET /api/v1/tasks`, with the same filters. `statusType` accepts one status type or an array of them. Use `team` or `project` for a Team key.                                                                                                                                                                                                   |
| `reorder_task`             | `PATCH /api/v1/teams/{key}/task-order`. Pass the Team key as `team`.                                                                                                                                                                                                                                                                            |
| `save_task`                | `POST /api/v1/tasks` without `id`. `PATCH /api/v1/tasks/{ref}` with `id`. Use `teamId` or `projectId` to set the Team.                                                                                                                                                                                                                          |
| `update_tasks`             | Up to 50 tasks: `PATCH /api/v1/tasks/{ref}` for each status, then `POST /api/v1/tasks/{ref}/comments` for each comment. See [Many tasks in one call](#many-tasks-in-one-call).                                                                                                                                                                  |
| `list_comments`            | `GET /api/v1/tasks/{ref}/comments`, with the task in `taskId`.                                                                                                                                                                                                                                                                                  |
| `save_comment`             | `POST /api/v1/tasks/{ref}/comments` without `id`, with `taskId`, `body`, `type`, and `parentId`. `PATCH /api/v1/comments/{id}` with `id`, `body`, and an optional `ifMatch`. `POST /api/v1/comments/{id}/resolve` or `/reopen` with `id` and `resolved`. `PUT /api/v1/comments/{id}/reactions` with `id` and `addReaction` or `removeReaction`. |
| `delete_comment`           | `DELETE /api/v1/comments/{id}`.                                                                                                                                                                                                                                                                                                                 |
| `list_events`              | `GET /api/v1/events` with `involves=me`, `after` or `since`, and `limit`. Without `after`, covers the last 24 hours (or from `since`) and reports `since`. Returns compact items for mentions, comments by others on tasks the caller holds, and tasks handed to the caller, with `nextAfter` and `hasMore`.                                    |
| `list_teams`               | `GET /api/v1/teams`.                                                                                                                                                                                                                                                                                                                            |
| `get_team`                 | `GET /api/v1/teams/{key}`, with the Team key in `query`.                                                                                                                                                                                                                                                                                        |
| `list_outcomes`            | `GET /api/v1/outcomes`, with `team`, `state`, `archived`, `cursor`, and `limit` filters.                                                                                                                                                                                                                                                        |
| `get_outcome`              | `GET /api/v1/outcomes/{id}`, with the Project ID in `id`.                                                                                                                                                                                                                                                                                       |
| `save_outcome`             | `POST /api/v1/outcomes` without `id`. `PATCH /api/v1/outcomes/{id}` with `id` and the `version` read from the Project.                                                                                                                                                                                                                          |
| `list_outcome_updates`     | `GET /api/v1/outcomes/{id}/updates`, with the Project ID in `outcomeId` and optional `cursor` and `limit`.                                                                                                                                                                                                                                      |
| `save_outcome_update`      | `POST /api/v1/outcomes/{id}/updates` to post, `PATCH /api/v1/outcomes/{id}/updates/{updateId}` to edit your own update, or `PUT /api/v1/outcomes/{id}/updates/{updateId}/reactions` with `addReaction` or `removeReaction`. Pass the Project ID in `outcomeId`. See [Project updates](api.md#project-updates).                                  |
| `list_initiatives`         | `GET /api/v1/outcomes/{id}/initiatives`, with the Project ID in `outcomeId` and optional `withdrawn`, `linked`, `cursor` and `limit`. See [Initiatives](#initiatives).                                                                                                                                                                          |
| `get_initiative`           | `GET /api/v1/initiatives/{id}`.                                                                                                                                                                                                                                                                                                                 |
| `save_initiative`          | `POST /api/v1/outcomes/{id}/initiatives`, with the Project ID in `outcomeId`, or `PATCH /api/v1/initiatives/{id}` when called with `id`. Both require `idempotencyKey` and `ifMatch`.                                                                                                                                                           |
| `list_initiative_tasks`    | `GET /api/v1/initiatives/{id}/tasks`, with the initiative ID in `initiativeId` and optional `bucket`, `teamId`, `outcomeId`, `cursor` and `limit`.                                                                                                                                                                                              |
| `get_initiative_task`      | `GET /api/v1/initiatives/{id}/tasks/{taskId}`, with the IDs in `initiativeId` and `taskId`.                                                                                                                                                                                                                                                     |
| `save_initiative_task`     | `PUT /api/v1/initiatives/{id}/tasks/{taskId}`, with `included` and the required `idempotencyKey` and `ifMatch`.                                                                                                                                                                                                                                 |
| `list_initiative_outcomes` | `GET /api/v1/initiatives/{id}/outcomes`, with the initiative ID in `initiativeId` and optional `cursor` and `limit`.                                                                                                                                                                                                                            |
| `get_initiative_outcome`   | `GET /api/v1/initiatives/{id}/outcomes/{outcomeId}`, with the IDs in `initiativeId` and `outcomeId`.                                                                                                                                                                                                                                            |
| `save_initiative_outcome`  | `PUT /api/v1/initiatives/{id}/outcomes/{outcomeId}`, with `linked` and the required `idempotencyKey` and `ifMatch`.                                                                                                                                                                                                                             |
| `list_milestones`          | `GET /api/v1/outcomes/{id}/milestones`, with the Project ID in `outcomeId` and optional `cursor` and `limit`. See [Milestones](#milestones).                                                                                                                                                                                                    |
| `get_milestone`            | `GET /api/v1/milestones/{id}`.                                                                                                                                                                                                                                                                                                                  |
| `save_milestone`           | `POST /api/v1/outcomes/{id}/milestones`, with the Project ID in `outcomeId`, or `PATCH /api/v1/milestones/{id}` when called with `id`. Both require `idempotencyKey` and `ifMatch`.                                                                                                                                                             |
| `list_milestone_tasks`     | `GET /api/v1/milestones/{id}/tasks`, with the milestone ID in `milestoneId` and optional `bucket`, `teamId`, `cursor` and `limit`.                                                                                                                                                                                                              |
| `get_milestone_task`       | `GET /api/v1/milestones/{id}/tasks/{taskId}`, with the IDs in `milestoneId` and `taskId`.                                                                                                                                                                                                                                                       |
| `save_milestone_task`      | `PUT /api/v1/milestones/{id}/tasks/{taskId}`, with `included`, the required `idempotencyKey` and `ifMatch`, and `from` to move a task.                                                                                                                                                                                                          |
| `list_commitments`         | `GET /api/v1/outcomes/{id}/commitments`, with the Project ID in `outcomeId` and optional `state`, `cursor` and `limit`. See [Commitments](#commitments).                                                                                                                                                                                        |
| `get_commitment`           | `GET /api/v1/outcomes/{id}/commitments/{commitmentId}`, with the IDs in `outcomeId` and `commitmentId`.                                                                                                                                                                                                                                         |
| `create_commitment`        | `POST /api/v1/outcomes/{id}/commitments`, with `text` and the required `idempotencyKey` and `ifMatch`.                                                                                                                                                                                                                                          |
| `settle_commitment`        | `POST /api/v1/outcomes/{id}/commitments/{commitmentId}/settle`, with `settlement` and the required `idempotencyKey` and `ifMatch`.                                                                                                                                                                                                              |
| `list_templates`           | Pass the Team key as `team` to find [task templates](api.md#task-templates). Copy the text you want into `save_task`.                                                                                                                                                                                                                           |
| `list_views`               | `GET /api/v1/views` with optional `team`, or `GET /api/v1/workspace-views` with `scope: "workspace"` and no `team`. Both take `cursor` and `limit`.                                                                                                                                                                                             |
| `save_view`                | `POST /api/v1/views` without `id`. `PATCH /api/v1/views/{id}` with `id` and the `version` read from the view.                                                                                                                                                                                                                                   |
| `save_workspace_view`      | `POST /api/v1/workspace-views` without `id`. `PATCH /api/v1/workspace-views/{id}` with `id` and the `version` read from the view.                                                                                                                                                                                                               |
| `list_projects`            | `GET /api/v1/projects`.                                                                                                                                                                                                                                                                                                                         |
| `get_project`              | `GET /api/v1/projects/{key}`, with the key in `query`.                                                                                                                                                                                                                                                                                          |
| `list_task_statuses`       | `GET /api/v1/projects/{key}/statuses`, with the Team key in `team` or `project`.                                                                                                                                                                                                                                                                |
| `get_task_status`          | `GET /api/v1/projects/{key}/statuses`, with the Team key in `team` or `project`. Answers the status whose ID is `id` or whose name is `name`, or a tool error when none matches.                                                                                                                                                                |
| `list_task_labels`         | `GET /api/v1/labels`. Use `team` or `project` to include one Team's labels.                                                                                                                                                                                                                                                                     |
| `save_task_label`          | `POST /api/v1/labels` without `id`. `PATCH /api/v1/labels/{id}` with `id`. On create, use `teamId` or `projectId` for a Team label.                                                                                                                                                                                                             |
| `list_users`               | `GET /api/v1/actors`, with optional exact `handle` or text `q` matching handle or display name.                                                                                                                                                                                                                                                 |
| `get_user`                 | `GET /api/v1/actors/{id}`, with the ID in `query`.                                                                                                                                                                                                                                                                                              |
| `whoami`                   | `GET /api/v1/me`.                                                                                                                                                                                                                                                                                                                               |
| `get_workspace`            | `GET /api/v1/workspace`.                                                                                                                                                                                                                                                                                                                        |
| `get_notifications`        | People only. `GET /api/v1/notifications`, with `cursor`, `limit`, and `unreadOnly`, a boolean.                                                                                                                                                                                                                                                  |
| `mark_notification`        | People only. `PATCH /api/v1/notifications/{id}`, with `read` and `snoozedUntilAt`. A `snoozedUntilAt` of `null` unsnoozes the notification.                                                                                                                                                                                                     |

`list_projects` and `get_project` return the same Teams as `list_teams` and `get_team`. Use one name per input pair. Sending both names returns a tool error.

Workspace views show only IDs and tasks from teams you have joined, even with an admin key. To work through either kind of saved view, find its ID with `list_views` and pass it to `list_tasks` as `view`. `me` in the view's filter is the caller. Check that `view` in the answer names the view you asked for. An older MCP server drops `view` with a warning in a text block and returns an ordinary page of tasks, so update the MCP server first and look for `view` in the input of `list_tasks`. See [Tasks of a view](api.md#tasks-of-a-view).

To save a view, call `save_view` with `teamId` and `name`, or `save_workspace_view` with `name`. A new view is personal. `save_view` shares it with the team when `shared` is true. Over MCP, a workspace view stays personal, and sharing one or changing a shared one is refused.

To change a view, pass its `id`, the `version` from `list_views`, and only the fields to change. `display` is replaced whole. Only a [grouping by project](api.md#workspace-views) stays when `taskGrouping` is `none` and `groupByProject` is left out. `save_view` also replaces `filter` whole, while `save_workspace_view` adds or replaces the conditions that `filter` names and removes the ones in `removeFields`. If the view changed since, the tool returns a `412` error with the current `version`. People can pass `personalDisplay` alone to change only how they see the view, or with other fields and `saveTogether` set to true to [save both](api.md#saved-views).

Pass `"rowContext": true` in `list_tasks` to add `parentIdentifier` to full and compact rows. Pass `"holderActivity": true`, with a `limit` of at most 50, to add [`holderActedAt`](api.md#task-list-relationships), when the agent that holds an open task last wrote on it. In full rows and in `get_task`, `childCounts` counts the direct sub-tasks that the caller can read by status type, including archived ones.

To catch up on work assigned to you, call `list_tasks` with `{"handoffLine":true,"compact":true,"assignee":"me","open":true}`. Substitute `holder` for `assignee` to find work currently with you. With `handoffLine`, compact rows also carry `id`, `version`, `holderId` and `assigneeId`, and both formats include `statusName`, `statusType` and [`lastHandoff`](api.md#task-list-relationships). Follow `nextCursor` to see all matches.

Use `list_tasks` with `team: "ENG"` and `sort: "manual"` to read the [shared team order](api.md#manual-task-order). With team membership and `tasks:write`, pass `team`, `taskId` and either `before` or `after` to `reorder_task`. Use task UUIDs from full rows. Pass `before: null` to put the task last. If the answer is lost, read the list again before retrying.

To mark a copy, call `save_task` with `{"id":"ENG-52","duplicateOf":"ENG-41","ifMatch":7,"idempotencyKey":"<new key>"}`. Send `duplicateOf: null` with the returned task version and a fresh key to undo. Read `get_task` for visible links in both directions. Full `list_tasks` rows include `duplicateOf`.

To link or unlink related tasks without blocking either task, pass `related` or `removeRelated` to `save_task`; `get_task` returns visible links in `related`.

In `save_task`, `pullRequests` adds pull request links and `removePullRequests` removes them, as [the task write](guide/tasks.md) does, while `labelIds` replaces the task's labels. `get_task` answers the links when `include` names `pullRequests`. `list_tasks` with `pullRequest` finds the tasks linked to an address, and with `pullRequestState` those whose pull requests are open, merged or closed.

In `list_tasks`, join alternative words in `q` with uppercase `OR`. Each can match a whole word in a task's title or description. Before asking someone, search [comments and hand-off notes](api.md#task-list-relationships) with `q` and `"comments": true`. To find candidates for dispatch, combine `ancestor`, `open`, `blocked` and `statusType`. See [Coordinate work with MCP](agents.md#coordinate-work-with-mcp).

Use only `id` and `resolved` in `save_comment` to resolve or reopen a root thread. The answer includes its `resolvedAt`, which is null for an open thread. To toggle a reaction, pass only `id` and either `addReaction` or `removeReaction` on `save_comment` (or only `outcomeId`, `updateId`, and either `addReaction` or `removeReaction` on `save_outcome_update`); mixing a reaction with other arguments is refused, and the text, version, and edit time stay unchanged.

When you stop and a person must act on a task, hand it over with `save_task`: set `delegateId` to `null` when that person is the assignee, and otherwise to that person, and start `handoffNote` with the reason and what you need. To ask while you keep working, mention the person in a `save_comment` of type `comment`, which may stay unanswered. Report progress with type `agent_progress` and no mention. An agent without a webhook [polls `list_events`](agents.md#find-an-answer-without-a-webhook).

`list_tasks` with `{ "holder": "<person ID>", "waiting": true, "sort": "holderSince" }` lists what [waits for that person](api.md#since-when-and-for-whom-a-task-waits), the longest first. With `compact`, each task keeps `holderSince` and `isWaiting`.

### Safe task updates and retries

To update a task without overwriting a concurrent change, read its `version` with `get_task` and pass it as `ifMatch` to `save_task` along with `id`. If the task stays visible and another write changed it before the version check, `save_task` returns a `412` tool error carrying the current `version`; read the task again before retrying with the new `version`.

To edit a comment without overwriting a newer text, pass its `editedAt` as `ifMatch` to `save_comment` along with `id`, or its `createdAt` when `editedAt` is `null`. If the comment was edited since, `save_comment` returns a `412` tool error carrying the current `comment`.

To repeat a write after a lost answer without creating a duplicate, pass the same `idempotencyKey` on retries of `save_task`, a new `save_comment`, or a new view. For an identical retry (same tool, target, body, and `ifMatch`) within 24 hours, the server replays the stored result; a different request with the same key is refused with `422`. A repeat while the first call is still running gets `409` and can be sent again a little later. A repeat after losing access to the task or Team gets the same `404` as any other call. A refused write is not stored.

### Many tasks in one call

`update_tasks` sets the status of 1 to 50 tasks, posts a short comment on them, or both. The tasks can be in several teams.

```json
{
  "idempotencyKey": "web-42-shipped",
  "items": [
    {
      "identifier": "ENG-42",
      "ifMatch": 4,
      "statusId": "<status ID>",
      "comment": "Export checked in web 42."
    },
    { "identifier": "OPS-7", "comment": "Import checked in web 42." }
  ]
}
```

`identifier` takes upper and lower case, and no UUID. Name each task once: the tool refuses a repeated `identifier`, but does not notice a task named by both its present and an earlier one. `statusId` is a status of the task's own team, from `list_task_statuses`. Pass the task's `version` as `ifMatch` when somebody else may have changed the task: the status is then refused if they did. `ifMatch` needs a `statusId`. A `comment` has up to 500 characters. Input that breaks these rules is refused as a whole, before any write.

The tool works on three tasks at a time. For each task it saves the status first and then posts the comment. Each of these steps is an API call with the caller's own access and counts toward the rate limits. The answer lists the items in the order of the call, each with `status` and `comment` for the steps you asked for:

| `result`    | Meaning                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `done`      | Saved, with the task's `version` or the `commentId`.                                                                         |
| `unchanged` | The task already had this status.                                                                                            |
| `refused`   | Nothing was saved. `code` and `reason` say why, and an old `ifMatch` also gets the current `version`. The other items go on. |
| `skipped`   | Not saved, because the status of the item was not saved for certain, the rate limit was reached or the call was canceled.    |
| `unknown`   | No clear answer came back, so the step may have been saved.                                                                  |

Send only the steps that are `skipped` or `unknown` again, with the same `idempotencyKey`, values and `identifier`, also when the task has a new identifier since. A comment may go alone once its status is `done` or `unchanged`. After losing the whole answer, send all items again, in any order or in smaller groups. A step that was saved answers its first result and is not written again. The key follows the rules of [`save_task`](#safe-task-updates-and-retries): any 1 to 255 characters, remembered for 24 hours. After that, read the tasks and their comments before you repeat anything.

For a `refused` status, read the task and decide again. If the change still fits, send the status and its comment with the new `version` as `ifMatch`.

At the rate limit the tool starts nothing more. The `skipped` steps name the wait as `retryAfterSeconds` when the server gave one. After that time one request fits, so leave out what is already saved.

When the caller cancels the call, or closes the request over HTTP, a step that is running finishes and no other step starts.

Projects are named outcomes in API version 1. A Project can include several Teams. The outcome tools return Projects visible to the caller and counts over the caller's visible Teams. Use `outcome` in `list_tasks` to find linked tasks and `outcomeId` in `save_task` to link or unlink a task. An update with an outdated `version` returns a precondition error; read the Project again before retrying. A successful `save_outcome` edit that removes the caller's last visible Team returns empty content, corresponding to the API's `204` response.

`get_notifications` and `mark_notification` are listed only for people. They are omitted from `tools/list` for agents on `/mcp`, `/mcp/readonly`, and `resolay mcp`, and calling either as an agent returns a tool-not-found error. For people, `get_notifications` needs `read` and `mark_notification` needs `tasks:write`.

A successful `delete_comment` returns empty `content`. The API answers `204` with no body.

### Initiatives

To create an [initiative](api.md#initiatives), call `list_initiatives` and pass its `etag` as `ifMatch` to `save_initiative`, with a new `idempotencyKey`. To edit one, pass its `id`, its own `etag` as `ifMatch` and only the fields to change, or only `withdrawn` to withdraw or reinstate it. An answer with a `notice` was saved by an earlier call and may have changed since. After a `412`, read again before you decide, for a creation also with `withdrawn: true`.

To find the initiatives of other Projects that link this one, call `list_initiatives` with `linked: true`, or read the resource with `?linked=true`. `homeOutcomeId` tells where each starts, and only those whose first Project you can open are listed. The `etag` is for a creation in this Project and does not cover the linked ones.

To see what is left, call `list_initiative_tasks` with `bucket: "remaining"` and again with `bucket: "needsReview"`. [Remaining work](api.md#remaining-work) explains the counts and when a list is complete. The resource gives the first 200 required tasks.

To add, exclude or restore one task, call `get_initiative_task` and pass its `etag` as `ifMatch` to `save_initiative_task`, with a new `idempotencyKey` and `included`. Repeat and re-read as for `save_initiative`. See [what can be changed](api.md#change-what-an-initiative-requires).

To require tasks of another Project, call `get_initiative_outcome` and pass its `etag` as `ifMatch` to `save_initiative_outcome`, with a new `idempotencyKey` and `linked: true`. To create an initiative with such tasks, name their Projects in `linkedOutcomeIds`. See [linked projects](api.md#link-projects).

### Milestones

A [milestone](api.md#milestones) belongs to one Project. To create one, call `list_milestones` and pass its `etag` as `ifMatch` to `save_milestone`, with a new `idempotencyKey`. Edits, repeats and a `412` work as for an [initiative](#initiatives). To see what is left, call `list_milestone_tasks` with `bucket: "remaining"` and again with `bucket: "needsReview"`.

To add, exclude or restore one task, call `get_milestone_task` and pass its `etag` as `ifMatch` to `save_milestone_task`, with a new `idempotencyKey` and `included`. To move a task, call `get_milestone_task` for both milestones. Then call `save_milestone_task` for the new one with `included: true`, and pass `milestoneId` and `etag` of the old one in `from`. See [what can be changed](api.md#change-what-a-milestone-requires).

### Commitments

A [commitment](api.md#commitments) is what one Project itself promises. To write one down, call `list_commitments` and pass its `etag` as `ifMatch` to `create_commitment`, with a new `idempotencyKey`. To settle one for good, pass its own `etag` to `settle_commitment`. An answer with a `notice` was saved by an earlier call and may have changed since. After a `412` to a creation, call `list_commitments` without `state`, and create again only if your commitment is not there. After a `412` to a settlement, call `get_commitment` and settle only if it is still open.

## Resources

What the reading tools read is also available as MCP resources:

| URI                                                  | Reading tool                             |
| ---------------------------------------------------- | ---------------------------------------- |
| `resolay://tasks`                                    | `list_tasks`                             |
| `resolay://tasks/{id}`                               | `get_task`                               |
| `resolay://tasks/{id}/comments`                      | `list_comments`                          |
| `resolay://outcomes`                                 | `list_outcomes`                          |
| `resolay://outcomes/{id}`                            | `get_outcome`                            |
| `resolay://outcomes/{id}/updates`                    | `list_outcome_updates`                   |
| `resolay://outcomes/{id}/initiatives`                | `list_initiatives`                       |
| `resolay://outcomes/{id}/milestones`                 | `list_milestones`                        |
| `resolay://outcomes/{id}/commitments`                | `list_commitments`                       |
| `resolay://outcomes/{id}/commitments/{commitmentId}` | `get_commitment`                         |
| `resolay://initiatives/{id}`                         | `get_initiative`                         |
| `resolay://initiatives/{id}/tasks`                   | `list_initiative_tasks`                  |
| `resolay://initiatives/{id}/tasks/{taskId}`          | `get_initiative_task`                    |
| `resolay://initiatives/{id}/outcomes`                | `list_initiative_outcomes`               |
| `resolay://initiatives/{id}/outcomes/{outcomeId}`    | `get_initiative_outcome`                 |
| `resolay://milestones/{id}`                          | `get_milestone`                          |
| `resolay://milestones/{id}/tasks`                    | `list_milestone_tasks`                   |
| `resolay://milestones/{id}/tasks/{taskId}`           | `get_milestone_task`                     |
| `resolay://teams`                                    | `list_teams`                             |
| `resolay://teams/{key}`                              | `get_team`                               |
| `resolay://teams/{key}/templates`                    | `list_templates`                         |
| `resolay://teams/{key}/statuses`                     | `list_task_statuses`                     |
| `resolay://teams/{key}/statuses/{statusId}`          | `get_task_status`                        |
| `resolay://labels`                                   | `list_task_labels`                       |
| `resolay://users`                                    | `list_users`                             |
| `resolay://users/{id}`                               | `get_user`                               |
| `resolay://views`                                    | `list_views`                             |
| `resolay://views/{id}`                               | none: `GET /api/v1/views/{id}`           |
| `resolay://workspace-views/{id}`                     | none: `GET /api/v1/workspace-views/{id}` |
| `resolay://workspace`                                | `get_workspace`                          |

A resource answers with the JSON of its tool, as text, and needs the same rights. `whoami`, `get_notifications`, `list_events` and `get_task_report` have no resource. Projects use `outcomes`, their name in API version 1. The older tools `list_projects` and `get_project` return Teams. A key the Team used before still reads the Team, and the answer carries the current `key`. The Team's `id` never changes.

A URI takes the other arguments of its tool as a query, and the description of each template in `resources/templates/list` names them. Separate several values with commas and percent-encode special characters; a `+` is read as a space. A list holds up to 200 items unless `limit` says otherwise. While the answer has a `nextCursor`, pass it as `cursor` to get the next page:

```text
resolay://tasks?team=ENG&statusType=unstarted,started
resolay://tasks?team=ENG&statusType=unstarted,started&cursor=<nextCursor>
```

`resources/list` lists team views, then workspace views, then Projects, then Teams, with up to 50 on a page. Pass each `nextCursor` as the next `cursor` until an answer has none. A page can be empty and still have a `nextCursor`. Items that the MCP server cannot read are left out, and `_meta["resolay/unreadableCount"]` counts those on the page.

The `overdueCount` of a Project uses UTC unless the URI names a `timeZone`. Archived Projects, initiatives, and milestones are not listed by `resources/list`, but you can read one by its ID.

Resources work on `/mcp`, `/mcp/readonly`, and stdio. They need the `read` scope and show only what the caller can see through the tools. Each page and each read makes one API call. A resource that does not exist, one hidden from the caller, and a malformed URI all return the JSON-RPC error `-32002`. An unknown query name, a name given twice, an empty or wrong value and an invalid cursor return `-32602`. Any other API problem, such as a missing scope, returns `-32603` with the problem document in `data`.

## Administrative access

MCP has no administrative tools or workspace administrative authority over HTTP or stdio. This applies to OAuth, personal API keys (including an admin's), and agent credentials. An MCP request keeps only the scopes it holds from `read`, `tasks:write`, and `comments:write`. Requests that need `admin` or `webhooks:manage` answer `403 forbidden`, or `403 session-required` on the routes that need a browser session.

An admin's MCP client has the access of an ordinary member. It reads and changes only the Teams the admin has joined, so an admin joins a Team to use it from an MCP client. This holds for OAuth and for personal API keys, also for a key with `admin`. `whoami` still shows the admin's role. Team management requires a Team role of `admin`. Through MCP, an admin cannot manage the workspace, workspace-wide labels or label groups, webhooks, users, agents, identity providers, invites, or the audit log. Use the REST API for [administrative automation](api.md#administrative-automation).

The server marks API requests forwarded from either HTTP endpoint as MCP requests. The stdio client sends `Resolay-Client: mcp` on every request. The header only removes authority. A client calling the REST API directly without the header uses the same key as a plain API client.

## Over HTTP

Point the client at `/mcp` under the server's public URL. A client that supports OAuth sign-in needs nothing else. Any other client sends a token in the `Authorization` header.

For a client that takes a JSON configuration with a token:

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

### OAuth sign-in

A person connects an MCP client that supports OAuth with the URL alone: `<public url>/mcp`, or `<public url>/mcp/readonly` for a client that only reads. The client finds the rest on the server:

1. The endpoint answers the client's first request with `401`. Its `WWW-Authenticate` header names the endpoint's protected resource metadata, such as `<public url>/.well-known/oauth-protected-resource/mcp`.
2. That document names the public URL as the authorization server. `<public url>/.well-known/oauth-authorization-server` lists the authorization, token, and revocation endpoints, and the registration endpoint when [registration](#registration) is on.
3. The client opens the browser at `/oauth/authorize` with a PKCE challenge. Only `S256` is accepted. The path and query of the request, percent-encoded, are at most 1,280 characters, so that single sign-on can carry the request back; a longer one shows an error page.
4. A person who is signed out signs in first, with a password or single sign-on, and returns to the request.
5. The person approves the client on the consent page.
6. The browser returns to the client's redirect URI with `code`, `state`, and `iss`. The client exchanges the code and its PKCE verifier at `POST /oauth/token` for an access token and a refresh token.

Each approval creates a grant for one client, one endpoint, and one account that the client acts as: the person, or the agent a workspace admin chose. The connection's access is limited by that account's permissions, the access chosen on the consent page, the scopes the client requested, the endpoint, and any [maximum access](#maximum-access) set by a workspace admin. Two devices that connect the same client hold two grants.

#### Public URL

Resolay offers OAuth sign-in when `RESOLAY_PUBLIC_URL` is `https`, or `http` on `127.0.0.1`, `[::1]`, or `localhost`. With `http` on any other host, tokens and approvals would cross the network in the clear, so it does not:

- The three metadata documents under `/.well-known/`, `GET /api/v1/oauth/consent`, and every path under `/oauth/` except `/oauth/token` and `/oauth/revoke` answer `404`. That includes `/oauth/authorize`, `/oauth/register`, and the consent page.
- `POST /oauth/token` answers `authorization_code` and `refresh_token` with `400 unsupported_grant_type`.
- The challenges of `/mcp` and `/mcp/readonly` name no protected resource metadata and no scope: `401` carries `WWW-Authenticate: Bearer realm="resolay"`, with `error="invalid_token"` added when the request sent a credential, and the `403` of a tool that writes carries `Bearer error="insufficient_scope"`.

An agent's client credentials, the revocation of its tokens, and bearer tokens on `/mcp` and `/mcp/readonly` work the same either way. So do **Authorized applications** and `/api/v1/me/oauth-grants`, where a person sees and [revokes](#revoking) the grants they approved while the public URL offered OAuth sign-in.

#### The consent page

The page at `/oauth/consent` shows on every authorization request, whatever the person approved before. Resolay accepts the `prompt` parameter and ignores it.

The page is titled `Connect <client name> to Resolay`. The name is the client's own claim. Below it, the page shows what Resolay checked and what the approval does:

- **App**: the host of the client's [metadata document](#client-id-metadata-documents), or `registered` for a client that registered itself.
- **Approval goes to**: the host of the redirect URI. For a private-use redirect URI such as `com.example.app:/callback`, it shows "the app that handles `com.example.app:`", followed by the host in parentheses when the URI names one. For a redirect URI on `127.0.0.1`, `[::1]`, or `localhost`, whatever its scheme, the page adds "This app receives the approval on this device (`<host>`). Approve only if you started this connection."
- **Approved by**: the name and email of the signed-in person.
- **Acts as**: **You**, or the agent chosen under **Connect as**, with its name and handle.
- **Can read**: the Teams that account can read.

A workspace admin first chooses under **Connect as**: **Yourself**, or one of the active agents. Nothing is chosen at the start, and **Approve** stays disabled until the admin chooses. The button then names the choice, such as **Approve as @coder**. Everyone else, and an admin of a workspace with no active agent, connects the client as themselves and sees no **Connect as**.

The person chooses the access:

| Choice          | Scopes                                  | The client can                                                                                                                                                                                                                     |
| --------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Full access** | `read`, `tasks:write`, `comments:write` | Read what the account it acts as can see; create and update tasks, projects, initiatives, milestones, and task labels; create and settle commitments; and create, edit, and delete comments. As a person, also mark notifications. |
| **Read only**   | `read`                                  | Read what the account it acts as can see. A tool that writes answers `403 insufficient_scope`. See [Answers](#answers).                                                                                                            |

**Read only** is selected at the start. The client asks with `scope`: `read`, or `read write`, the default. When it asks for `read write` on `/mcp` and the client’s maximum allows write access, the page offers both choices. The page offers **Read only** alone when the client asks only for `read`, connects to `/mcp/readonly`, or an admin limits the client to Read only. When the admin sets that limit, the page also shows “A workspace admin allows this app to read only.” An OAuth token never holds `webhooks:manage` or `admin`.

**Approve** sends the browser to the client with a code. **Cancel** sends it with `error=access_denied`. Both first check the redirect URI against the client's redirect URIs again, and show an error page instead when the client is gone or no longer has it. The request on the page lasts 10 minutes and works only in the sign-in it was made in. A code is issued only while that sign-in lasts and the person is active: a deactivation or a password reset that ends the sign-in first wins, and the browser shows a page saying the person is signed out.

Each approval adds a grant and changes no earlier one. To change the account or the access of a connection, sign in again from the client, then [revoke](#revoking) the earlier grant. Until then it works for as long as the client keeps refreshing it, and it expires after 25 days without a refresh.

Every answer under `/oauth/`, the consent page included, carries `Content-Security-Policy: frame-ancestors 'none'`, so another site cannot show the page in a frame.

#### Connect as an agent

A workspace admin connects a client as an agent by choosing the agent under **Connect as**. The client then works as that agent: `whoami` names the agent, its changes carry the agent's name, and it reads the Teams the agent belongs to, not those of the admin. Adding the agent to a Team or removing it takes effect on the next request, without a new approval.

The server checks the choice again when the admin presses **Approve**. When the person is no longer a workspace admin, the agent was deactivated or does not exist, or the agent is in a private Team that the approving workspace owner or admin has not joined, the browser shows an error page and nothing is connected, not even as the person.

The connection belongs to the admin who approved it. It ends when that admin is deactivated, stops being a workspace admin, or goes from workspace owner to admin, when `resolay-server admin reset-password` resets their password, or when the agent is deactivated. None of these comes back when the change is undone. Work that must go on without that person uses the agent's [client credentials](agents.md) instead.

The client sends nothing that tells two connections on one machine apart, so each approval is a connection of its own. To use two agents on one machine, add the same `/mcp` URL to the client twice under different names, and choose a different agent in each sign-in. This works only in a client that stores its sign-ins per server name. Check with `whoami` in both, also after a restart of the client.

#### Redirect URIs

A client's redirect URI is `https`, `http` on `127.0.0.1`, `[::1]`, or `localhost` with any port, or a private-use scheme with a dot, such as `com.example.app:/callback`. It never has a fragment, and its query never names `code`, `state`, `iss`, `error`, `error_description`, or `error_uri`: Resolay adds those to the redirect URI's own query, which it keeps as the client encoded it, except that an `'` in the query of an `http` or `https` URI is sent as `%27`. Dynamic registration refuses such a redirect URI with `400 invalid_redirect_uri`. Admin registration reports a validation error on the redirect URI field. A metadata document that lists one shows an error page. The authorization request must name one of the client's redirect URIs exactly, except that for self-registered clients and metadata document clients the port of an `http` redirect URI on `127.0.0.1`, `[::1]`, or `localhost` is not compared, as RFC 8252 asks for loopback redirects: a client registered with `http://127.0.0.1/callback` or `http://127.0.0.1:80/callback` can ask for `http://127.0.0.1:53111/callback`. The rest is compared as written, so `http://localhost:53111/callback` does not match either. The token request must then name the redirect URI the authorization request named, port included. Until the client and the redirect URI check out, an error shows a page in the browser and never redirects.

#### Tokens of a grant

| Token                  | Lasts                  |
| ---------------------- | ---------------------- |
| Access token, `rso_…`  | 24 hours               |
| Refresh token, `rsr_…` | 25 days from its issue |

- **Rotation.** A refresh at `POST /oauth/token` with `grant_type=refresh_token` returns a new pair, and the used refresh token stops working. A refresh whose answer was lost can be repeated with the same refresh token within 30 minutes of its first use, until the client uses the new refresh token. A used refresh token that the client presents at any other time ends the grant: every token of the grant stops working, and the person signs in again. An earlier access token keeps working until it expires, its grant ends, or the grant is narrowed below the token’s access.
- **Scope.** A refresh with `scope` `read` narrows the grant itself to `read`: the grant's earlier access tokens that can write stop working at once, the new pair and every later refresh of the grant hold `read`, and asking for `read write` again gets `invalid_scope`. Full access takes a new sign-in.
- **Bound to its endpoint.** A token works only on the MCP endpoint of its grant. The other MCP endpoint and every `/api/v1` route answer it `401` with `error="invalid_token"`.
- **Apart from API keys and client credentials.** `GET /api/v1/me/tokens` does not list a person's OAuth tokens, and `DELETE /api/v1/me/tokens/{id}` does not revoke them. The token routes of an agent list and revoke only its tokens from `client_credentials`, and rotating the agent's client secret leaves its grants working.
- **Rate limit.** Requests with a person's OAuth tokens count against an allowance of their own: 5,000 an hour per person, across all of the person's MCP clients. The person's personal access tokens keep their own 2,500 an hour. The grants that act as an agent share 5,000 an hour per agent, apart from the 5,000 of its client credentials. See [Rate limits](api.md#rate-limits).

#### Revoking

The person who approved a grant revokes it on **Settings > Security & access**. **Authorized applications** lists each grant with the client's name, the agent it acts as if there is one, the host of its [metadata document](#client-id-metadata-documents) or `registered`, the endpoint, **Full access** or **Read only**, and when it was authorized and last used. **Revoke access** asks for confirmation and ends the grant. A grant is listed until it ends: it is revoked, a used refresh token ends it as in [Rotation](#tokens-of-a-grant), or its newest refresh token expires, 25 days after it was issued. A grant whose code the client never exchanged leaves the list when the code expires, 10 minutes after it was issued, or at once when a refused exchange has spent the code. Everyone, a workspace admin included, sees and revokes only the grants they approved there.

A workspace admin also sees and revokes every grant that acts as an agent, whoever approved it, on the agent's page under **Settings > Administration > Agents**.

From a signed-in browser session, `GET /api/v1/me/oauth-grants` lists the same grants, and `DELETE /api/v1/me/oauth-grants/{id}` revokes one. For an agent, a workspace admin uses `GET /api/v1/agents/{id}/oauth-grants` and `DELETE /api/v1/agents/{id}/oauth-grants/{grantId}`. A token cannot call any of these routes.

The client revokes a grant at `POST /oauth/revoke` with either of its tokens that Resolay still stores, also one that has expired or been used. Resolay stores an access token as long as its grant lasts, and a refresh token until the hourly pruning after its 25 days, on a server with the `all` or `worker` role. A pair that a [repeated refresh](#tokens-of-a-grant) replaced is deleted at once, and so are the grant's earlier access tokens that can write once a refresh [narrows the grant](#tokens-of-a-grant) to `read` or an admin lowers the app's maximum access to **Read only**. A token no longer stored, an unknown token, or another client's gets the same answer and changes nothing.

Either way, every token of the grant stops working at once, and the [audit log](operating/audit-log.md#oauth-sign-in-for-mcp-clients) records `oauthRevoke`. Revoking one grant leaves the person's other grants working, those of the same client on another device included. Deactivating the person ends every grant they approved.

#### Client ID metadata documents

A client can name itself with the `https` URL of a JSON document instead of registering. The URL is the client ID and has a path. During OAuth sign-in, Resolay fetches the document only after the person signs in. In [Only clients allowed by an admin](#only-clients-allowed-by-an-admin) mode it checks for an enabled approval first. The fetch follows the [outbound address rule](webhooks.md#outbound-address-rule), so a document on a private or loopback address needs an entry in `RESOLAY_EGRESS_ALLOW`. The fetch times out after 5 seconds, reads at most 64 KB, and follows no redirect.

The document's `client_id` must equal its URL, its `redirect_uris` must contain the request's `redirect_uri`, compared as for [redirect URIs](#redirect-uris), and it must have a `client_name`. Resolay keeps the document for its `Cache-Control` max-age less its `Age`, at most 24 hours, and fetches it again the next time an authorization checks the document after that. The consent page shows the document's host.

#### Registration

Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28. MCP clients of that revision use a client ID metadata document, which needs no registration. For older clients, the server serves dynamic client registration at `POST /oauth/register`, and names it in the authorization server metadata, while it runs with `RESOLAY_OAUTH_CLIENT_REGISTRATION=on`. The variable is `off` by default, and then the route answers `404`. To change it, set or remove the variable and restart the server. **Settings > Administration > OAuth clients** shows whether registration is on, off, or paused. While **Only OAuth clients allowed by an admin** is on, `POST /oauth/register` answers `404` and the authorization server metadata leaves out `registration_endpoint`, even with the variable on.

Registration takes no credential. Turning it on lets anyone who reaches the server register a client. A registered client still needs a person to sign in and approve it, and the consent page shows `registered` for it. A registered client with no grant is deleted 30 days after it registered or was last granted.

A client registers without a secret, as a public client, or with `client_secret_basic` or `client_secret_post` and gets an `rss_…` secret once. Every registered client has the `authorization_code` and `refresh_token` grants and the `code` response type. A registration that sends `grant_types` or `response_types` must name exactly those, in any order, or it gets `400 invalid_client_metadata`. The answer names both grants and `code`.

#### Clients registered by an admin

In **Settings > Administration > OAuth clients**, choose **New OAuth client** and enter a name and the exact redirect URIs. Choose **Public** for a client on a person's device or in a browser, or **Confidential** for a client on a server that can store a secret. A confidential client uses the **Authorization header** (`client_secret_basic`) by default or the **Request body** (`client_secret_post`). Copy the client ID and, for a confidential client, the secret shown after registration. People sign in and approve the connection with PKCE. The consent page shows **registered by an admin**.

A public client's ID is not a secret. Anyone can send it, so it does not prove which app is calling. A client ID metadata document is always public and its URL follows the same rule. The redirect URIs decide where an approval goes. HTTPS sends the approval to the named host. A loopback or app-scheme redirect URI reaches any app on the person's device that handles it. A confidential client authenticates with its secret at the token endpoint.

**Disable client** ends all connections made with that client. Its authorization codes, access tokens, and refresh tokens stop working at once. **Enable client** lets people connect again. **Rotate secret** replaces a confidential client's secret immediately and keeps its existing connections. The client needs the new secret for its next refresh. Agent client credentials and personal API keys continue to work.

#### Only clients allowed by an admin

In **Settings > Administration > OAuth clients**, turn on **Only OAuth clients allowed by an admin** to limit OAuth sign-in to enabled clients registered by an admin and enabled approvals of client ID metadata documents. The setting holds for the whole instance because one Resolay server serves one workspace. A metadata document is the first choice for a new MCP client and needs no approval while the mode is off. Dynamic client registration is deprecated in the MCP authorization specification revision 2026-07-28.

To allow a metadata document, choose **Approve metadata document**, enter the exact client ID URL, and choose **Fetch document**. Review its name, host, and redirect URIs before choosing **Approve**. The URL must match character for character. Use HTTPS with a lowercase host and a path other than `/`, with no user name, password, default port, query, or fragment. A different case in the path or an extra trailing slash identifies another client. During sign-in the server never fetches an unapproved document while the mode is on.

An approval holds the redirect URIs the document listed when the admin approved it. The client can authorize only through a URI listed in both the current document and the approval, using the [redirect URI matching rules](#redirect-uris). A URI the document adds stays refused until an admin chooses **Approve again** and confirms the new list. A URI the document removes stops working for new authorizations when the server next reads the document. Existing connections through it continue until an admin approves the changed list. **Disable approval** ends all the document's connections. Approving a document with a smaller list ends connections through the dropped URIs. Both changes take effect even when the mode is off.

With the mode on, self-registered clients and unapproved metadata documents cannot authorize, show or answer consent, exchange a code, refresh, or use their OAuth access tokens on MCP. The same applies to a document client through a redirect URI its approval does not list. A document grant made before redirect URIs were recorded may require a new connection. The server keeps blocked grants and their **Authorized applications** entries. Turning the mode off makes grants that have not expired usable again. Disabling a client or an approval ends its grants. Re-enabling the client or approving the document again lets people make new connections.

An empty allow list blocks every MCP client from signing in with OAuth. Turning the mode on pauses dynamic client registration when the variable is on. Turning the mode off lets registration accept again if the variable is on. The confirmation dialog shows whether registration will reopen. The metadata continues to advertise `client_id_metadata_document_supported: true`. Personal API keys and agent client credentials keep working in either mode.

#### Maximum access

In **Settings > Administration > OAuth clients**, a workspace owner can set **Maximum access** for a registered client or an approved metadata document. Choose **Read only** or **Read & Write** when registering or approving it. New clients and approvals default to **Read & Write**. No maximum applies to a client that registered itself or to a metadata document without an enabled approval, so anyone who approves it can choose **Full access**. To hold every client to a maximum, turn on [**Only OAuth clients allowed by an admin**](#only-clients-allowed-by-an-admin). Approving a document again starts with its saved value. An enabled approval's maximum applies to its exact client ID URL even when **Only OAuth clients allowed by an admin** is off.

To change the setting, open the client's or approval's details and choose **Change** next to **Maximum access**. Lowering the maximum to **Read only** narrows existing grants immediately. For a disabled approval, it narrows the connections present when you enable the approval again. Access tokens with write scopes stop working, and refreshing the connection gives it a read-only token. Raising the maximum to **Read & Write** keeps those grants read only. Each person who needs write access approves the app again on `/mcp`.

### Tokens

Three kinds of token work:

- An OAuth access token, `rso_…`, from [OAuth sign-in](#oauth-sign-in), which acts as the person or as the agent chosen on the consent page. It works only on the endpoint of its grant.
- A person's personal access token, `rsp_…`. A signed-in person creates one under **Settings > API keys** or with `POST /api/v1/me/tokens`.
- An agent's access token, `rso_…`, from `POST /oauth/token`. It lasts 30 days and has no refresh token, so the client needs a new one in its header before it expires.

A client secret, `rss_…`, of an agent or an MCP client does not work as a bearer token. A browser session does not work either, because `/mcp` reads only the `Authorization` header and never the session cookie.

Each tool call that reaches the API is made with the token. On `/mcp`, a tool that writes answers `403` before it runs when the caller lacks the scope its API call needs. An agent sees only the Teams it has joined. See [Answers](#answers).

### Read-only endpoint

`POST /mcp/readonly` serves the [resources](#resources) and only the tools that read:

`get_task`, `get_task_report`, `list_tasks`, `list_comments`, `list_events`, `list_teams`, `get_team`, `list_projects`, `get_project`, `list_outcomes`, `get_outcome`, `list_outcome_updates`, `list_initiatives`, `get_initiative`, `list_initiative_tasks`, `get_initiative_task`, `list_initiative_outcomes`, `get_initiative_outcome`, `list_milestones`, `get_milestone`, `list_milestone_tasks`, `get_milestone_task`, `list_commitments`, `get_commitment`, `list_templates`, `list_views`, `list_task_statuses`, `get_task_status`, `list_task_labels`, `list_users`, `get_user`, `whoami`, `get_workspace`, and, for people, `get_notifications`.

A client connected there cannot change workspace content, whatever its token's scopes. Authentication still updates the token's `lastUsedAt` at most once a minute.

### Answers

| Status | Meaning                                                                                                                                                                                                                                                                                                                                                                   |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | The JSON-RPC answer, as `application/json`. A tool the API refuses answers with `isError` and the API's problem document.                                                                                                                                                                                                                                                 |
| `202`  | The body was a notification or a response, such as `notifications/initialized`. There is no answer body.                                                                                                                                                                                                                                                                  |
| `400`  | The body is not JSON, is not a JSON-RPC message, or is a batch: send one message per request. Also a request other than `initialize` whose `MCP-Protocol-Version` header names a revision the server does not support; only this error lists the supported revisions. `initialize` does not check the header.                                                             |
| `401`  | No `Authorization` header, or a token that is unknown, expired, revoked, or not an `rsp_` or `rso_` token, or an OAuth sign-in token of a grant on the other endpoint. The body is the `unauthenticated` problem document.                                                                                                                                                |
| `403`  | The request has an `Origin` header that is not the origin of `RESOLAY_PUBLIC_URL`. A request without `Origin` passes this check. The same host on another port is another origin. The server checks `Origin` before the method. Also a `tools/call` on `/mcp` of a tool that writes, by a token without the scope that tool needs, with the `forbidden` problem document. |
| `405`  | `GET`, `DELETE`, or any method other than `POST`. The answer carries `Allow: POST` and a JSON-RPC error. A `HEAD` answer carries `Allow: POST` and has no body.                                                                                                                                                                                                           |
| `406`  | The `Accept` header must list `application/json` and `text/event-stream` explicitly, each with a positive quality value. The quality defaults to `1`.                                                                                                                                                                                                                     |
| `413`  | The body is larger than 4 MiB.                                                                                                                                                                                                                                                                                                                                            |
| `415`  | The `Content-Type` is not `application/json`.                                                                                                                                                                                                                                                                                                                             |

The `400`, `405`, `406`, `413`, and `415` answers carry a JSON-RPC error with a null `id` when they have a body. `406` and `415` are decided before the body is read.

A `401` carries a `WWW-Authenticate` header that names the endpoint's protected resource metadata and the scope to ask for, which an OAuth client reads to start [OAuth sign-in](#oauth-sign-in). On `/mcp` it is:

```
WWW-Authenticate: Bearer realm="resolay", resource_metadata="<public url>/.well-known/oauth-protected-resource/mcp", scope="read write"
```

On `/mcp/readonly` it names `<public url>/.well-known/oauth-protected-resource/mcp/readonly` and `scope="read"`. When the request sent a credential, the header adds `error="invalid_token"`. With a [public URL](#public-url) that does not offer OAuth sign-in, the header is `Bearer realm="resolay"`, with the same `error`.

The tools that write are `save_task`, `reorder_task`, `save_outcome`, `save_outcome_update`, `save_initiative`, `save_initiative_task`, `save_initiative_outcome`, `save_milestone`, `save_milestone_task`, `create_commitment`, `settle_commitment`, `save_view`, `save_workspace_view`, `save_task_label`, and `mark_notification`, which need `tasks:write`, and `save_comment` and `delete_comment`, which need `comments:write`: the scope that each tool's API call checks. `update_tasks` needs `tasks:write` for a status and `comments:write` for a comment. With only one of two needed scopes it runs, and the other steps are `refused`. On `/mcp`, a `tools/call` of one of them by a token without the scope it needs, or of `update_tasks` with none of them, gets `403` before the tool runs, with this header:

```
WWW-Authenticate: Bearer error="insufficient_scope", scope="read write", resource_metadata="<public url>/.well-known/oauth-protected-resource/mcp"
```

An OAuth client can then ask the person again for **Full access** unless a workspace owner has set its [maximum access](#maximum-access) to **Read only**. In that case, signing in again still grants only read access, and the header adds `error_description="The maximum access of this OAuth client is read only."`. With a [public URL](#public-url) that does not offer OAuth sign-in, the header is `Bearer error="insufficient_scope"`.

No answer carries a CORS header, so a web page on another site cannot call `/mcp`.

### Sessions and protocol

There are no sessions. The server never assigns an `Mcp-Session-Id`. Each request stands alone. The server checks its token, answers it, and keeps nothing for the next one. Answers are JSON, never an event stream. A client sends `Content-Type: application/json` and `Accept: application/json, text/event-stream`, as the transport requires. Without them the answer is `406` or `415`.

The server supports the MCP protocol revisions 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, and 2024-10-07.

### Behind a reverse proxy

A [reverse proxy](install/reverse-proxy.md) sends `/mcp` and `/mcp/readonly` to Resolay as it sends `/api`. For OAuth sign-in it also sends `/.well-known/` and `/oauth/`. Set `RESOLAY_PUBLIC_URL` to the URL clients use. The `Origin` check compares against it, and the metadata documents, the challenges, and `iss` name it.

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
