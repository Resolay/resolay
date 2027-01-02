# API

## Authentication

| Caller  | Credential                                                                                                                                                                                                                                                              |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser | `resolay_session` cookie from `POST /api/v1/auth/login`. The session ends 30 days after the sign-in, and use does not extend it. `GET /api/v1/me` answers the end as `session.endsAt`. State-changing requests must send an `Origin` that matches `RESOLAY_PUBLIC_URL`. |
| Scripts | `Authorization: Bearer rsp_…`, a personal access token. From a signed-in session, create a token with `POST /api/v1/me/tokens` and revoke one with `DELETE /api/v1/me/tokens/{id}`. A token expires after 90 days unless set otherwise.                                 |
| Agents  | `Authorization: Bearer rso_…`, an access token the agent gets from `POST /oauth/token` with its client ID and secret. See [Agents](agents.md). A token from [OAuth sign-in](mcp.md#oauth-sign-in) that acts as an agent works only on its MCP endpoint.                 |

A sign-in can set a second cookie, the [known browser cookie](sign-in/password.md#the-known-browser-cookie) `resolay_browser_<account ID>`. A script that signs in with a password keeps `resolay_session` by its name.

Token scopes are `read`, `tasks:write`, `comments:write`, `webhooks:manage`, and `admin`. A token never holds a scope its user lacks. `GET /api/v1/me` answers the caller, a person or an agent, with the `scopes` of the credentials it sent and the `teams` it has joined. `PATCH /api/v1/me` lets a person change their own `displayName` from a browser session, keeping their handle. Failed sign-ins are limited to 10 for one email within any hour, from all addresses together, and to 100 from one address within any 15 minutes, across all emails. A sign-in that sends the [known browser cookie](sign-in/password.md#the-known-browser-cookie) of its account has a limit of its own instead, 10 failures within any hour for that cookie: failures elsewhere do not refuse it, and its failures count neither for the email nor for the address. For these limits, an IPv6 address stands for its whole /64. Past a limit the server answers `429` with `Retry-After`, at most 3,600 seconds, until the oldest counted failure has left its window, without checking the password, and the `detail` of the problem says how many minutes that is. Client authentications at `/oauth/token` and `/oauth/revoke` are limited within any 15 minutes: 10 for one client ID from one address, 30 for one client ID from any address, and 100 from one address, counted apart from sign-ins. The limits count and refuse failed client authentication. A client that authenticates successfully skips them. A deactivated agent, or an MCP client that uses another method than its registered one, fails even with the right secret.

### The person a page shows

A request with the session cookie can name a person in `Resolay-Expected-User`, by ID. If the header names another person than the session's, the server answers `409 session-user-changed` for any path under `/api/v1/`, without running the route. The header is optional, and it changes nothing for a request with a token or without a live session.

The web app sends the ID of the person its page shows, on every request once `GET /api/v1/me` has named that person. After this refusal it asks `GET /api/v1/me` without the header, and loads the page again if the answer names another person than the page shows. It sends no header with `POST /api/v1/auth/logout`, so signing out ends the session that the browser holds, whoever it belongs to.

No route under `/api/v1/` streams its answer or serves a file to download. These requests carry the session cookie and cannot carry the header, and the server processes them as the person of the session:

- The pages a browser opens by itself: `GET /oauth/authorize`, the single sign-on and SAML routes under `/api/v1/auth/`, and `GET /api/v1/auth/saml/{slug}/link`. A link completes only in the session that started it.
- The form on the OAuth consent page, `POST /oauth/authorize`.
- The service worker's `GET /api/v1/instance` and `POST /api/v1/me/push-subscriptions` after the browser replaced a push subscription.

### Administrative automation

Use the REST API with a personal API key. A key must name at least one scope. Include `admin` for routes that require it and to work in unjoined public Teams, manage joined Teams as a workspace owner or admin, manage workspace-wide labels, or read events outside Teams. Without `admin`, the key acts as an ordinary member. Include `read` and `webhooks:manage` for webhook subscriptions under `/api/v1/webhooks`. These two reach the webhooks of the Teams the person owns, and every other webhook also needs `admin`. Only workspace admins can create personal keys with `admin`, while any person can include `webhooks:manage`. Demotion to member removes `admin` from the key's effective scopes on the next request and keeps `webhooks:manage` for Teams the person owns. Revocation or account deactivation makes the key answer `401 unauthenticated` on the next request.

These administrative actions require a signed-in browser session and answer `403 session-required` to a personal key holding `admin`:

- Reset a person's two-factor authentication with `DELETE /api/v1/users/{id}/totp`.
- Rotate an agent's client secret with `POST /api/v1/agents/{id}/rotate-secret`.
- Revoke an agent's access token with `DELETE /api/v1/agents/{id}/tokens/{tokenId}`.
- List the app connections that act as an agent with `GET /api/v1/agents/{id}/oauth-grants`, which takes `cursor` and `limit`, and revoke one with `DELETE /api/v1/agents/{id}/oauth-grants/{grantId}`.
- Connect the server to a GitHub App with `POST /api/v1/admin/github/manifest` and `POST /api/v1/admin/github/connection`, replace the app's key with `PUT /api/v1/admin/github/connection/private-key` and its webhook secret with `POST /api/v1/admin/github/connection/webhook-secret`, and disconnect with `DELETE /api/v1/admin/github/connection`. `GET /api/v1/admin/github/connection` also answers a workspace owner's key that holds `admin`.

The same session requirement applies to creating or revoking a personal key, opening OAuth consent or listing or revoking authorized applications, starting an identity link or unlinking an identity, changing your own two-factor authentication or regenerating recovery codes, creating or testing a push subscription, and listing the teams you can join or joining one. Every key gets `403 session-required`.

A person is a workspace owner, admin, or member. `workspaceRole` on a user and in `GET /api/v1/me` names the three, and `role` answers `admin` for an owner. `PATCH /api/v1/users/{id}` takes `workspaceRole` or `role`, and both together answer `400`. `role: "admin"` leaves an owner an owner and makes a member an admin who is not an owner. Only an owner sets `workspaceRole: "owner"`. An invite carries `admin` or `member`, so making an invited person an owner takes that second request after they accept. `actor.*` events stored before 0.8.0 have no `workspaceRole`. In `GET /api/v1/teams/{key}/members`, `workspaceRole` is `null` for an agent. A route that needs an owner answers `403 workspace-owner-required` to an admin who is not one: the routes under `/api/v1/admin`, the audit log, a change to the workspace other than its agent guidance, and a change to another owner's account. If an agent belongs to a private Team the caller has not joined, the following operations return `403 forbidden` to a workspace owner and `403 workspace-owner-required` to an admin. This applies to `POST /api/v1/agents/{id}/rotate-secret`, `GET`, `PUT` and `DELETE /api/v1/agents/{id}/webhook`, and a `PATCH /api/v1/agents/{id}` that restores the suspended agent. A role change, a suspension, a restore and a two-factor reset of another person answer `403 forbidden` when the caller stopped being an active workspace admin while the request waited. Of two owners who demote each other at the same time, one change is stored and the other gets `403 forbidden`. Under `/api/v1/webhooks`, a workspace owner or admin manages every workspace webhook, the Team webhooks of the Teams they have joined, the older webhooks they created, and the webhook of each agent whose private Teams they have all joined. A Team owner manages the Team webhooks of their Teams, and a member who owns no Team gets an empty list from `GET /api/v1/webhooks`. Any other webhook answers `404 not-found`. [Kinds](webhooks.md#kinds) describes them.

## Teams

In API version 1, `project` names a Team. A Team owns its task identifiers, statuses, members, and settings.

Every route under `/api/v1/projects` has the same method, access rules, and response under `/api/v1/teams`. This includes paths for a Team's members, statuses, and chat integrations. A key the Team used before still resolves to the Team, and responses carry its current key. A person with `tasks:write` can create a Team with `POST /api/v1/teams`. When the workspace setting `teamCreation` is `admins`, only workspace admins can, a key also needs `admin`, and anyone else gets `403 team-creation-restricted`. The creator becomes a Team owner and the Team starts with its default statuses. The Team role `admin` means Team owner. A private Team returns `404` until you join. Workspace owners and admins can see its name and key in `GET /api/v1/joinable-teams` and join with `POST /api/v1/teams/{key}/join` in a browser session.

`POST /api/v1/teams` and `PATCH /api/v1/teams/{key}` accept an optional `description` of up to 255 characters of plain text in one paragraph. The server trims surrounding whitespace. Blank text or `null` clears it. Team reads, joinable teams, joined teams in `GET /api/v1/me`, and the corresponding MCP tools return the description or `null`. The joinable list returns `null` when you can join a private team but cannot yet open it. New `project.created` and `project.updated` snapshots carry the description. When it changes, `project.updated` includes its previous value. Older events may omit the field.

When an input accepts `projectId`, `project`, or `projectIds` to name a Team, you can use `teamId`, `team`, or `teamIds` respectively. Use one name per pair. Validation errors point to the name you sent. If a request sends both, it gets `400 validation` with a pointer to the second name in request order.

When the Team is required, supply one of the two names. To create a task, use `teamId` or `projectId`. To save an `allTasks`, `activeTasks` or `backlog` view, use `team` or `project`. For compatibility with existing clients, the OpenAPI request schemas for these two operations list only the required legacy name.

Responses include `teamId` alongside `projectId` on task records, statuses, labels, label groups, view preferences, Team chat integration scopes, and event envelopes. `GET /api/v1/me` includes `teams` alongside `projects`. To create a webhook subscription for a Team, send `resource: "team"` with `teamId`. In an update of an older webhook, `filter.teamIds` is an input alias of `filter.projectIds`. Subscription responses return those IDs in `filter.projectIds`. Stored event contexts include the Team aliases when they fit in the context size limit. Task moves use `projectId` in task history. Event types, subject types, problem identifiers, schema names, and `replaceProjectLabels` keep their original spelling.

## Rate limits

Every request to a path under `/api/v1/` or `/oauth/` counts against an hourly limit. A path that differs only by letter case or repeated slashes, such as `/API/v1/me`, `/api/V1/me`, or `/api//v1/me`, is counted once. If it still begins with lowercase `/api/`, the API answers with its `404` problem. If it does not, the web app serves its page for a `GET` or `HEAD` when installed, and the server answers `404` otherwise. A request over the limit gets `429` before any of these. A request refused for its `Origin` counts as well.

| Caller                                                     | Requests per hour | Counted per                                          |
| ---------------------------------------------------------- | ----------------- | ---------------------------------------------------- |
| A person with a personal access token                      | 2,500             | person, across all of the person's tokens            |
| A person with OAuth tokens from MCP clients                | 5,000             | person, across all of the person's MCP clients       |
| An agent with an access token from client credentials      | 5,000             | agent                                                |
| MCP clients connected as an agent with OAuth sign-in       | 5,000             | agent, across all of its connections                 |
| No credentials, or credentials the server does not accept  | 600               | client address, an IPv6 address standing for its /64 |
| A person signed in to the web app, with the session cookie | not limited       |                                                      |

- **Refill.** The allowance refills continuously, not at the top of the hour: one request every 1.44 seconds for a person's personal access tokens, every 0.72 seconds for a person's OAuth tokens, an agent's client credentials, or an agent's connections, and every 6 seconds for an address.
- **Headers.** Each counted answer carries `X-RateLimit-Requests-Limit`, `X-RateLimit-Requests-Remaining`, and `X-RateLimit-Requests-Reset`, the time at which the whole limit is available again, in UTC epoch milliseconds.
- **Over the limit.** The server answers `429` with the problem type `urn:resolay:problem:rate-limited` and `Retry-After`, the seconds until one request fits.
- **Token endpoints.** `/oauth/token` and `/oauth/revoke` count per client address, also when the client ID and secret are right, because the request carries no access token. Over the limit they answer `429` with `{ "error": "invalid_request", "error_description": "Rate limited" }` and `Retry-After`. `/oauth/register` also counts per client address, whatever session cookie or token the request carries, and over the limit answers `429 rate-limited`. Any other path under `/oauth/` counts like a path under `/api/v1/`.
- **Not counted.** Requests with a valid session cookie, except at `/oauth/register`, the web app's pages and static files, `/healthz`, and `/readyz`.
- **Client address.** Behind a reverse proxy, set `RESOLAY_TRUSTED_PROXIES`, as [Put a reverse proxy with TLS in front](install/reverse-proxy.md) describes. Without it, every client shares the proxy's address and its 600 requests an hour.
- **Cleanup.** Every process that serves the API deletes, once a minute, the counters of callers that sent nothing for an hour and five minutes. The five minutes allow for server clocks that differ. Each API process refills buckets by its own clock, so a process whose clock runs ahead refills them early; keep the clocks of several API processes in sync, for example with NTP. It needs no process with the role `worker`.
- **Test push.** `POST /api/v1/me/push-subscriptions/test` allows three requests a minute. Its answers carry `X-RateLimit-Endpoint-Requests-Limit`, `X-RateLimit-Endpoint-Requests-Remaining`, `X-RateLimit-Endpoint-Requests-Reset` in UTC epoch milliseconds, and `X-RateLimit-Endpoint-Name: pushSubscriptionTest`.
- **GitHub webhook.** `POST /integrations/github/webhook` takes the deliveries of the connected GitHub App and does not count against these limits. Each delivery with a wrong signature, and each one that ends with `408`, `413` or a broken connection, counts for its address. After 60 of them the address gets `429 rate-limited`, and one more fits each minute. The server works on four deliveries at once, at most two of them from one address. Eight more of each address, and 32 in all, wait up to five seconds for a place. A delivery that gets none is answered `503`.
- **Chat test messages.** `POST /api/v1/chat-integrations/{id}/ping` allows each person or agent 3 test messages in a row, then one every 20 seconds, across all channels. Over the limit it answers `429 rate-limited` with `Retry-After`. The `X-RateLimit-Requests-*` headers do not describe this limit.

The failed sign-in limits under [Authentication](#authentication) apply as well, and answer `429` with the problem type `urn:resolay:problem:too-many-attempts`.

## OpenAPI document

The server serves its contract as an OpenAPI 3.1 document at `GET /api/v1/openapi.json`. The request needs no credentials. The same document is in the repository at [`packages/schema/openapi.json`](https://github.com/Resolay/resolay/blob/main/packages/schema/openapi.json). It is generated from the route definitions in `packages/schema`, and CI fails when the file differs from the code.

The document describes the routes under `/api/v1`, the routes under `/oauth/`, the MCP endpoints and their OAuth metadata under `/.well-known/`, `GET /healthz`, and `GET /readyz`. The [SDK](sdk.md) is a typed client for the routes under `/api/v1` and the health endpoints.

## Errors

An error answer carries a problem document with the media type `application/problem+json`:

```json
{
  "type": "urn:resolay:problem:not-found",
  "title": "Not found",
  "status": 404
}
```

- `type` is `urn:resolay:problem:` followed by the name of the problem. Branch on `type`, not on `title`.
- `status` repeats the HTTP status.
- `detail` is an optional sentence about this occurrence.
- Some problems add fields. `validation` adds `errors`, a list of objects with `in`, `pointer`, and `detail`. `in` is `body`, `query`, `path`, `header`, or `cookie`, and `pointer` is a JSON Pointer to the refused value. `migrations-pending` adds `pendingMigrations`, `events-pruned` adds `oldestSeq`, `sso-denied` adds `reason`, `scope-exceeds-caller` adds `missing`, `precondition-failed` adds `version`, or `comment` for an edit of a comment, and nothing for an [initiative](#initiatives), and `dependency-cycle` adds `cycle`. The OpenAPI document gives a schema for some of these fields and not for all of them, so read an added field that it does not describe as it comes.

An unknown path under `/api/` answers `404 not-found`. `POST /oauth/token`, `POST /oauth/revoke`, and `POST /oauth/register` answer OAuth 2.0 errors instead, a JSON object with `error`, such as `invalid_client`. `GET /oauth/authorize` and `POST /oauth/authorize` answer a page for the person in the browser, or redirect to the MCP client with `error`.

The server defines these problems in [`packages/schema/src/problem.ts`](https://github.com/Resolay/resolay/blob/main/packages/schema/src/problem.ts):

| Problem                      | Status | Title                                                                        |
| ---------------------------- | ------ | ---------------------------------------------------------------------------- |
| `validation`                 | 400    | Request validation failed                                                    |
| `sso-flow-missing`           | 400    | No single sign-on is in progress in this browser, or it expired              |
| `github-state-invalid`       | 400    | The GitHub setup was started in another session, or it expired               |
| `unauthenticated`            | 401    | Authentication required                                                      |
| `invalid-credentials`        | 401    | Invalid email or password                                                    |
| `sso-failed`                 | 401    | The identity provider's answer was rejected                                  |
| `forbidden`                  | 403    | Not allowed                                                                  |
| `agent-progress-agents-only` | 403    | Only agents post agent_progress comments                                     |
| `origin-mismatch`            | 403    | Origin does not match the public URL                                         |
| `invalid-setup-token`        | 403    | Invalid setup token                                                          |
| `local-login-disabled`       | 403    | Password sign-in is not available for this invite                            |
| `break-glass-protected`      | 403    | The break-glass admin can only be changed from the server CLI                |
| `scope-exceeds-caller`       | 403    | A token cannot have scopes its creator lacks                                 |
| `session-required`           | 403    | This needs a signed-in browser session, not a token                          |
| `humans-only`                | 403    | Only a person can do this                                                    |
| `workspace-owner-required`   | 403    | Only a workspace owner can do this                                           |
| `team-creation-restricted`   | 403    | Only workspace admins can create teams                                       |
| `sso-denied`                 | 403    | Single sign-on refused                                                       |
| `not-found`                  | 404    | Not found                                                                    |
| `handle-taken`               | 409    | Handle already in use                                                        |
| `email-taken`                | 409    | Email already in use                                                         |
| `slug-taken`                 | 409    | Slug already in use                                                          |
| `last-sign-in-method`        | 409    | The account has no other way to sign in                                      |
| `identity-provider-in-use`   | 409    | Linked identities depend on this identity provider                           |
| `sign-in-lockout`            | 409    | Members would have no way to sign in                                         |
| `project-key-taken`          | 409    | Project key already in use                                                   |
| `name-taken`                 | 409    | Name already in use here                                                     |
| `idempotency-key-in-use`     | 409    | A request with this Idempotency-Key is still running                         |
| `task-tree-cycle`            | 409    | A task cannot be its own ancestor                                            |
| `dependency-cycle`           | 409    | The edge would close a cycle of blocks edges                                 |
| `comment-deleted`            | 409    | The comment was deleted                                                      |
| `vapid-key-changed`          | 409    | The push subscription was made with a key that is not current                |
| `session-user-changed`       | 409    | The session belongs to another person than Resolay-Expected-User names       |
| `labels-would-share-group`   | 409    | The label would give a task two labels of one group                          |
| `last-status-of-type`        | 409    | A project keeps at least one status of each type but triage                  |
| `too-many-favorites`         | 409    | A person has at most 50 favorites. Remove one first.                         |
| `outcome-team-has-tasks`     | 409    | The team still has tasks in the project                                      |
| `github-already-connected`   | 409    | GitHub is already connected                                                  |
| `events-pruned`              | 410    | Retention already pruned the requested events                                |
| `precondition-failed`        | 412    | The task changed since the version in If-Match                               |
| `egress-blocked`             | 422    | The URL is not an allowed destination                                        |
| `github-refused`             | 422    | GitHub did not accept the code or the key                                    |
| `actor-not-eligible`         | 422    | The actor does not exist, is deactivated, or cannot take this role           |
| `invalid-move-target`        | 422    | Tasks can only move to another status of the same project                    |
| `label-scope-mismatch`       | 422    | A label belongs to the same project as its group                             |
| `actor-not-member`           | 422    | An assignee, delegate, or subscriber must be active and able to use the team |
| `team-not-in-outcome`        | 422    | The team does not take part in the project                                   |
| `outcome-archived`           | 422    | The project is archived                                                      |
| `task-archived`              | 422    | The task is archived                                                         |
| `task-in-milestone`          | 422    | A task is already in another milestone of the project                        |
| `task-not-in-milestone`      | 422    | The milestone to move the task from does not include it                      |
| `initiative-withdrawn`       | 422    | The initiative is withdrawn                                                  |
| `home-outcome-linked`        | 422    | The home project is always linked                                            |
| `commitment-settled`         | 422    | The commitment is already settled                                            |
| `lead-team-required`         | 422    | The lead team must take part in the project                                  |
| `handoff-without-change`     | 422    | A handoff note needs a write that changes the assignee or delegate           |
| `status-not-in-project`      | 422    | A task's status belongs to the task's project                                |
| `label-not-in-project`       | 422    | A task's labels are workspace-wide or of the task's project                  |
| `labels-share-group`         | 422    | A task carries at most one label from each group                             |
| `dependency-on-itself`       | 422    | A task cannot block itself                                                   |
| `too-many-pull-requests`     | 422    | A task links at most 20 pull requests                                        |
| `handoff-needs-change`       | 422    | A handoff note is written with its hand-off, as handoffNote                  |
| `comment-parent-not-on-task` | 422    | A reply answers a comment of the same task                                   |
| `comment-not-thread`         | 422    | Only a comment that starts a thread can be resolved                          |
| `idempotency-key-reused`     | 422    | This Idempotency-Key came with a different request                           |
| `view-filter-unsupported`    | 422    | This server does not know a condition of the view's filter                   |
| `too-many-attempts`          | 429    | Too many attempts in a short time                                            |
| `rate-limited`               | 429    | Too many requests                                                            |
| `internal`                   | 500    | Internal server error                                                        |
| `sso-provider-unavailable`   | 502    | The identity provider could not be reached                                   |
| `github-unavailable`         | 502    | GitHub could not be reached                                                  |
| `database-unavailable`       | 503    | Database unavailable                                                         |
| `migrations-pending`         | 503    | Database migrations pending                                                  |
| `planning-suspended`         | 503    | Planning is not available                                                    |

## Pagination

A list that pages takes `limit`, from 1 to 200 and 50 by default, and `cursor`. It answers `{ "data": […], "nextCursor": "…" }`. Pass `nextCursor` as the next `cursor`. A `nextCursor` of `null` marks the last page. A cursor is opaque, and a malformed one answers `400 validation` with the pointer `/cursor`. Pages are no snapshot: in a list sorted by `updatedAt`, `statusSince`, `holderSince`, `statusHolderSince`, or `finishedAt`, a task whose sort key changes between two pages can be missing or come twice.

Two lists page by sequence number instead:

- `GET /api/v1/events` takes `after` and `limit`, from 1 to 500 and 100 by default, and answers `{ "data": […], "lastSeq": … }`. With `changesOnly=true` it answers whether anything changed, without the events. See [Events and webhooks](webhooks.md).
- `GET /api/v1/webhooks/{id}/deliveries` takes `beforeSeq` and `limit`, from 1 to 200 and 50 by default, and answers `{ "data": […] }`, newest first.

Workspace admins can list the events written through an app connection at `GET /api/v1/connection-events`, which takes `cursor`, `limit`, and an optional `taskId`. Workspace owners and admins see only events about tasks they can read. See [Changes made through an app connection](operating/audit-log.md#changes-made-through-an-app-connection).

The SDK's `requestAll` follows `nextCursor` and returns the items of every page.

## Manual task order

`GET /tasks?team=ENG&sort=manual` returns the team's shared order. Specify one team with `team`, `project` or a saved `view`. Tasks start in number order. New tasks and tasks transferred in go last. Filters and saved views show the matching tasks in that order.

Send `PATCH /teams/ENG/task-order` with the UUIDs from the task list. Use `{"taskId":"…","before":"…"}` or `{"taskId":"…","after":"…"}` to place one task immediately beside another, or `{"taskId":"…","before":null}` to put it last. The SDK takes the same body with `client.request(reorderTaskRoute, { params: { key: "ENG" }, body })`.

If a filter hides B in A, B, C, moving D before C gives A, B, D, C. Moving D after A gives A, D, B, C. Archived tasks keep their places too. A move leaves task versions, update times and history alone and sends no event, webhook or notification.

You need `tasks:write` and permission to change shared views. Only team members can move tasks. Agents, ordinary keys and MCP callers need membership. An unavailable team or a missing, unreadable, archived or out-of-team task returns 404. Visitors get 403 for an otherwise valid move.

The response is `{"changed":true}` or `{"changed":false}` if the task was already there. The last move wins. Omit preconditions and idempotency keys. If you lose the response, read the order again before deciding whether to retry. A move across a page cursor can skip or repeat a task.

## Task list relationships

To cancel a copy, send `{"duplicateOf":"ENG-41"}` alone to `PATCH /tasks/ENG-52` with the copy's `If-Match`. Choose an unarchived original that isn't canceled. Send `{"duplicateOf":null}` to restore the prior status, or the team's first unstarted status if the old one is gone. Changing only the link on an already canceled copy leaves its status, version and timestamps unchanged. Reopening the copy removes the link.

Read `GET /tasks/{ref}` for the original (`duplicateOf`) and direct copies (`duplicates`) you can see. List rows include only `duplicateOf`. Both use current identifiers.

Send `related` or `removeRelated` (up to 100 task references each) to `PATCH /tasks/{ref}` to link or unlink symmetric related tasks. Adding to or from an archived task returns `422 task-archived`, and relating a task to itself returns `400`. `GET /tasks/{ref}` returns readable related tasks in `related`; links write no history, event, or notification and do not block either task.

`GET /agent-tasks` returns the first 50 visible, open, unarchived tasks per agent in `statusHolderSince` order. Started tasks come first, then unstarted tasks, then other open statuses. Within each group, the longest held tasks come first. Each `data` entry has `agentId`, `data` and `nextCursor`. Each response contains up to 2,000 tasks in complete entries ordered by agent ID. Pass `nextAgent` as `after` until it is null. An agent missing from all pages has no matching tasks visible to the caller. To continue one agent's list, pass its `nextCursor` as `cursor` to `GET /tasks?holder={agentId}&open=true&sort=statusHolderSince&limit=50&rowContext=true&holderActivity=true`. Keep the original `blocked` and `view` filters on both kinds of continuation. A saved view uses the same filters and errors as `GET /tasks`, and the response includes its ID and version.

`GET /agent-task-counts` requires `read` and returns `{ open, blocked }` for the caller's visible, unarchived tasks held by agents, including deactivated agents. `blocked` counts open tasks that are waiting on a dependency, even when the caller cannot read the blocker.

`GET /tasks?rowContext=true` adds `parentIdentifier` with the readable parent's current identifier, including when the parent is archived. A null identifier with a non-null `parentId` means the parent is unavailable. List filters apply to the returned rows only.

`GET /tasks?handoffLine=true` includes the current `statusName` and `statusType` and the latest assignment or delegation change as `lastHandoff`. Its `at` and `actorId` identify the change and its writer. Its `text` shows up to 120 plain characters from the first nonblank line of the current note, or is `null` when there is no readable note. A null `lastHandoff` means there has been no such change. An omitted field means the server did not supply it.

`GET /tasks?holderActivity=true` adds `holderActedAt` to the open tasks that an agent holds: when that agent last changed the task, or wrote or edited a comment on it, since `holderSince`. It is `null` when the agent has done none of these. Deleting a comment does not change the time. What others or the server write does not count, and tasks that a person holds do not have the field. The parameter needs a `limit` of at most 50, and a larger one answers `400 validation` with the pointer `/limit`. An older server ignores the parameter.

To find a decision in a discussion or hand-off note, pass `q` with `comments=true` to `GET /tasks`. Comment search starts at two characters (or one Han character) and skips deleted comments, agent progress updates and queries that only exclude words. All required terms must match in one comment or across the title and description. Title matches come first, then description matches, then comment matches. The requested `sort` applies within each group. For a comment-only match, `matchedComment` gives the comment ID and an excerpt. Older servers ignore `comments`.

In the answers of the task routes, such as `GET /tasks/{ref}`, `childCounts` counts by status type all direct sub-tasks that the caller can read, including archived ones, and in an [event](webhooks.md) those in the Team of the event.

## Activity

`GET /api/v1/activity` requires `read` and returns activity on tasks you can read now, using the same visibility as the task list. Results are ordered by `at` descending, then `id` descending, and use the standard `cursor` and `limit` parameters. The UTC `at` value ends in `Z` and may carry microseconds, with up to six fractional digits. The default limit is 50 and the maximum is 200.

Entries have kind `created`, `change`, or `comment`. Each entry gives the actor and the task's current identifier and title. Changes include the changed fields, with status names resolved only from teams you can read. Changes to `outcomeId` also include `outcome: { from, to }`. Each side contains `{ id, name }` for a shared project you can read, or `null` if the side is absent or unreadable. Creation and change entries include `handoff: { id, excerpt }` for a live hand-off note, or `handoff: null` if the note is absent or deleted. Discussion comments and hand-off notes give a plain-text excerpt of at most 200 characters. Deleted discussion comments are left out.

Use `actorId` for one actor and `kind` for `created`, `status`, `assignment`, `comment`, or `other`. Repeat `kind` or separate values with commas to match any selected kind. A change touching both status and assignment appears once. Use `joined=true` to keep only tasks of teams you have joined. Continue an activity cursor with the same signed-in actor and filters. A cursor issued to another actor or for different filters answers `400 validation` with the pointer `/cursor`.

### Changes by task

Use `GET /api/v1/activity/tasks?mode=changes&since={instant}` with `read` to see each changed task once, including archived tasks. The default covers teams you joined. Set `joined=false` for all readable teams. Above 5,000 tasks, choose a later start.

Tasks waiting for you include the same `waitingSince` as the task list. Unsnoozed tasks waiting for you come first, ordered by `waitingSince` and then task ID, both ascending. Other rows sort by change time (`at`) and then task ID, both descending.

After reviewing every row, send the previous `asOf` as `since` and `lastSeq` as `after`. Keep a separate pair per account and team selection. This includes writes that committed later with an earlier timestamp. If `pruned` is true, the server used dated records from `since`. The unread count covers your awake, unarchived notifications for distinct live comments. Reading changes leaves your Inbox untouched.

### Task report

Use `GET /api/v1/activity/tasks?mode=report&since={instant}` with `read` for a snapshot of unarchived tasks. Supply a start within 90 days, with `Z` or an offset. The default covers teams you joined. Use `joined=false` for all teams you can read or to apply a saved `view` by ID. Check its name and version in the response. An unavailable view returns `404`.

An open task gets a row if its `updatedAt` is at or after `since`, its status type is `started`, it has a delegate, or it waits for a person. Add `quietOpen` to the number of open rows to count all open tasks. In report mode, set `includeQuiet=true` to get those tasks as open rows with `quietOpen` set to zero. The option defaults to false.

Above 5,000 rows the request returns `400`. Use a narrower saved view, or omit `includeQuiet` to get a count of quiet tasks. For the default report, you can also choose a later start.

A closed task appears once if its current completion or cancellation falls in `[since, asOf)`. Reopening removes a finish. A second finish replaces it. The `closer` is null if the history cannot identify one writer. Approximate milliseconds cover time open in the period (`openMs`), total time open (`totalOpenMs`), held by agents while open (`agentMs`), and waiting for a person (`waitMs`). Earlier spans ignore blockers and treat automatic status changes during team moves as manual choices. The final span uses the current waiting state. Unknown times are null.

## Since when, and for whom a task waits

Every task answer carries these fields:

| Field         | Value                                                                                                                                                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `statusSince` | Since when the task has its status. A move to another team starts it again.                                                                                                                                                                                                                                                                                  |
| `holderSince` | Since when the task is with `holderId`, or since it was reopened when that was later. `null` without a holder.                                                                                                                                                                                                                                               |
| `isWaiting`   | `true` while the task waits for its holder: its status is `unstarted` or `started`, it is neither blocked nor archived, and somebody else or the server gave it to the holder or reopened it. A task that an agent held and gave to the holder waits in every open status. It ends when the holder changes the status. A comment or an edit does not end it. |

`GET /tasks?waiting=true` keeps the tasks that wait. `sort=statusSince` and `sort=holderSince` put the longest first, and `holderSince` needs `waiting=true` or `holder`. `GET /tasks?holder={id}&waiting=true&sort=holderSince` lists what waits for one person or agent. An older server ignores `waiting` but answers `400` to the new sorts, so send both. Everybody who can read a task gets these fields. Events leave them out.

`GET /tasks/{ref}?include=comments` adds `currentHandoff: { actorId, at, body }` while the task waits for you as its holder: who handed it to you, when, and the whole note. The field is absent when that hand-off has no note or the note was deleted, when the task came back by reopening alone, when more than one change could be the hand-off, and on an older server.

For a task from before the upgrade that added these fields, the server takes them from its history. Where a status that was deleted since, or a move by the holder, leaves open what happened, it takes the later time and counts the task as not waiting.

### Where a task stood

`GET /tasks` says how a task stands now, and `GET /task-spans?since={time}` how it stood since that time. It answers `{ taskId, spans }` for each task, with each span as `{ from, to, statusId, statusType, holderId, waiting }`. A new span starts when the status or the holder changes, and when archiving or restoring the task ends or resumes the waiting. The spans follow each other without a gap, from `since`, or from the creation of a younger task, until now. The last one still runs, so its `to` is `null`, and its `waiting` is the task's `isWaiting`.

The filters, `sort`, `cursor`, access and errors are those of `GET /tasks`, with 50 tasks at most on a page. `GET /task-spans?since={time}&ids={id},{id}` answers up to 50 tasks that you name, archived ones too, on one page and in no fixed order. It takes no other filter, `sort`, `limit` or `cursor`, and leaves out every ID that is not a task you can read. `since` is required and at most 90 days ago. The answer does not say when a task was blocked in the past, so an earlier span can have `waiting: true` while a blocker was open. A status that was deleted since, or that belongs to a team you cannot read, keeps its ID in `statusId`, and its spans have `statusType: null` and `waiting: false`. When the holder moved the task to another team, the waiting ends there in the earlier spans, because the history does not say whether the holder picked the status.

## Projects (outcomes)

In API version 1, a Project is an `outcome`, because `project` names a Team. A Project has one lead team and can include other teams. People and agents use the same routes. Reads require `read` and writes require `tasks:write`.

| Request under `/api/v1`       | Result                                                                                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /outcomes`               | A page of visible projects, newest first. Filter by `team` using a current or earlier key, repeat `state` to include several states, or set `archived=true` for archived projects only.                                        |
| `POST /outcomes`              | Creates a project and returns it with status `201`. Send `name` and `leadTeamId`. You can also send `teamIds`, `description` (Markdown), `state`, `leadId`, `startOn` and `targetOn`. The lead team is included automatically. |
| `GET /outcomes/{id}`          | The project and its `ETag`, including when archived.                                                                                                                                                                           |
| `PATCH /outcomes/{id}`        | Updates only the fields you send. A supplied `teamIds` replaces the teams you can see and preserves every hidden team.                                                                                                         |
| `POST /outcomes/{id}/archive` | Hides the project from the default list and prevents edits. Existing task links stay in place.                                                                                                                                 |
| `POST /outcomes/{id}/restore` | Returns the project to the default list and allows edits again.                                                                                                                                                                |

You can see and edit a project when you belong to at least one participating team. You must belong to every team you name on creation or add later. Changing the lead team requires membership in both the current and new lead teams. Only members of the lead team can archive or restore a project. Through a session or a personal token with the `admin` scope, a public team counts as one you belong to in all of these. With any other token or over MCP, workspace owners and admins act through their team memberships.

The `teams` array includes only teams you can see. If the lead team is hidden, `leadTeamId` is `null`. If your `PATCH` removes the last team you can see, the server saves your changes and returns `204` with no body. Subsequent requests for a project with no visible teams return `404`.

To remove the lead team, choose another participating team as lead first. A team with linked tasks, even closed or archived ones, cannot leave. The `409 outcome-team-has-tasks` response includes `teamId` and `count`.

Set `leadId` to an active person or agent in a participating team you can see, to any active person when such a team is public, or to `null` to clear it. Leaving a team later does not clear the lead. Projects start in `backlog` by default and can move freely between `backlog`, `planned`, `started`, `paused`, `completed` and `canceled`. Entering `started` without a start date sets it to today in UTC. Dates use `YYYY-MM-DD`. The target date must be on or after the start date when both are set.

Each project and each team reports `taskCounts` by status type for linked tasks that are visible to you and not archived. Progress is `(completed + 0.25 × started) / (backlog + unstarted + started + completed)`. Triage and canceled tasks appear in the counts and contribute nothing to the formula. When the denominator is zero, `progress` is `null`.

Send an `Idempotency-Key` on creation to retry the same request safely for 24 hours. The server replays the saved response only if you can still see the project and every team in that response. Otherwise, it returns `404 not-found`, just as for an unknown project. A fresh `GET /outcomes/{id}` can still succeed through a remaining team.

To guard an edit, send the last `ETag` as `If-Match`. A stale version returns `412 precondition-failed` with the current `version`. Changes to the project's own fields and to its teams, including teams you cannot see, advance its `version`, `updatedAt` and `ETag`. Changes to task counts leave all three unchanged.

### Project updates

Post an update to share a project's health without changing its description. Everyone who can read the project can read its updates, including after you archive it. Updates write no workspace events; notices go to `/api/v1/outcome-notices`.

| Request under `/api/v1`                           | Result                                                                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /outcomes/{id}/updates`                      | A page of updates, newest first.                                                                                                       |
| `POST /outcomes/{id}/updates`                     | Creates an update and returns it with status `201`. Send `health` (`onTrack`, `atRisk`, or `offTrack`) and a nonblank Markdown `body`. |
| `PATCH /outcomes/{id}/updates/{updateId}`         | Changes the health, body, or both. Only the author can edit an update.                                                                 |
| `DELETE /outcomes/{id}/updates/{updateId}`        | Removes the update and returns `204`. The author or a person who manages the lead team can delete it.                                  |
| `PUT /outcomes/{id}/updates/{updateId}/reactions` | Sets or removes the caller's reaction (`👍`, `👀`, `✅`, `❤️`, `🎉`, `🚀`) with `{ emoji, active }`.                                   |

All writes require permission to edit the project. Archived projects return `422 outcome-archived`. Retry the same post with its `Idempotency-Key` within 24 hours to get the current update and its `ETag`. If you lose access or someone deletes the update, the retry returns `404`.

For edits and deletions, send the update's `ETag` as `If-Match`, or quote its `version` from the list, for example `"2"`. A stale version returns `412 precondition-failed` with the current version.

The project list and detail include `latestUpdate` with the newest update's `id`, `health`, and `createdAt`, or `null` if none remain. Editing an update keeps its place in the list. Updates leave the project's version unchanged.

### Initiatives

An initiative is a goal with an owner, a target date and the tasks it requires. Everyone who can open its home project, now or later, sees its name, goal, owner and target date.

| Request under `/api/v1`                      | Result                                                                                                                                                                                                                                                    |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /outcomes/{id}/initiatives`             | A page of the project's initiatives, newest first, and an `etag` that covers those that start in the project. `withdrawn=true` lists only the withdrawn ones, which are left out otherwise, and `linked=true` [those of other projects](#link-projects).  |
| `POST /outcomes/{id}/initiatives`            | Creates an initiative from `name`, `goal` (Markdown), `ownerId`, `targetOn` and `taskIds`, with status `201`. Name 1 to 1,000 unarchived tasks by their UUIDs. `linkedOutcomeIds` links up to 100 more projects, and the tasks can come from any of them. |
| `GET /initiatives/{id}`                      | One initiative.                                                                                                                                                                                                                                           |
| `PATCH /initiatives/{id}`                    | Changes any of `name`, `goal`, `ownerId` and `targetOn`, or only `withdrawn`. An edit equal to the stored values changes nothing and keeps the `etag`.                                                                                                    |
| `GET /initiatives/{id}/tasks`                | The counts of the tasks that the initiative requires, and a page of these tasks. See [Remaining work](#remaining-work).                                                                                                                                   |
| `GET /initiatives/{id}/tasks/{taskId}`       | One task and its place in the initiative, also before the initiative requires it.                                                                                                                                                                         |
| `PUT /initiatives/{id}/tasks/{taskId}`       | Adds, restores or excludes one task. See [Change what an initiative requires](#change-what-an-initiative-requires).                                                                                                                                       |
| `GET /initiatives/{id}/outcomes`             | A page of the linked projects that you can open, the home project included, newest first. See [Link projects](#link-projects).                                                                                                                            |
| `GET /initiatives/{id}/outcomes/{outcomeId}` | One project and whether it is linked, also before it is.                                                                                                                                                                                                  |
| `PUT /initiatives/{id}/outcomes/{outcomeId}` | Links or unlinks one project.                                                                                                                                                                                                                             |

Reads need `read`. Creation and edits need `read` and `tasks:write`, and these two headers:

- `If-Match` is the `etag` of the list for a creation and of the initiative for an edit, unchanged, with its quotes. When another initiative was added, withdrawn or reinstated since, or the initiative changed, the answer is `412 precondition-failed`. Read again before you decide, for a creation also with `withdrawn=true`. Running `admin mark-restored` after a [database restore](operating/backup-and-restore.md#restore) also makes every earlier `etag` stale.
- `Idempotency-Key` is a new key for each decision. Within 24 hours, the same request with the same key answers the initiative as it is now, with `Idempotency-Replayed: true`, or `404 not-found` when you can no longer open it.

The owner must be an active member of a participating team you can see, or an active person when such a team is public. `ownerNeedsReassignment` is `true` when that no longer holds. An edit that keeps the owner is still accepted then.

Send `withdrawn: true` on its own to withdraw an initiative that is not wanted, and `withdrawn: false` to reinstate it. Until then, any other change to it, a second withdrawal included, or to what it requires returns `422 initiative-withdrawn`. You can still read it, its counts stay current, and its tasks do not change. A creation or edit in an archived project returns `422 outcome-archived`, as does a creation that links one.

#### Link projects

Link another project to add its tasks to an initiative. Linking gives nobody access to anything. Everyone sees only the linked projects, tasks and counts that they can open themselves.

`GET /outcomes/{id}/initiatives?linked=true` lists the initiatives that start in another project and link this one, newest first. `homeOutcomeId` tells where each starts. Only those whose home project you can open are listed. The `etag` of this answer is still that of the initiatives that start in this project, for a creation here, and does not cover the linked ones.

Get the project with `GET /initiatives/{id}/outcomes/{outcomeId}`. Then send `{ "linked": true }` or `{ "linked": false }` to the same path with `PUT`, with a new `Idempotency-Key` and the `etag` of that answer as `If-Match`. You must be able to edit both the home project and the other one. A request that changes nothing keeps the `etag`.

Unlinking removes no task. Required tasks of the project count as `needsReview` until you link it again, move them to a linked project or exclude them, but one that moves anywhere else is counted only while the team it left still exists.

- `412 precondition-failed` means that the link changed since. Changes of other links do not matter.
- `404 not-found` means that the initiative or project is unknown or hidden. A repeat also answers it when you can no longer open one of them.
- `422` means that one of the two projects is archived, that the initiative is withdrawn, or that you unlink the home project, which is always linked.

#### Remaining work

`GET /initiatives/{id}/tasks` answers the nine `counts` of the whole initiative, `completion`, and a page of tasks, newest first. Only work visible to you is counted, as the `notice` in each answer says.

| Count         | Tasks                                                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initial`     | Named when the initiative was created, excluded ones included.                                                                                                    |
| `added`       | Added later, excluded ones included.                                                                                                                              |
| `excluded`    | Taken out of the initiative.                                                                                                                                      |
| `required`    | `initial` + `added` - `excluded`, which is also `eligible` + `needsReview`.                                                                                       |
| `eligible`    | `completed` + `remaining` + `canceled`.                                                                                                                           |
| `needsReview` | Required tasks outside the initiative's linked projects, and archived ones that are neither completed nor canceled. `reviewReasons` of the task says which it is. |
| `completed`   | Eligible and completed.                                                                                                                                           |
| `remaining`   | Eligible and neither completed nor canceled.                                                                                                                      |
| `canceled`    | Eligible and canceled.                                                                                                                                            |

`completion` is `completed` / (`completed` + `remaining`), or `null` when both are zero.

`bucket` names the count whose tasks are listed and is `required` by default. `teamId` and `outcomeId` list only tasks that are now in that team or that linked project. These filters never change the counts. An initiative, team or project that is unknown or hidden answers `404 not-found`, and so does a project that is not linked to the initiative.

What is left is `remaining` together with `needsReview`, which can also hold unfinished tasks. A list is complete for its moment only when the first answer has `nextCursor: null`. Over several pages a task can be missed even when no count changes, so never report such a list as all the remaining work.

#### Change what an initiative requires

Get the task with `GET /initiatives/{id}/tasks/{taskId}`, using UUIDs. `inScope` says whether it is in a project linked to the initiative, `origin` is `initial`, `added` or `null` when the initiative never required it, and `included` says whether it is required now.

Then send `{ "included": true }` to the same path with `PUT` to add the task or restore an excluded one, or `{ "included": false }` to exclude it. This needs `read` and `tasks:write`, a new `Idempotency-Key`, and the task's `etag` as `If-Match`. The counts follow at once, and the origin stays. Resolay keeps who made each change and when. A request that changes nothing is not recorded.

- `412 precondition-failed` means that the task's team, project, status, archive state or place in the initiative changed, or that you changed it yourself since. Get the task again before you decide. A new title does not matter.
- `404 not-found` means that the initiative or task is unknown or hidden, or that you add or restore a task outside the linked projects. You can still exclude a required task outside them when you can also open the team and project where it last was in one.
- `422` means that the initiative is withdrawn, that its home project or the task's project is archived (for a task outside the linked projects, the linked project it was last in), or that you add or restore an archived task. An archived task can still be excluded.

A repeat with the same key within 24 hours answers the task as it is now, with `Idempotency-Replayed: true`, and changes nothing.

### Milestones

A milestone is a name, a target date and the tasks it requires, in one project for good. Everyone who can open the project, now or later, sees the name and target date. The due dates of the tasks and the progress and health of the project stay as they are.

| Request under `/api/v1`               | Result                                                                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /outcomes/{id}/milestones`       | A page of the project's milestones, newest first, and an `etag` that covers all of them.                                                      |
| `POST /outcomes/{id}/milestones`      | Creates a milestone from `name`, `targetOn` and `taskIds`, with status `201`. Name 1 to 1,000 unarchived tasks of the project by their UUIDs. |
| `GET /milestones/{id}`                | One milestone.                                                                                                                                |
| `PATCH /milestones/{id}`              | Changes `name`, `targetOn` or both. An edit equal to the stored values changes nothing and keeps the `etag`.                                  |
| `GET /milestones/{id}/tasks`          | The counts of the tasks that the milestone requires, and a page of these tasks.                                                               |
| `GET /milestones/{id}/tasks/{taskId}` | One task and its place in the milestone, also before the milestone requires it.                                                               |
| `PUT /milestones/{id}/tasks/{taskId}` | Adds a task of the project, excludes it, restores it or moves it here.                                                                        |

The scopes, `If-Match`, `Idempotency-Key` and the `412` and `404` answers work as for [initiatives](#initiatives), with the `etag` of the project's list of milestones for a creation and of the milestone for an edit. A milestone cannot be withdrawn. A creation or edit in an archived project returns `422 outcome-archived`.

One milestone of a project at a time can include a task. Creating a milestone with a task that another one includes returns `422 task-in-milestone`.

The counts, `bucket`, `teamId` and the rules for a complete list are those of [remaining work](#remaining-work). `needsReview` holds required tasks that left the project, and archived ones that are neither completed nor canceled. A task that left the project is counted only while the team it left still exists. There is no `outcomeId` filter.

#### Change what a milestone requires

Add, exclude or restore one task as for [an initiative](#change-what-an-initiative-requires), with the task's `etag` in this milestone as `If-Match`. Only unarchived tasks of the milestone's project can be added, restored or moved. To add or restore a task that another milestone of the project includes returns `422 task-in-milestone`, which does not name that milestone. To find it, list the project's milestones and get the task in each until `included` is `true`.

To move a task, get it in both milestones. Then send the `PUT` to the new milestone, with the task's `etag` there as `If-Match` and the old milestone in `from`:

```json
{
  "included": true,
  "from": {
    "milestoneId": "<old milestone ID>",
    "etag": "<the task's etag there>"
  }
}
```

The old milestone excludes the task and the new one requires it, or nothing changes. Resolay records one change in each. A `412` means that the task or its place in one of the two changed, so get both again. `422 task-not-in-milestone` means that the old milestone does not include the task. An old milestone of another project answers `404`.

### Commitments

A commitment is what one project itself promises, in its own words. Write one down when the project relies on a promise that must outlast the other team. It stays when every other team, project, initiative and task is deleted. Everyone who can open the project, now or later, reads it. It enters no count and changes no task.

| Request under `/api/v1`                                 | Result                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /outcomes/{id}/commitments`                        | A page of the project's commitments, newest first, and an `etag` that covers all of them. `state=open` or `state=settled` lists only those. |
| `POST /outcomes/{id}/commitments`                       | Creates a commitment from `text` (Markdown), with status `201`.                                                                             |
| `GET /outcomes/{id}/commitments/{commitmentId}`         | One commitment. `settlement` is `null` while it is open.                                                                                    |
| `POST /outcomes/{id}/commitments/{commitmentId}/settle` | Settles an open commitment with a `settlement` (Markdown) that says how it ended and why.                                                   |

The scopes, `If-Match`, `Idempotency-Key` and the `404` answers work as for [initiatives](#initiatives), with the `etag` of the project's list of commitments for a creation and of the commitment for its settlement.

After a `412` to a creation, list the commitments without `state`, and create again only if yours is not there. After a `412` to a settlement, get the commitment and settle it only if it is still open. When two people settle at the same time, one settlement is saved and the other request gets `412`.

Nobody can edit or delete a commitment or its settlement, and a settled one returns `422 commitment-settled`. The commitments of an archived project can be read. A creation or settlement there returns `422 outcome-archived`.

### Tasks in a project

Send `outcomeId` to `POST /tasks` or `PATCH /tasks/{ref}` to link a task to a project. Each task has at most one project. Linking leaves the task's team, number, identifier and readers unchanged. Send `outcomeId: null` to unlink, including from an archived project. An unknown or hidden project ID returns `422 team-not-in-outcome`, as does a project that does not include the task's team. A new link to an archived project returns `422 outcome-archived` once the team check passes.

Over MCP, linking to a project requires membership in the task's team. If that team is hidden, the link returns `422 team-not-in-outcome`. A task write retried with the same idempotency key checks current access to the saved task and hides project IDs the caller can no longer see.

When a task moves to another team, it keeps its project only if the destination team takes part and the caller has access through that team. The same rule applies to each sub-task that moves along. If the move specifies `outcomeId`, Resolay checks it against the destination team. A change of project appears as `outcomeId: { from, to }` in the same history entry as the rest of the write. For a hidden project, `from` or `to` is `null` and the corresponding `fromHidden` or `toHidden` is `{ "hidden": true }`.

Use `GET /tasks?outcome=<id>` to list the linked tasks you can see, or `GET /tasks?outcome=none` for tasks with no visible project link. Over MCP, a project ID filter lists tasks in participating teams you belong to. A hidden project and an unknown project both return `404 not-found`. The default list and the project totals exclude archived tasks. Use `archived=true` to list archived tasks instead.

## Task templates

For a new task, choose a template from `GET /api/v1/templates?team=ENG`. Copy its `title` and `description`, fill in the title if needed, then [create the task](guide/tasks.md). Later edits to a template leave the task alone.

In team settings, managers can keep up to 50 templates. To add one, send `teamId`, a unique `name` and any default text to `POST /api/v1/templates`. To change or remove one, use `PATCH` or `DELETE` on `/api/v1/templates/{id}`. Send the quoted `version` in `If-Match`. If the server answers `412`, read the list again before retrying.

## Saved views

A saved view keeps a filter and display options of one team's task list under a name. A view is personal, for its owner only, or shared, for everyone who can read the team. It never gives access to a task. Reads require `read` and writes require `tasks:write`.

| Request under `/api/v1` | Result                                                                                                                                                                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /views`            | A page of the shared views and your own, newest first. Filter by `team` using a current or earlier key.                                                                                                                                                  |
| `POST /views`           | Creates a view and returns it with status `201`. Send `teamId` and `name`. You can also send `shared`, `viewType`, `filter`, `display` and `timeZone`. The defaults are a personal view of `allTasks` with no condition, the standard display and `UTC`. |
| `GET /views/{id}`       | The view and its `ETag`.                                                                                                                                                                                                                                 |
| `PATCH /views/{id}`     | Replaces any supplied `name`, `shared`, `filter` or `display` in full. Omitted display options take their defaults.                                                                                                                                      |
| `DELETE /views/{id}`    | Deletes the view and returns `204`. Tasks stay as they are.                                                                                                                                                                                              |

For a person, `GET` and `PATCH /views/{id}` also return `personalDisplay`. Apply these options over `display`. Send `{"personalDisplay":{"layout":"board","showTimeline":false}}` to change only your layout or `{"personalDisplay":{}}` to reset all your choices. Send `viewOrdering`, `orderByTimeInStatus` and `orderByRecentlyFinished` together to change the order. Set `orderReversed` on its own to reverse a non-manual ordering or restore its usual direction. Each PATCH applies again on retry. Personal choices leave the view's version and edit time alone. A display change clears only the writer's personal choices. To keep them, send `personalDisplay` and `"saveTogether": true` in the same PATCH: it changes only the choices you name, and drops those that match the new `display`. Such a PATCH saves everything or nothing. It returns `403` without `saveTogether`, or unless you may change both the view and your own choices. Sending the same effective display alone keeps those choices and the view's version.

| Action                                                    | Who                                                        |
| --------------------------------------------------------- | ---------------------------------------------------------- |
| Read a shared view, create a personal one                 | Everyone who can read the team                             |
| Change or delete a personal view                          | Its owner                                                  |
| Create a shared view, or change its name, filter, display | Members and Managers of the team                           |
| Switch a view between shared and personal                 | Its owner, as a Member or Manager                          |
| Delete a shared view                                      | Its owner, as a Member or Manager, and the team's Managers |

Through a session or a personal token with the `admin` scope, you can also read the shared views of public teams that you have not joined, and keep personal views there. Workspace owners and admins act as Managers of teams they have joined. With any other token, and as an agent, only teams that the account has joined count. A view that you cannot read, a deleted view and an unknown one all return the same `404 not-found`. If you can read a view and may not make the change, the answer is `403 forbidden`.

`filter` is a list of conditions that must all hold. Each has a `field`, an `operator` and 1 to 100 `values`, and each field appears at most once. With `is` a task matches any of the values, and with `isNot` none of them.

| `field`       | `values`                                                                             |
| ------------- | ------------------------------------------------------------------------------------ |
| `status`      | IDs of the team's statuses                                                           |
| `assignee`    | IDs of people and agents, `me` for whoever reads the view, `none`                    |
| `holder`      | Delegate ID if present, otherwise assignee ID, `me` for the reader, `none`           |
| `priority`    | `"0"` to `"4"`                                                                       |
| `label`       | IDs of labels of the team or the workspace, `none`                                   |
| `project`     | IDs of projects the team participates in, or `none` for tasks with no project        |
| `due`         | `overdue`, `soon` for today to 7 days ahead, both without finished tasks, and `none` |
| `updated`     | One of `last7`, `older30`, `older60`, or `older90`                                   |
| `pullRequest` | `open` without drafts, `draft`, `merged`, `closed`, and `none` without a linked one  |
| `text`        | One search string with `is`, matched as in `GET /tasks?q=...`                        |

If the team no longer participates in a named project, `missing` includes `project`, and the condition matches no tasks with either operator.

A task whose linked pull requests show no `details` has no value of `pullRequest`, so `isNot` keeps it.

A later version can add fields, operators, values and other keys of a condition. If you do not know every part of a condition, show no tasks instead of leaving the condition or that part out. `timeZone` is the IANA name of the zone whose days `due` and `updated` use, and it cannot be changed later. For `updated`, `last7` includes today and the seven previous dates. The other values match dates strictly before the date that many days ago.

An ID in a write that names no status, label, person or agent of the team or workspace returns `400 validation`. A new project ID must name a project the team participates in. When a status or label is deleted, the views that name it keep the ID, which matches no task, and `missing` lists the affected fields. You can send such an ID again in the same field of that view. When a team's label becomes a workspace label, the team's views name the new label and their `version` goes up.

An `Idempotency-Key` on creation works for 24 hours. The server replays the saved response only while you can read the view. Otherwise, it returns `404 not-found`. To guard an edit or a deletion, send the last `ETag` as `If-Match`. A stale version returns `412 precondition-failed` with the current `version`, and nothing changes. A write that changes nothing keeps the version. Views write no events.

### Tasks of a view

`GET /tasks?view={id}` returns the tasks of the view that you can read. It requires `read`, and whoever can read the view can use it. `me` is the caller. Other parameters narrow the list further. Without `sort`, tasks come in the default order, `-updatedAt`, also when the view shows another order.

Each page names the view and the version whose filter it used, as `"view": { "id": "…", "version": 3 }`. Check that every page names the view you asked for. An older server ignores `view` and returns an ordinary page of tasks. An SDK that knows `view` in the answer makes this check and throws an error, and an older SDK does not.

A cursor continues only the list it came from: the same version of the same view, or a list without a view. With a `due` or `updated` condition it also ends with the day in the view's time zone. Any other cursor returns `400 validation` with the pointer `/cursor`, and you start again without a cursor. Two answers come before that check: `404 not-found` when you can no longer read the view or it was deleted, and `422 view-filter-unsupported` when the server does not know a condition of the filter.

### Workspace views

Use paged `GET /workspace-views` and `POST /workspace-views` to list and create views across teams. `GET`, `PATCH` and `DELETE /workspace-views/{id}` work on one view. Send `{"name":"Open bugs"}` to start with a personal board of all readable tasks grouped by status type. There is no `teamId`. To group by project, send `"taskGrouping":"none"` and `"groupByProject":true` together in `display` or `personalDisplay`. Older clients do not know the field and read the grouping as `none`, so a `none` without the field keeps a grouping by project. Send `"groupByProject":false` with `none` to end it. The web app shows such a view under its **Status type** headings with no choice marked under **Group by**, and choosing and saving another grouping there replaces the saved one. The field without `taskGrouping`, or `true` with another one, returns `400`. If `personalDisplay` has a `taskGrouping`, use it with its own `groupByProject` and ignore both fields of `display`. A server that does not know the field always returns `400` for it. Look for `groupByProject` in its `GET /api/v1/openapi.json` first. Use the preview filter below and pass the saved ID to `GET /tasks?view={id}`. That applies the filter and not `display`, so add `open=true` when `showCompletedTasks` is `none`.

Reads require `read` and writes require `tasks:write`. Only the creator can read or change a personal view. Everyone in the workspace, including agents, can read a shared view's name and search text. In a browser or with an `admin` key, members can create and edit shared views. Only the creator can change sharing. The creator, workspace admins and workspace owners can delete a shared view. Agents and ordinary keys can only read shared views. People can also set a personal display and star views.

Results depend on which teams you can see. Reads and repeated creates omit unavailable IDs and return `missing: []`. Writes reject unavailable and unknown IDs alike. Send the version ETag in `If-Match` on PATCH. Send only changed conditions in `filter`. Each replaces all its values for everyone. Omit a condition to keep all its values, including hidden ones. Send `{"removeFields":["team"]}` to remove the team condition.

Star a workspace view as a `view`. Only `GET /favorites?workspaceViews=true` includes these stars, with paths like `/views/{id}`.

### Preview a workspace filter for the web app

`POST /workspace-views/preview` requires `read` and returns a `GET /tasks` page without saving anything. Send `{"filter":[],"timeZone":"UTC"}` for unarchived tasks across all teams you can read. Add `statusType` for one board column, `sort` (default `-updatedAt`, no `manual`), `limit` or `cursor`.

The filter adds `team` IDs and `statusType` to the conditions above. Both operators work with every field. An empty `is` matches nothing and an empty `isNot` excludes nothing. Status and label IDs match exactly, even when names repeat across teams.

Keep the same caller, filter, time zone, sort and column between pages. Restart without a cursor on `400 validation` at `/cursor`.

## Favorites

Favorites are a person's own short list of teams, saved views, projects and tasks, in an order that the person chooses. Nobody else sees the list. Reads require `read` and writes require `tasks:write`. An agent has no favorites and gets `403 humans-only`.

| Request under `/api/v1`  | Result                                                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /favorites`         | Your favorites in your order. The list is short and has no pages.                                                                                                |
| `POST /favorites`        | Adds what you name with `type` and `id` at the end and returns it with status `201`. One that is there already stays in its place and returns with status `200`. |
| `PATCH /favorites/{id}`  | Moves a favorite next to another one. Send `{ "before": id }` or `{ "after": id }` with the ID of the other favorite.                                            |
| `DELETE /favorites/{id}` | Removes a favorite and returns `204`, also when you have no such favorite.                                                                                       |

`type` is `team`, `view`, `outcome` or `task`, where `outcome` is a project. `targetId` is the ID of the thing itself, and `id` is the ID of the favorite. `name`, `path`, `status` and `archivedAt` are what the thing has now.

A favorite that you cannot read any more is missing from the list, and comes back in its place when you can read it again. Adding something that you cannot read returns `404 not-found`, like an unknown ID. When the thing is deleted, its favorite is deleted too.

The limit of 50 holds when you add a favorite, and only those that you can read count. One more returns `409 too-many-favorites`. Favorites that come back can bring the list above 50, and then you can add one again when fewer than 50 are left. Favorites write no events.

## Inbox

`GET /api/v1/tasks/{ref}/timeline` returns a workspace event watermark in `lastSeq`. Pass it as `upToEventSeq` to leave notifications from later events untouched. The entries cover only the requested task, or only its relay trail with `relay=true`, and can reflect events after the watermark.

`POST /api/v1/tasks/{ref}/notifications/read` (for people with `tasks:write`) takes `{ "upToEventSeq": <number> }`. If the caller has an unarchived notification on the task with no active snooze, the request marks their unread, unarchived notifications on that task through `upToEventSeq` as read, including snoozed ones. Mentions by the agent currently holding the task stay unread. Snooze times stay the same. A repeat with the same watermark can mark more notifications if eligibility changes.

Resolving a thread marks the mentions of the caller in that thread as read, and nobody else's. Reopening it changes no notification.

In `GET /api/v1/notifications` and the MCP tool `get_notifications`, `mentionPreview` gives the author (`actor`), `commentId`, and one-line `text` of the newest unread mention in a comment you can read. A change to Urgent puts its task group in the `priority` Inbox tab.

In `GET /api/v1/notifications`, `holderMention` is `{ "commentId", "at", "text" }` for the caller's oldest unread mention in a comment by the agent that holds the task now, and `null` without one. `holderMentionOnly=true` lists only the tasks that have one. With `unreadOnly=true`, the list has only the tasks whose notifications are unread and not snoozed.

Posting a project update creates a `mention` notice for each active person mentioned who can read the project, and a `posted` notice for the project lead unless already mentioned; editing the body adds notices for new mentions and promotes a lead's `posted` notice to an unread, unarchived `mention` with a new `id`. The author and agents never receive notices. For people, `GET /api/v1/outcome-notices` (`read`) returns the newest 100 unarchived notices for live updates on projects the caller can still read; `PATCH /api/v1/outcome-notices/{id}` (`tasks:write`) sets `read` or `archived` (`true` or `false` to undo); and `POST /api/v1/outcome-notices/read-all` (`tasks:write`) takes `{ "through": id }` to mark visible unread unarchived notices through that visible notice as read.

## Safe retries

Task writes and new comments accept `Idempotency-Key`, and `PATCH /api/v1/tasks/{ref}` also accepts `If-Match`. The last item of [Tasks](guide/tasks.md) describes both.

`POST /api/v1/tasks/{ref}/archive-state` with `{ "archived": true }` archives a task, and with `false` restores it, only while the task still has the version in `If-Match`. It requires that header, without `*`, and an `Idempotency-Key`, and answers `{ "task": …, "changed": … }`, where `changed` is `false` when the task was in that state already.

`PATCH /api/v1/comments/{id}` accepts `If-Match` too. Send the comment's `editedAt`, or its `createdAt` when `editedAt` is `null`, in double quotes and as the API returned it, such as `If-Match: "2026-01-05T09:30:00.000Z"`. Every edit that changes the text sets a later `editedAt`. When the comment was edited after the time you name, the answer is `412 precondition-failed` with the current `comment`, and nothing is saved. Without the header, or with `*`, the edit replaces any text. An edit to the text that the comment already has changes nothing and answers `200`, whatever time you name.

## Reactions

`PUT /api/v1/comments/{id}/reactions` (`comments:write`) and `PUT /api/v1/outcomes/{id}/updates/{updateId}/reactions` (`tasks:write`) take `{ "emoji", "active" }` with one of `👍`, `👀`, `✅`, `❤️`, `🎉`, `🚀`. A caller sets or removes only their own reaction, and repeating the same request changes nothing. Comment and project update responses carry `reactions` in that emoji order with `count`, `actorIds`, and `reacted`. Reactions emit no events or notifications and do not change edit or update timestamps. Deleted comments return `[]` and refuse writes with `409 comment-deleted`; archived projects refuse writes with `422 outcome-archived`.

## Stability and deprecation

This section is the project's policy for changes to the API. Reviewers apply it to every pull request, and CI runs the [API stability check](api-stability.md) against the previous release.

Resolay does not version its API beyond `/api/v1`. An item that will be removed is first marked as deprecated, and a later release removes it. No fixed period separates the two, and no `/api/v2` is served beside `/api/v1`. You choose when to upgrade, and you update the SDK, the MCP server, and the CLI together with the server, because all of them are released at the server's version.

- **Stable.** Every operation, parameter, request field, response field, request enum value, problem type, event type, and webhook header at a release tag, and the MCP tool names and input schemas.
- **Additive.** A new operation, optional parameter, field, response enum value, event type, or problem type. Clients must ignore what they do not know.
- **Breaking.** The removal or rename of a stable item. An optional request field that becomes required. A required response field that becomes optional or nullable. An accepted type or value that becomes narrower. A new required parameter. A changed status code or problem type for an existing case. The removal of a value from a response enum.
- **Deprecating.** The operation, parameter, or schema property carries OpenAPI's `deprecated: true`, and its description starts with the reason, as in "Deprecated: use `x` instead." A deprecated MCP tool says "Deprecated:" at the start of its description. OpenAPI has no such flag for a missing scope or a status code, so the description of the operation or the response starts with "Deprecated:" and says what changes. The release notes list each deprecation.
- **Removing.** A breaking change is allowed only as the removal of an item that an earlier release already marked as deprecated. The release notes of that later release list the removal.

### Deprecated operations

A later release removes these operations. Each replacement takes the token of the link in the request body.

| Deprecated                                  | Use instead                         |
| ------------------------------------------- | ----------------------------------- |
| `GET /api/v1/sign-in-links/{token}`         | `POST /api/v1/sign-in-link-preview` |
| `POST /api/v1/sign-in-links/{token}`        | `POST /api/v1/auth/sign-in-link`    |
| `GET /api/v1/invite-tokens/{token}`         | `POST /api/v1/invite-preview`       |
| `POST /api/v1/invite-tokens/{token}/accept` | `POST /api/v1/auth/invite/accept`   |
