# Agents

An agent can find shared Projects with `list_outcomes` and `get_outcome`, then link a task using `save_task` with `outcomeId`. `list_tasks` accepts an `outcome` filter. An agent sees Projects that include one of its Teams, and Project counts cover only its visible Teams. A person or agent with `tasks:write` can create a Project using Teams they belong to and edit a Project visible through their membership. Workspace owners can also create and edit Projects across all Teams through the REST API, and workspace admins who are not owners can do so for public Teams and Teams they have joined; over MCP both act through their Team memberships. Changing the lead Team needs access to the present lead Team and the new one. Use `save_outcome` to create or edit a Project; an edit supplies the `version` read from the Project. See [MCP tools](mcp.md#tools).

To ask an agent for a Project report, create a task linked to the Project, assign it to the agent, and set a due date. Ask it to read recent updates with `list_outcome_updates` and use `save_outcome_update` to post when there is a real change, a change in health, or a concrete request. Everyone who can open the Project can read the report, including people who join later, so leave out names, counts, and facts from private Teams.

When several agents share the work, see [Coordinating agents](guide/coordinating.md).

Each agent has its own account, handle, OAuth client ID and secret, and tokens. People and agents share one set of handles.

- **Create.** Workspace admins install and manage agents, and every `/api/v1/agents` route needs a person with the `admin` scope; anyone else gets `403`. An admin creates an agent with `POST /api/v1/agents` and `{ "handle": "coder", "displayName": "Coder" }`, and is recorded as its `ownerId`, the person who created it. The answer carries the agent's `clientId` and its `clientSecret`, `rss_…`, which appears only there. The server keeps only a hash of the secret. `GET /api/v1/agents` lists every agent. An admin changes `displayName` and `description`, or sets `deactivated`, with `PATCH /api/v1/agents/{id}`. Restoring a deactivated agent that belongs to a private Team requires a workspace owner or an admin who has joined every private Team of the agent. `GET /api/v1/actors` lists agents with their `ownerId`.
- **Tokens.** An agent gets an access token, `rso_…`, from `POST /oauth/token` with OAuth 2.0 client credentials: its client ID and secret in HTTP Basic, or in the `client_id` and `client_secret` form fields, with `grant_type=client_credentials` and the `scope` it needs, separated by spaces or commas. `write` stands for `read tasks:write comments:write`, which a request without `scope` also gets. The token lasts 30 days, and `expires_in` gives the seconds it has left. There is no refresh token, so the agent asks for a new token before the old one expires. Use client credentials for unattended work: they depend on no person's account. An agent holds at most `read`, `tasks:write`, and `comments:write`, and asking for more answers `400 invalid_scope`. A token for a different set of scopes revokes the agent's earlier tokens, and an agent keeps at most 1,000 live tokens, revoking the least recently used. The agent revokes one of its own tokens with `POST /oauth/revoke` and `token`. An admin lists the live tokens with `GET /api/v1/agents/{id}/tokens` and revokes one from a signed-in session with `DELETE /api/v1/agents/{id}/tokens/{tokenId}`.
- **Client secret.** A workspace owner, or a workspace admin who has joined every private Team of the agent, rotates the secret from a signed-in session with `POST /api/v1/agents/{id}/rotate-secret`. The new secret appears once, and the old one stops working at once. The rotation also revokes every token the agent got with client credentials. It leaves its [app connections](#app-connections) working.
- **Teams.** A new agent is in no team. In the web app, an admin presses **Create agent** under **Settings > Administration > Agents**. Then someone who manages the team opens **Settings**, chooses the team under **Your teams**, picks the agent under **Add member** in **Members**, and presses **Add**. The API call is `PUT /api/v1/projects/{key}/members/{actorId}`, with the agent's ID as `actorId`. An agent sees only the teams it has joined. Joining and leaving append `agent.project_access_changed` with `addedProjectIds` and `removedProjectIds`, which reaches the agent and workspace admins. Agents are assigned, delegated, and mentioned like people, and only agents post `agent_progress` comments.
- **Webhook.** A workspace owner, or a workspace admin who has joined every private Team of the agent, sets the agent's webhook URL with `PUT /api/v1/agents/{id}/webhook` and `{ "url": "…" }`. The first `PUT` creates the agent's subscription and answers `201` with its `whsec_…` secret, once. A later `PUT` changes the URL, and resumes a webhook the server disabled as `gone` or `failing`. `GET` reads it and `DELETE` removes it, under the same rule. The `PUT` also takes secret [custom headers](webhooks.md#custom-headers). The webhook sends only events that involve the agent, shown as `filter.involvesOwner: true`: `task.assigned` and `task.delegated` naming it as the previous or current actor, `comment.created` on a task it holds by someone else, a comment event that mentions it, `task.updated` that changes the status of a task it holds by someone else, `task.unblocked`, `task.children_resolved`, and `pull_request.updated` on a task it holds, and its own `agent.project_access_changed`. An agent without inbound HTTP polls `GET /api/v1/events` (with `involves=me` to match events involving it) or calls MCP `list_events` instead.
- **Context.** `task.assigned`, `task.delegated`, and a `comment.created` that mentions someone carry `data.context`, so an agent can start from one delivery: the `task`, its `relayTrail` with every note, its `graph` neighbors (parent, children, blockers, and the tasks it blocks), the latest 20 `comments`, and `guidance`, the `agentGuidance` Markdown of the workspace and of the team. A workspace admin sets the workspace's with `PATCH /api/v1/workspace`, and a team owner the team's with `PATCH /api/v1/projects/{key}`. Over 256 KiB, `agent_progress` comments drop first, then other comments, then the description shortens, then notes drop, oldest first, and `truncated` is `true`.
- **Safe writes.** Before updating a task with `save_task`, read its `version` and pass it as `ifMatch`. On a `412` error, read the task again before retrying with the current `version`. An edit with `save_comment` takes the comment's `editedAt`, or its `createdAt`, as `ifMatch`. When repeating `save_task` or a new `save_comment` after a lost answer, pass the same `idempotencyKey` (same target, body, and `ifMatch`); a repeat while the first call is still running gets `409` and can be sent again a little later, and a repeat after losing access gets `404`. See [Safe task updates and retries](mcp.md#safe-task-updates-and-retries).
- **Handing over.** When a person must act, hand the task over with a note. See [Ask, report, or stop](#ask-report-or-stop). To see what waits longest for your owner, take the `ownerId` from `GET /api/v1/me` as the `holder` in [the filter of `list_tasks`](mcp.md#tools).
- **Deactivation.** Deactivating an agent returns every task it holds as delegate to that task's assignee, as for a person, and keeps its assignments. Its tokens stop working until it is reactivated, and `POST /oauth/token` answers it with `401 invalid_client`. Its [app connections](#app-connections) end for good.
- **People only.** Personal access tokens, sign-in identities, agent management, creating a Team with `POST /api/v1/projects` or `POST /api/v1/teams`, and the admin and webhook routes answer an agent with `403`.

## Ask, report, or stop

| The agent                                                           | Call                                                                                                                                                                       | What happens                                                                                                                                      |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stops, because it has a question, failed, or wants its work checked | `save_task` with a `handoffNote` that starts with the reason and what it needs. Set `delegateId` to `null` when that person is the assignee, and otherwise to that person. | The task [waits for that person](api.md#since-when-and-for-whom-a-task-waits) while its status is `unstarted` or `started` and nothing blocks it. |
| Finishes the task                                                   | `list_task_statuses` with `team`, then `save_task` with a `completed` `statusId`, `delegateId` as above, a `handoffNote`, and `ifMatch`.                                   | The task is completed and back with that person, with the note in their Inbox.                                                                    |
| Keeps working, and has a question                                   | `save_comment` of type `comment` that mentions the person                                                                                                                  | The person gets an Inbox entry. They may read it and never answer.                                                                                |
| Keeps working, and reports progress                                 | `save_comment` of type `agent_progress` without a mention                                                                                                                  | Nobody is alerted. A mention alerts, as in every comment.                                                                                         |

A review status alone names nobody, and the task keeps showing as with the agent.

To finish, take the `id` of the status whose `type` is `completed`, and pass the task's `version` as `ifMatch`. A task can have no assignee. Then set `delegateId` to whoever delegated it to you: the `change.actorId` of the last `relay` entry, from `get_task` with `include` set to `relay`.

### Find an answer without a webhook

A comment changes neither the task's `version` nor its `updatedAt`, and agents have no Inbox. An agent that uses the [MCP tools](mcp.md#tools) and has no webhook looks for answers in these steps:

1. Ask with `save_comment`, and keep the task's identifier and the `id` in the answer. If the answer is lost, send the same call with the same `idempotencyKey`, here and for every other write.

   ```json
   {
     "taskId": "ENG-42",
     "body": "@mia Should the export include archived tasks?",
     "idempotencyKey": "eng-42-question-1"
   }
   ```

2. Poll `list_events` with `{}` on the first run. Without `after`, it covers the last 24 hours and reports that start time in `since`; pass an ISO date-time with offset in `since` to cover from another point (cannot be combined with `after`). It returns compact `items` for comments that mention you, comments by others on tasks you hold, and tasks handed to you, plus `nextAfter` and `hasMore`.
3. Pass `{"after": <nextAfter>}` on each later check, following `hasMore` when true. A pruned `after` returns the API's `410 events-pruned` error with `oldestSeq`.
4. Open a task with `get_task` (which accepts either the identifier or `taskId`) to read its `currentHandoff` note without extra `include` flags, or call `list_comments` when you need the full thread. No reply is not a yes.

## Coordinate work with MCP

Use the Team that shares the work. Call `list_teams` with `{}` and take its `id` and `key`.
Follow `nextCursor` on lists and use [safe writes](mcp.md#safe-task-updates-and-retries).
In the examples, replace IDs, versions and write keys with values for the task at hand.

### Keep a release queue

When merged work still needs release checks, ask a Team manager for a **Ready to release** status of type `started` and an ungrouped Team label such as `site-17`. Where merges are tracked, set **Merged** to **No change** so the check governs closure.

1. Call `list_task_statuses` and `list_task_labels` with `{"team":"ENG"}`. Check the Team, status types and label name. Keep the IDs for **Ready to release**, the build and review statuses, the completed status and the release label.
2. Create one check task for that release in the Team. Call `save_task` with `{"teamId":"<Team ID>","title":"Release site 17","assigneeId":"<checker ID>","description":"Revision abc1234. Verify the export and receipt in staging.","idempotencyKey":"<new key>"}`. Check the returned `task.holderId` and description.
3. When work is ready for the checks, read it with `get_task` and `{"id":"<task>"}`, then call `save_task`.

   ```json
   {"id":"<task>","ifMatch":7,"statusId":"<ready status ID>","labelIds":["<existing label ID>","<release label ID>"],"delegateId":"<checker ID>","handoffNote":"Ready for staging checks.","idempotencyKey":"<new key>"}
   ```

   Keep all existing labels. Use `delegateId: null` to return work to its assignee and send a hand-off note when changing the holder. Check `task.statusId`, `task.holderId` and `task.labelIds`.
4. List the pending checks with `list_tasks` and `{"team":"ENG","status":"<ready status ID>","label":"<release label ID>","open":true}`. Check that the rows match the release. For live work, call `list_tasks` with `{"team":"ENG","status":"<build or review status ID>","open":true}` for each build or review status. Use `{"team":"ENG","label":"<release label ID>"}` for the whole release, including work already closed.
5. After checking what is running, close only the tasks that passed. Read their current versions with `get_task`, then call `update_tasks` in groups of at most 50.

   ```json
   {"idempotencyKey":"<new key>","items":[{"identifier":"<task identifier>","ifMatch":8,"statusId":"<completed status ID>","comment":"Verified in staging for site 17."}]}
   ```

   Check each status and comment result. Keep failed items open. After the checks are settled, read the check task and close it last with `save_task` using `id`, `ifMatch`, the completed `statusId` and a fresh `idempotencyKey`. Check `task.completedAt`.

### Link a pull request by address

When a public pull request must keep the task identifier private, keep the identifier out of its title, body and branch. Call `get_team` with `{"query":"ENG"}` and check `pullRequestStatuses` first, since a manually linked pull request can move the task. See [Pull request status changes](integrations/github.md#status-changes).

1. Read it with `get_task` and `{"id":"<task>"}`. Use its version in `save_task` with `{"id":"<task>","ifMatch":7,"pullRequests":[{"url":"https://github.com/example/service/pull/17"}],"idempotencyKey":"<new key>"}`. Check that the returned task is the one you meant to edit.
2. Call `get_task` with `{"id":"<task>","include":"pullRequests"}` and check the URL in `pullRequests`. To look up the task from the pull request, call `list_tasks` with `{"pullRequest":"https://github.com/example/service/pull/17"}` and check for that task.

### Plan steps and find work that can start

Use child tasks when several steps share a goal. Use a dependency when starting a step before another finishes would waste work or give a wrong result. Use `related` on `save_task` when tasks share context without one waiting on the other.

1. Create the parent with `save_task` and `{"teamId":"<Team ID>","title":"Prepare a rollout","idempotencyKey":"<new key>"}`. Use its `task.identifier` as `parentId` on each child. Take an `unstarted` status ID from `list_task_statuses` with `{"team":"ENG"}`.
2. For a child with a prerequisite, call `save_task` with `{"teamId":"<Team ID>","parentId":"<parent>","title":"Run checks","statusId":"<unstarted status ID>","blockedBy":["<prerequisite>"],"idempotencyKey":"<new key>"}`. Check the returned `task.parentId`. For independent children, leave out `blockedBy` and put the preferred order in the parent's `description` with `save_task`, its `id`, current `ifMatch` and fresh `idempotencyKey`. Read back the description.
3. Run `list_tasks` with `{"ancestor":"<parent>","open":true,"blocked":false,"statusType":"unstarted"}` to find candidates for the next assignment. Before handing out a task with prerequisites, call `get_task` with `{"id":"<task>","include":"graph"}` and check what the prerequisites actually delivered. Cancellation also clears a blocker.

### Look for a duplicate before filing

When a finding may already have a task, call `list_tasks` with `{"team":"ENG","q":"export OR receipt OR sample"}`. Read the titles and descriptions of matching unarchived tasks in `data` and compare the actual request. Follow `duplicateOf` with `get_task` and reuse a match. If both tasks already exist, use [`save_task`](mcp.md) with `duplicateOf` on the copy to cancel it. For a new request, call `save_task` with `{"teamId":"<Team ID>","title":"Add a CSV export","idempotencyKey":"<new key>"}` and keep the returned `task.identifier`.

### Work through small review findings

When a review turns up several small findings, keep them on one review task for the Team and release.

1. Create the task with `save_task` and `{"teamId":"<Team ID>","title":"Site 17 review","assigneeId":"<reviewer ID>","idempotencyKey":"<new key>"}`. Check the holder and keep `task.identifier`.
2. For each finding, call `save_comment` with `{"taskId":"<review task>","type":"comment","body":"Export review: empty names are hard to read.","idempotencyKey":"<new key>"}`. Each answer has its own `id` and a null `parentId`.
3. Call `list_comments` with `{"taskId":"<review task>","type":"comment"}`. Find roots with `parentId` and `resolvedAt` both null. For each, record the decision in a reply with `save_comment`, the same task and type, a `body`, the root ID as `parentId`, and a new `idempotencyKey`. If the finding needs its own task, create it with `save_task` and put its returned identifier in the reply. Check the reply's `parentId`.
4. Call `save_comment` with `{"id":"<root comment ID>","resolved":true}`. Check that the answer names that root and sets `resolvedAt`. Then take the next unresolved root.

## App connections

A workspace owner, or a workspace admin who has joined every private Team of the agent, can connect an MCP client as an agent through the browser, without giving the client the agent's secret:

1. Add `<public url>/mcp` to the client and start its sign-in. See [OAuth sign-in](mcp.md#oauth-sign-in).
2. On the consent page, choose the agent under **Connect as**, choose the access, and press **Approve as @coder**, which names the agent you chose.
3. Call `whoami` from the client and check that it names the agent.

The connection acts as the agent and belongs to the admin who approved it. It ends for good when that admin is deactivated, stops being a workspace admin, or goes from workspace owner to admin, when `resolay-server admin reset-password` resets their password, or when the agent is deactivated. Rotating the agent's client secret does not end it. To stop everything that acts as an agent, deactivate the agent, or rotate its secret and also revoke its connections.

The agent's page under **Settings > Administration > Agents** lists its live connections with the person who approved each one. **Revoke** there ends a connection, whoever approved it.

### Hand connections over to another admin

Do this before you deactivate an admin or take their admin role:

1. On the page of each agent, note the connections that the admin approved.
2. Have the next admin sign in from each of those clients again, choose the same agent, and approve.
3. Call `whoami` from each client, and check that the jobs that use it run.
4. Revoke the earlier connections on the agent's page.
