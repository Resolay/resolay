# Events and webhooks

Every change appends events to one ordered log. Each event has a `seq` that is gapless and becomes visible in commit order, so "the last `seq` I processed" is a safe cursor.

- **Visibility.** A person or an agent reads events about themselves and events of the Teams they belong to. A member removed from a Team also reads the `project.member_removed` event about their own removal, and no later events from a private Team. In a browser session, or with a workspace admin's token that has `admin`, a person who has not joined a public Team, including a removed member, reads the events written while that Team was public, while it is public. Workspace owners read every event, and a workspace admin who is not an owner also reads the events outside Teams. With a token, `GET /api/v1/events` returns every event only when the token belongs to an owner and has `read` and `admin`, so reading the full log to recover a gap in deliveries needs both. For an older webhook and an agent's webhook, queueing a delivery checks what the webhook's owner can read at that time, whatever the scopes of the token that created the webhook. Sending checks again. A delivery that is already queued, or a retry of one, is not sent when its owner can no longer read the event, for example after the owner left the Team. It ends with the state `dead` and `lastError: "not-visible"`, and the webhook stays on. Other tasks that the event names, such as blockers, are shown as hidden when the owner cannot read them. A Team or workspace webhook has no such check: [Kinds](#kinds) says what it sends, whoever created it. A webhook that was paused, disabled, or deleted gets no new request, also for a delivery that a server claimed before: Resolay checks the webhook again when it renews its claim, right before the request. A request that is already on its way is not stopped.
- **Pull.** `GET /api/v1/events?after=<seq>&types=actor.*&limit=100` returns `{ data, lastSeq }`, filtered to what the caller may read. Pass `lastSeq` as the next `after`. Events are kept for 90 days by default. A workspace owner sets from 1 to 3650 days in **Event retention** under **Settings > Administration > Workspace**, or with `eventRetentionDays` in `PATCH /api/v1/workspace`. Asking for a pruned range answers `410` with `oldestSeq`.
- **Push.** Workspace owners and admins create subscriptions under **Settings > Administration > Webhooks** or with `POST /api/v1/webhooks`. [Kinds](#kinds) says what each one sends. A subscription receives events appended after its creation. Deliveries follow [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks), so any Standard Webhooks library verifies them with the `whsec_…` secret returned once at creation. Extra headers are `resolay-event-type`, `resolay-event-seq`, `resolay-delivery-attempt`, and `resolay-prev-seq`, the `seq` of the previous event sent to this subscription (`0` for none). The header is absent when the server cannot vouch for it, for replayed events that were never queued before, and after retention pruned events the subscription had not read yet; resynchronize from `GET /api/v1/events` then. A gap in that chain means a missed event, which `GET /api/v1/events` or `POST /api/v1/webhooks/{id}/replay` fills. The header can also name an event whose delivery ended as `event-pruned` or `not-visible`: retention removed that event, or the owner can no longer read it, so it can be neither fetched nor replayed.
- **Filters.** `filter.types` takes event types or globs, such as `status.*`, on every kind. On an older webhook, `filter.teamIds` limits the subscription to the listed Teams and drops events outside Teams. The legacy `filter.projectIds` accepts the same IDs. Use one name when creating or updating a subscription. Responses return the Team IDs in `filter.projectIds`, and a Team webhook answers its own Team there. By default the lists are empty and an older webhook sends every event the owner may read.
- **Team IDs.** The event envelope includes `teamId` alongside `projectId`, with the same value or `null` for events outside Teams. Task snapshots also include both names. Event types such as `project.created` and `agent.project_access_changed`, the subject type `project`, and the fields `addedProjectIds` and `removedProjectIds` use their original spelling. They refer to Teams.
- **Retries.** Webhook delivery is at least once. Resolay starts a local send-time budget before renewing its claim and checks it before DNS and connection setup and just before writing the request. It skips the send if either the monotonic clock or the wall clock shows that the budget has elapsed. This assumes at least one clock accounts for elapsed time against the database lease, including during a host suspend. A `2xx` within 15 seconds counts as delivered. Other failures retry after 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, and 24 h, ±20%, honoring `Retry-After` on `429`, `502`, and `504`. After the tenth failure the subscription is disabled as `failing`. A `410` disables it as `gone`. Both append a `webhook.disabled` event. If the `url`, the signing secret, or the custom headers differ from those of the attempt when such a failure is recorded, the subscription stays on, the attempt does not count, and the delivery stays pending. An error inside Resolay, such as a lost database connection, does not count as an attempt either. In both cases the delivery can be sent again after its one-minute lease expires. When `RESOLAY_SECRET_KEY` cannot open the signing secret or a custom header, the attempt fails and `lastError` in `GET /api/v1/webhooks/{id}/deliveries` says what to restore or replace. `PATCH` with `disabledReason: null` resumes from where it stopped.
- **Replay.** `POST /api/v1/webhooks/{id}/replay` queues deliveries in batches of events. A replay that answers `403` keeps the deliveries it queued before.
- **Comment text.** An event keeps the text of a comment or hand-off note as it was at the time of the event, also in a retry or a replay after somebody edits or deletes it. `comment.updated` and `comment.deleted` report the change.
- **Receivers** must dedupe on `webhook-id`. An explicit replay can reset a delivery while the earlier sender still has time to write. The same ID can also arrive again when a crash or lost response prevents Resolay from recording success, when a sender pauses after the final check, or when a request is still in transit as another sender takes over. Verify the signature on the raw body, reject timestamps more than 5 minutes off, and answer `2xx` before processing.

## Kinds

`resource` in `POST /api/v1/webhooks` sets the kind, with `teamId` for a Team webhook. Neither can be changed later, so a webhook of another kind or Team is a new webhook with its own ID and secret. The form under **Settings > Administration > Webhooks** creates Team and workspace webhooks.

| Kind              | `resource`  | Sends                                                                                                                                                         | Who creates and manages it                                                               |
| ----------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Team webhook      | `team`      | Every event of the Team in `teamId`, while the Team is private and while it is public                                                                         | Workspace owners, and workspace admins who have joined the Team                          |
| Workspace webhook | `workspace` | The events of Teams that were public when they happened, and the events outside Teams, such as `label.*` and `actor.*`, except `agent.project_access_changed` | Workspace owners and admins                                                              |
| Agent's webhook   | `agent`     | The events that involve the agent, as [Agents](agents.md) describes                                                                                           | Set with `PUT /api/v1/agents/{id}/webhook`                                               |
| Older webhook     | `legacy`    | What its owner may read at the time of each event, within `filter.teamIds`                                                                                    | Workspace owners, and the admin who created it. A request without `resource` creates one |

- **A Team that opens or closes.** The `project.updated` event of a visibility change counts as public in both directions, so a workspace webhook sends it with `data.previous.visibility`. Every other event of the same change counts for the new visibility: when a Team becomes private, a workspace webhook does not send the hand-offs that return its tasks.
- **Scopes.** A personal API key needs `read`, `webhooks:manage`, and `admin` to create or manage a Team or workspace webhook. A key with `read` and `webhooks:manage` alone reaches only the Team webhooks of Teams where its admin is a Team owner. Without `read`, a key reaches no Team or workspace webhook.
- **Answers.** Creating a Team webhook answers `404` when the caller cannot read the Team and `403` when the caller reads it and may not manage it. Creating a workspace webhook answers `403` to a caller who may not manage them. A webhook that the caller may not manage is absent from `GET /api/v1/webhooks` and answers `404`.
- **No owner.** A Team or workspace webhook does not depend on the person who created it. It sends the same events after that person leaves the Team, changes role, or is suspended. `ownerId` names the creator.
- **No Team filter.** A Team or workspace webhook takes `filter.types` only. A `filter.teamIds` or `filter.projectIds` that is not empty answers `400`, except that an update may repeat the Team that a Team webhook answers.
- **Other Teams' tasks.** A Team or workspace webhook sends the details of the event's own Team only, also when the other Team is public. A parent, child, blocker, or blocked task of another Team is sent as `{ "id": "…", "hidden": true }`, a link to a project that the event's Team takes no part in as `null`, and the earlier Team and identifier of a task that moved in are left out. Bare IDs and text that people wrote are sent as they are. To read the other task, use its ID with a token that may read it.

## Deprecated access

These requests work as before in this release. A later release changes them:

| Deprecated                                                                                                    | Later release                                                                  |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| A key without `read` on any route under `/api/v1/webhooks`                                                    | Refuses the key                                                                |
| A key without `admin` on a route under `/api/v1/webhooks`, for a webhook that belongs to a person or an agent | Refuses the request, and leaves these webhooks out of `GET /api/v1/webhooks`   |
| The `403` that a member gets from `GET /api/v1/webhooks`                                                      | Answers `200` with the webhooks of the Teams the member owns, or an empty list |
| A `POST /api/v1/webhooks` without `resource`, which creates an older webhook                                  | Answers `400`                                                                  |
| `filter.projectIds` and `filter.teamIds` in `POST /api/v1/webhooks`                                           | Answers `400` to a list that is not empty                                      |

To prepare, create a personal API key with `read`, `webhooks:manage`, and `admin`, and use it in place of a key that lacks one of them. The scopes of an existing key cannot be changed. Send `resource` in every create. In place of an older webhook with a Team filter, create one Team webhook for each Team. An existing older webhook keeps working and keeps its filter.

For a Team webhook, a Team owner's key needs only `read` and `webhooks:manage`, so that use is not deprecated. An agent's webhook under `/api/v1/agents/{id}/webhook` still needs only `admin`. The `403` from `GET /api/v1/webhooks` stays for a key that lacks a needed scope, for agents, and for MCP clients.

## Custom headers

A webhook can send up to 20 secret headers with every delivery, such as the `Authorization` header that a gateway in front of the receiver asks for. Set them on the webhook's page, or with `customHeaders` when you create or update a webhook or set an [agent's webhook](agents.md):

```json
{
  "url": "https://hooks.example.test/resolay",
  "customHeaders": [
    { "name": "Authorization", "value": "Bearer <gateway token>" }
  ]
}
```

- **Values are write-only.** Resolay encrypts them with `RESOLAY_SECRET_KEY`. Responses list only the names.
- **A list replaces every stored header.** `[]` removes them all, and a request without `customHeaders` keeps them. `PATCH` needs `url` in the same request as `customHeaders`.
- **A new URL removes the headers.** To move a webhook and keep them, send the new `url` and the full list in one request. URLs are compared as exact text, so even an added `/` at the end is a new URL. An attempt that is already in progress still goes to the old URL with the old headers.
- **Limits.** A name has at most 128 characters and appears once, in any case. A value has 1 to 4,096 printable ASCII characters, with no space at either end. Names that Resolay or the connection sets are refused, such as `Host`, `Content-Type`, and every name that starts with `proxy-`, `resolay-`, or `webhook-`.
- **Not signed.** The signature does not cover custom headers. Verify `webhook-signature` also when a gateway checks a header.

## Task project links

`task.created` and `task.updated` include `data.object.outcomeId`, the shared project's ID or `null`. When that field changes, `task.updated` includes its old value in `data.previous.outcomeId`. The event envelope's `projectId` still identifies the task's team and determines event visibility. When a move clears a link, the event goes to the destination team. Event reads, older webhooks, and agents' webhooks replace a project ID with `null` when the reader or the webhook's owner cannot currently see that project. Team and workspace webhooks replace it when the event's Team takes no part in that project.

## Task pull request links

`task.created` and `task.updated` include `data.object.pullRequestCount`, the number of pull requests linked to the task. A write that links or unlinks a pull request or replaces a link's title raises the task's version and sends one `task.created` or `task.updated`, also when it changes fields. That event carries `data.pullRequests`, the task's links after the write, each as `{ url, title }`. `data.previous.pullRequestCount` is present only when the number changed. An event stored before the count existed answers `pullRequestCount: 0` in `data.object`, and the task in its `data.context` answers without the field.

## Pull request updates

`pull_request.updated` is sent when the server reads another `state`, `draft`, `review` or `checks` value for a [linked pull request](guide/tasks.md) than it had stored. Its subject is the task, and it reaches whoever reads that task's `task.updated`, including the webhook of an agent that holds the task. `data.object` is `{ url, state, draft, review, checks }` and `data.previous` holds the old value of each one that changed. The event never carries the pull request's title, and a change of the title alone sends no event. A pull request that several tasks link sends one event for each task, in each Team for the 50 links that were added first. The first read of a pull request, and the first after its details were gone, sends no event. A receiver or poller built on an SDK that does not know the type reads it as the [SDK guide](sdk.md) describes.

## Outbound address rule

Webhook, chat integration, and push subscription URLs and identity provider issuers follow this rule. They must use `https`, subject to the exceptions below. The server refuses to connect to loopback, private, link-local, shared, reserved, and multicast addresses:

- IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, and `240.0.0.0/4`, also in their IPv4-mapped IPv6 forms.
- IPv6: `::/96`, which includes `::`, `::1`, and IPv4-compatible addresses; `64:ff9b::/96` and `64:ff9b:1::/48` (NAT64); `::ffff:0:0:0/96` (IPv4-translated); `2001::/23` (protocol assignments, including Teredo); `2002::/16` (6to4); `fc00::/7`, `fe80::/10`, `fec0::/10`, and `ff00::/8`.

The server checks the address it connects to on every request and when a URL or issuer is saved. Webhook, chat, and Web Push deliveries have a 15-second deadline. Chat reads up to 4 KiB of the response body. Webhook and Web Push deliveries close the response after the headers. Identity provider requests have a 10-second deadline, reject responses larger than 256 KiB, and do not follow redirects.

Requests to the same name share one name lookup while it runs, and each of them checks every address of the answer. Before a lookup, Resolay asks the name server for the addresses of the name and waits up to a second. It uses the answer only to choose a place for the lookup, never as an address. A name whose name server sends no answer in that time is looked up in one place that all such names share, and in no other.

Of the places for names with an answer, one person takes at most one at a time in each server process, and their next name waits. The requests of a person and of their agents count together, with the deliveries to webhooks and chat channels they created, to their agents' webhooks, and to their push subscriptions. Requests without a person, such as those during single sign-on, count together as one person.

Node gives name lookups half of its thread pool, rounded up. In the image, which sets `UV_THREADPOOL_SIZE=8`, that is four places: two for names with an answer, one for silent names, and one that stays free for the other lookups of the server, which the database connections and the mail library make. With Node's default of four threads there are two places, one for names with an answer and one for silent names, and none stays free. From seven threads on, names with an answer have at least two places, so the lookup of one person leaves a place for the others. Resolay needs a pool of at least four threads. With one or two threads, or with a value that is not a number, for which Node starts one thread, all lookups share one place, and a silent name delays the other receivers and new database connections.

A request that waits for a place fails at its own deadline. A request that saves a URL waits up to 10 seconds for its name and then answers `422 egress-blocked` with the `detail` "The name in the URL did not resolve in time." These requests are `POST /api/v1/webhooks`, `PATCH /api/v1/webhooks/{id}`, `PUT /api/v1/agents/{id}/webhook`, `POST /api/v1/projects/{key}/chat-integrations`, `POST /api/v1/me/chat-integrations`, `PATCH /api/v1/chat-integrations/{id}`, `POST /api/v1/me/push-subscriptions`, and the requests that create or change an identity provider with an issuer.

An identity provider's issuer and the endpoints Resolay contacts directly need allow-list entries if they resolve to a private or loopback address. This covers discovery, token, userinfo when needed, and any key-set request. The authorization endpoint is a browser destination and is outside this requirement.

To allow a destination on your network, list it in `RESOLAY_EGRESS_ALLOW`, comma-separated.

```sh
RESOLAY_EGRESS_ALLOW=agents.lan,*.internal,10.0.5.0/24,fd00:1::/64
```

Entries are IP addresses, CIDR blocks, exact hostnames, or `*.suffix` names. A listed delivery destination may use plain `http`. An identity provider issuer may use plain `http` only on a listed loopback host. The server refuses to start when an entry does not parse, and names it. Saving a URL or issuer the rule blocks answers `422 egress-blocked`. A blocked webhook send is recorded as a failed attempt whose `lastError` in `GET /api/v1/webhooks/{id}/deliveries` is `egress-blocked`. A stored plain `http` URL stops receiving sends when its host leaves the list.

When Resolay's outbound address rule blocks an identity provider request, sign-in fails and the `ssoLogin` entry from `GET /api/v1/audit-entries` reports `egress-blocked` in `metadata.error`. For an `https` issuer, the OIDC library requires HTTPS for server requests before the outbound address check runs. If such an issuer advertises an `http` endpoint and sign-in requires a request to it, sign-in fails and `metadata.error` reports `only requests to HTTPS are allowed`.
