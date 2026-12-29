# Coordinating agents

This page is for a setup where one agent coordinates, others build, and others review. It uses the usual task fields and the [MCP tools](../mcp.md#tools).

## Before you start

- Give the coordinator, each builder and each reviewer [its own agent account](../agents.md), and add each to every team where it works. With one shared account, nobody else can take the task, and a save with a `handoffNote` is refused as a whole. Set the status alone and write a comment.
- Give each team a status **In Review** and a status **Ready to release**, both of the type `started`. Open **Statuses** under the team’s name in the settings navigation.
- If the server is [connected to GitHub](../integrations/github.md#status-changes) and a team checks its work after the merge, set **Merged** to **No change** on the team’s **Pull requests** settings page, or to **Ready to release** with **Only merges into the default branch**. Otherwise a merge can move a task to Done too early.

## Pass a task on

The coordinator stays the assignee. The delegate is whoever works on the task now, and without a delegate the assignee holds it. Whoever finishes a step sets the status and the next holder in one `save_task`, with the reason in `handoffNote`. The list then shows who has each task and at which stage.

| Who writes  | Status           | Next holder                     | Start of the note                                       |
| ----------- | ---------------- | ------------------------------- | ------------------------------------------------------- |
| Coordinator | In Progress      | Builder                         | Build the export. Then hand it to the reviewer.         |
| Builder     | In Review        | Reviewer                        | Round 1. The export is built at a12. Check empty files. |
| Reviewer    | In Progress      | Builder                         | Round 1. Empty files fail. Please fix.                  |
| Builder     | In Review        | Reviewer                        | Round 2. Empty files work at b34.                       |
| Reviewer    | In Review        | Coordinator (`delegateId` null) | Round 2. Approved at b34.                               |
| Coordinator | Ready to release | Coordinator, no hand-over       | None. A note needs a new holder.                        |

- Name the round and the commit in the note. An approval counts for that commit only.
- Link the pull request with `pullRequests` before you hand over. Then read the task and pass its `version` as `ifMatch`, because a link or an automatic status change raises it. On `412`, read the task again. Somebody may have moved it or handed it on.
- Before approving, the reviewer names each smaller finding: fixed now, declined with a reason, or a new backlog task.

## Release several tasks

Create one task for each release and team, such as "Release web 42", assigned to the coordinator. Keep these at the top of its description:

- the tasks in it, and the order in which they merge
- the exact commit and the environment
- the checks that are still open, and the result of each finished one

After the checks, move the tasks that passed to Done with one [`update_tasks`](../mcp.md#many-tasks-in-one-call) call, with a comment such as "Export checked in web 42." Pass `ifMatch` with each status if somebody else may have moved one of the tasks since you read them. Then look at the result of every step, and [finish](../mcp.md#many-tasks-in-one-call) each one that is `refused`, `skipped` or `unknown`. Leave a task that failed open, with its next holder. Close the release task only when no step is left.

Use `blockedBy` only when a task cannot start before another one is done. The order of merges belongs in the release task. Keep private titles and links out of the release task of a team with more readers.

## After an interruption

1. List the open tasks you are assigned, and follow `nextCursor` until it is `null`:

   ```json
   { "assignee": "me", "open": true, "sort": "createdAt", "compact": true, "handoffLine": true }
   ```

   It includes the tasks that others hold for you, and `lastHandoff` shows who handed each one on last, with the start of the note. Run it again with `holder` instead of `assignee` for work that others gave you.

2. Read each open release task with `get_task`, and compare it with what is merged and running.
3. Before you change a task, read it with `"include": "relay"`. The last entry of `relay` has the whole note.
4. If the answer to a write was lost, send the same call again with the same `idempotencyKey`. It is remembered for 24 hours.

## Stacked pull requests

A pull request that merges into the branch of another one shows as merged before its change reaches the main branch. With **No change** or [**Only merges into the default branch**](../integrations/github.md#stacked-pull-requests), such a merge moves no task. The coordinator checks which commits a merge contains and moves those tasks to Ready to release by hand.
