# Events and webhooks

Every change appends events to one ordered log. Each event has a `seq` that is gapless and becomes visible in commit order, so "the last `seq` I processed" is a safe cursor.

- **Visibility.** A person or an agent reads events about themselves and events of the Teams they belong to. A member removed from a Team also reads the `project.member_removed` event about their own removal, and no later events from that Team. Workspace admins read every event. A webhook checks this when it queues a delivery, not again when it sends. A delivery that is already queued, or a retry of one, is still sent after its owner left the Team. At that time only the other tasks that the event names, such as blockers, are shown as hidden when the owner cannot read them. To stop the deliveries, pause or delete the webhook.
- **Pull.** `GET /api/v1/events?after=<seq>&types=actor.*&limit=100` returns `{ data, lastSeq }`, filtered to what the caller may read. Pass `lastSeq` as the next `after`. Events are kept for 90 days by default. A workspace admin sets from 1 to 3650 days in **Event retention** under **Settings > Administration > Workspace**, or with `eventRetentionDays` in `PATCH /api/v1/workspace`. Asking for a pruned range answers `410` with `oldestSeq`.
- **Push.** Workspace admins create subscriptions under **Settings > Administration > Webhooks** or with `POST /api/v1/webhooks`. A subscription receives events appended after its creation. Deliveries follow [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks), so any Standard Webhooks library verifies them with the `whsec_…` secret returned once at creation. Extra headers are `resolay-event-type`, `resolay-event-seq`, `resolay-delivery-attempt`, and `resolay-prev-seq`, the `seq` of the previous event sent to this subscription (`0` for none). The header is absent when the server cannot vouch for it, for replayed events that were never queued before, and after retention pruned events the subscription had not read yet; resynchronize from `GET /api/v1/events` then. A gap in that chain means a missed event, which `GET /api/v1/events` or `POST /api/v1/webhooks/{id}/replay` fills. A subscription can also send [custom headers](#custom-headers) of your own.
- **Filters.** `filter.types` takes event types or globs, such as `status.*`. `filter.teamIds` limits a subscription to the listed Teams and drops events outside Teams. The legacy `filter.projectIds` accepts the same IDs. Use one name when creating or updating a subscription. Responses return the Team IDs in `filter.projectIds`. By default the lists are empty and the subscription sends every event the owner may read.
- **Team IDs.** The event envelope includes `teamId` alongside `projectId`, with the same value or `null` for events outside Teams. Task snapshots also include both names. Event types such as `project.created` and `agent.project_access_changed`, the subject type `project`, and the fields `addedProjectIds` and `removedProjectIds` use their original spelling. They refer to Teams.
- **Retries.** Webhook delivery is at least once. Resolay starts a local send-time budget before renewing its claim and checks it before DNS and connection setup and just before writing the request. It skips the send if either the monotonic clock or the wall clock shows that the budget has elapsed. This assumes at least one clock accounts for elapsed time against the database lease, including during a host suspend. A `2xx` within 15 seconds counts as delivered. Other failures retry after 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, and 24 h, ±20%, honoring `Retry-After` on `429`, `502`, and `504`. After the tenth failure the subscription is disabled as `failing`. A `410` disables it as `gone`. Both append a `webhook.disabled` event. `PATCH` with `disabledReason: null` resumes from where it stopped.
- **Receivers** must dedupe on `webhook-id`. An explicit replay can reset a delivery while the earlier sender still has time to write. The same ID can also arrive again when a crash or lost response prevents Resolay from recording success, when a sender pauses after the final check, or when a request is still in transit as another sender takes over. Verify the signature on the raw body, reject timestamps more than 5 minutes off, and answer `2xx` before processing.

## Custom headers

A webhook sends up to 20 custom headers with every delivery, next to the headers the server sets. A typical use is an `Authorization` header that a gateway in front of the receiver requires. Set them with `customHeaders` on `POST /api/v1/webhooks` or `PATCH /api/v1/webhooks/{id}`. An [agent's webhook](agents.md) takes the same field on `PUT /api/v1/agents/{id}/webhook`.

```json
{
  "url": "https://hooks.example.test/resolay",
  "customHeaders": [
    { "name": "Authorization", "value": "Bearer <gateway token>" }
  ]
}
```

- **Write-only values.** The server encrypts each value with AES-256-GCM under `RESOLAY_SECRET_KEY`, as it does the signing secret. No response returns a value. Every response lists the headers by name only, as in `"customHeaders": [{ "name": "Authorization" }]`.
- **The whole set.** `customHeaders` replaces every stored header, and `[]` removes them all. You cannot change one header alone, because the server never returns the values that you would send back. Send the full list each time.
- **Bound to the URL.** Each stored value belongs to the URL it was saved with, and that URL comes from the same request as the headers. A `PATCH` that has headers in `customHeaders` and no `url` answers `400 validation`, so a header set is never stored for a URL that another request changed in the meantime. An empty list needs no `url`. A request that changes `url` and has no `customHeaders` removes the stored headers, so a stored value never reaches another URL. A request that sends the same `url` again keeps them. To move a webhook, send the new `url` and the headers in the same request.
- **Concurrent changes.** Two requests that change the same webhook at once apply one after the other, and the later one wins. A request with headers names its URL, so the result is either that URL with those headers or the other request's URL with the headers that request left. It is never one request's headers at the other request's URL.
- **Unreadable values.** When the server cannot open a stored value for the subscription's URL, for example after `RESOLAY_SECRET_KEY` changed, it sends nothing. The delivery's `lastError` in `GET /api/v1/webhooks/{id}/deliveries` is `custom-headers-unreadable`. The attempt counts as a failure, so the delivery retries on the schedule under **Retries**. Save the headers again to fix it.
- **Names.** A name is an HTTP token of at most 128 characters: letters, digits, and the characters ``!#$%&'*+-.^_`|~``. The names in one list must differ, ignoring case. The server refuses the names that it or the connection sets, ignoring case: `connection`, `content-encoding`, `content-length`, `content-type`, `expect`, `host`, `keep-alive`, `te`, `trailer`, `transfer-encoding`, `upgrade`, `user-agent`, and every name that starts with `proxy-`, `resolay-`, or `webhook-`.
- **Values.** A value has 1 to 4,096 printable ASCII characters. Spaces and tabs are allowed inside it but not at either end, and a line break is refused.
- **Signature.** Custom headers are not part of the signed content, and the server's own headers always win. A receiver still verifies `webhook-signature`. A gateway token in a custom header does not replace signature verification.
- **No redirects.** The server follows no redirect, so the headers go only to the saved URL.

A list that breaks a rule answers `400 validation`, and nothing is saved.

## Task project links

`task.created` and `task.updated` include `data.object.outcomeId`, the shared project's ID or `null`. When that field changes, `task.updated` includes its old value in `data.previous.outcomeId`. The event envelope's `projectId` still identifies the task's team and determines event visibility. When a move clears a link, the event goes to the destination team. Event reads and webhook deliveries replace a project ID with `null` when the reader or subscription owner cannot currently see that project.

## Outbound address rule

Webhook, chat integration, and push subscription URLs and identity provider issuers follow this rule. They must use `https`, subject to the exceptions below. The server refuses to connect to loopback, private, link-local, shared, reserved, and multicast addresses:

- IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, and `240.0.0.0/4`, also in their IPv4-mapped IPv6 forms.
- IPv6: `::/96`, which includes `::`, `::1`, and IPv4-compatible addresses; `64:ff9b::/96` and `64:ff9b:1::/48` (NAT64); `::ffff:0:0:0/96` (IPv4-translated); `2001::/23` (protocol assignments, including Teredo); `2002::/16` (6to4); `fc00::/7`, `fe80::/10`, `fec0::/10`, and `ff00::/8`.

The server checks the address it connects to on every request and when a URL or issuer is saved. Webhook, chat, and Web Push deliveries have a 15-second deadline. Chat reads up to 4 KiB of the response body. Webhook and Web Push deliveries close the response after the headers. Identity provider requests have a 10-second deadline, reject responses larger than 256 KiB, and do not follow redirects.

An identity provider's issuer and the endpoints Resolay contacts directly need allow-list entries if they resolve to a private or loopback address. This covers discovery, token, userinfo when needed, and any key-set request. The authorization endpoint is a browser destination and is outside this requirement.

To allow a destination on your network, list it in `RESOLAY_EGRESS_ALLOW`, comma-separated.

```sh
RESOLAY_EGRESS_ALLOW=agents.lan,*.internal,10.0.5.0/24,fd00:1::/64
```

Entries are IP addresses, CIDR blocks, exact hostnames, or `*.suffix` names. A listed delivery destination may use plain `http`. An identity provider issuer may use plain `http` only on a listed loopback host. The server refuses to start when an entry does not parse, and names it. Saving a URL or issuer the rule blocks answers `422 egress-blocked`. A blocked webhook send is recorded as a failed attempt whose `lastError` in `GET /api/v1/webhooks/{id}/deliveries` is `egress-blocked`. A stored plain `http` URL stops receiving sends when its host leaves the list.

When Resolay's outbound address rule blocks an identity provider request, sign-in fails and the `ssoLogin` entry from `GET /api/v1/audit-entries` reports `egress-blocked` in `metadata.error`. For an `https` issuer, the OIDC library requires HTTPS for server requests before the outbound address check runs. If such an issuer advertises an `http` endpoint and sign-in requires a request to it, sign-in fails and `metadata.error` reports `only requests to HTTPS are allowed`.
