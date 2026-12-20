# Formal models

The checker is [TLA-ts](https://tla-ts.com)'s TypeScript port of TLC, pinned as `tla@0.0.22`.

```sh
pnpm install --frozen-lockfile
pnpm formal
```

Run a single search and print its checker frame and full trace with the same staging and validation as the suite.

```sh
pnpm formal --trace formal/graph.tla.ts
pnpm formal --trace formal/mutants/graph-immediate-parent-only.tla.ts
```

The runner stages the domain results for handoff and graph and applies each mutant's options to a separate copy of its model. The direct command works for the standalone event log and inbox models.

```sh
pnpm exec tla formal/event-log.tla.ts -noTE -strictThrows
```

The runner prints the full checker output for an unexpected failure. Each numbered state names the action that reached it and shows its arguments. For a handoff payload discrepancy, the runner also prints the payloads referenced by the trace. The default suite checks the exact model and mutant file list, each file's checker-derived action and invariant names, and successful completion above a per-model minimum. Each checker process has a 180-second timeout. Each mutant must report exactly one named invariant violation with exit 12 and a trace of at least two transitions containing the listed actions in order.

## Handoff

| Invariant                      | Property                                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `holderMatchesAssignment`      | The holder is the delegate when present and the assignee otherwise.                                                                                                                       |
| `delegateDiffersFromAssignee`  | A nonempty delegate differs from the assignee.                                                                                                                                            |
| `departedDelegateCleared`      | A committed departure clears that actor from delegation.                                                                                                                                  |
| `assignmentEventsMatchChanges` | The persisted change and comment and the ordered events agree with the transition, including the full event payloads, authors, actor references, embedded handoffs and resolved mentions. |
| `handoffNoteRequiresChange`    | A permitted relay with a note has a comment, and a write without an assignment or delegation change cannot store one.                                                                     |
| `patchResultMatchesRequest`    | A patch returns the expected refusal or resulting assignment and delegate.                                                                                                                |

The runner executes the real `applyTaskPatch`, `departurePatch` and `mentionedHandles` before checking. For each assignment, delegate, operation and requested membership combination, it projects the refusal or resulting assignment and the complete validated event, change and comment payloads. The model's payload oracle constructs the expected snapshots and envelope, previous fields, change, handoff and mentions independently. The runner interns structurally equal payloads to the same number, so the checker compares exact payloads by equality of those numbers. The fixed directory of actors resolves handles in the same order as `resolveMentions`, including the departed actor on system notes. Snapshot fixtures fix the task ID, project ID and timestamp and check the increment from the fixture's version. [Payload oracle](handoff-payload.ts), [projection runner](../scripts/formal-projections.ts), [Task domain](../apps/server/src/domain/tasks.ts), [task writes and mention resolution](../apps/server/src/db/tasks.ts), [task events tests](../apps/server/test/tasks.test.ts), [departure tests](../apps/server/test/task-departures.test.ts)

`requestPatch` locates the task. `lockPatchMembers` models the requested actors' membership locks and active-member selection. `lockTaskForPatch` takes the task row lock and `commitPatch` applies the write to the latest committed assignment. `beginDeparture` takes the membership lock and `commitDeparture` rechecks the current delegate, then publishes the membership and assignment changes together. The leave and deactivation paths both use the system actor for returned tasks. [Task writes](../apps/server/src/db/tasks.ts), [membership locks](../apps/server/src/db/locks.ts), [project leave](../apps/server/src/http/routes/projects.ts), [deactivation](../apps/server/src/db/deactivation.ts), [event transactions](../apps/server/src/events/log.ts)

The model covers one task, two people, a system actor, two reusable connections, and one possible departure. Operations include assigning and delegating, assigning to the current delegate, clearing either field, handback, forward delegation with a note, and simultaneous assignment and delegation with a note. In a trace, actor numbers 0, 1 and 2 represent an empty field, Ada and Bob. The membership masks use 1 for Ada and 2 for Bob, with 3 for both and −1 for requests before membership selection. The task row lock serializes commits. Moves, unrelated status changes, optimistic version preconditions and the context bundles added on event persistence are outside the model. [Event context](../apps/server/src/db/context.ts)

## Event log

| Invariant                           | Property                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `gaplessCommitOrder`                | The committed log is exactly the sequence from 1 through the head, in commit-visible order.                                          |
| `pollingReadsEachEligibleEventOnce` | The polling client has read the eligible committed prefix up to its cursor exactly once, in order.                                   |
| `noCommittedEventLost`              | Fan-out has exactly one durable row for each matching event through its scan cursor.                                                 |
| `predecessorsMatchCommittedEvents`  | The last matching sequence, delivery predecessors and wire headers agree with the matching prefix of the committed log.              |
| `staleOutcomePreservesCurrentClaim` | An outcome recorded after the claim expired leaves the durable row and current claim intact.                                         |
| `failedDeliveryReturnsToRetry`      | Recording a current failed or unacknowledged attempt releases its claim and schedules the pending row for retry.                     |
| `acknowledgedDeliveryIsRecorded`    | Responses agree with receiver observations, and recording a current acknowledgement persists success and its attempt number.         |
| `retryKeepsEventIdentity`           | Each send uses the committed event's sequence and stable identity.                                                                   |
| `deliveredOnlyWithRetry`            | Repeated sends for an event require a prior recorded failure or expired lease, and receiver observations correspond to actual sends. |

The write actions model the singleton head upsert in `appendEvents`, which holds the row lock through insertion and outer commit or rollback. `beginPoll` captures the head and a page from one repeatable-read snapshot. `finishPoll` advances `after` to the last row for a full page and to the snapshot head for a short page. The oracle checks the accumulated client rows against the eligible committed prefix. All events are visible to this caller, with a fixed type filter that excludes sequence 2. [Event log writes](../apps/server/src/events/log.ts), [event route](../apps/server/src/http/routes/events.ts), [event log tests](../apps/server/test/event-log.test.ts), [API docs](../docs/api.md)

`beginFanOut` locks the subscription and selects a bounded batch, `commitFanOut` inserts matching deliveries and advances the scan and matching cursors atomically, and `rollbackFanOut` discards the selection. Sequence 2 is nonmatching, so `fanoutSeq` can advance while `lastMatchedSeq` stays put. The predecessor oracle looks at committed events, including when checking what `sendDelivery` puts on the wire. Sequence 0 represents an absent predecessor header. [Dispatcher](../apps/server/src/events/dispatcher.ts), [webhook ordering and redelivery](../docs/webhooks.md)

`claimDelivery` models `claimDue` taking a due pending row and setting its lease. `sendDelivery` checks that the claim still owns the pending row, as `renewClaimForSend` does immediately before the HTTP request. `receiveResponse` keeps the receiver's observation separate from the durable row. An unacknowledged send can reach the receiver without a successful response at the dispatcher. `expireClaim` allows the first worker's lease to expire with a request in flight or a response outstanding. `recordDelivery` models `record`, `setDelivery` and the conditional update in `stillClaimedBy`. The lease number represents the current claim's expiry token. `makeRetryDue` advances time past the scheduled retry. [Dispatcher](../apps/server/src/events/dispatcher.ts), [webhook tests](../apps/server/test/webhooks.test.ts)

The log search covers two writers with one batch of one or two events each, page sizes of one and two, and fan-out batches of two. The delivery search starts from a committed three-event prefix and uses the same fan-out actions. It follows the delivery for sequence 3 with two workers, one lease expiry and up to two attempts, including a late outcome after the second worker sends. The predecessor for this delivery is sequence 1. In a trace, `writes` are private reservations, `committed` gives publication order, `poll` holds the snapshot, and `claims`, `sent`, `received` and `deliveries` show the separate worker, wire, receiver and database states. The model excludes pruning, retention, secret handling, access changes, retry exhaustion, disabling, and progress guarantees. [Event tables](../apps/server/src/db/schema.ts), [consumer guidance](../docs/agents.md)

## Graph

| Invariant                     | Property                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `blockingGraphAcyclic`        | No task can reach itself by following blocking edges.                                                            |
| `parentGraphAcyclic`          | No task can reach itself by following parents.                                                                   |
| `linkRefusalsMatchGraph`      | The refusal or acceptance agrees with an independent traversal at check time.                                    |
| `linkWritesMatchRequest`      | Accepted writes return the intended parent or dependency endpoints and the correct dependency creation flag.     |
| `topologicalOrderCoversTasks` | An acyclic graph's order contains every task exactly once and places every edge's source before its destination. |

The checker calls the real `pathAlong` and `topologicalOrder`. The dependency input to `pathAlong` is the edge set reachable from the proposed blocked task, corresponding to the recursive query in `cycleThrough`. The runner calls `addDependency` for the reachable input combinations, including existing dependencies and incoming blockers, and projects the dependency endpoints and `created` flag or the refusal. It calls `applyTaskPatch` with each requested parent, current parent and ancestor chain on the three tasks, including clear, self-parenting, and two- and three-task cycles. The model checks refusals independently and applies the real returned fields on commit. [Domain graph](../apps/server/src/domain/graph.ts), [domain dependencies](../apps/server/src/domain/dependencies.ts), [domain tasks](../apps/server/src/domain/tasks.ts), [dependency writes](../apps/server/src/db/dependencies.ts)

`chooseGraph` selects blocking or parent links and an empty graph or one existing edge. `requestLink` locates the tasks, `checkLink` mirrors taking the transaction advisory lock and reading the current graph, and `commitLink` models publishing the returned write and releasing that lock. Parent checks use the proposed parent's ancestor chain as read by `lineOf`. The first connection submits first by symmetry, and either connection can then check and commit as allowed by the locks. Separate witnesses require both graph kinds to be reached and to admit the pair of opposing writes when the corresponding lock is disabled. [Task writes](../apps/server/src/db/tasks.ts), [graph reads](../apps/server/src/db/graph.ts), [locks](../apps/server/src/db/locks.ts), [dependency tests](../apps/server/test/task-dependencies.test.ts), [tree tests](../apps/server/test/task-tree.test.ts), [concurrency tests](../apps/server/test/task-graph-concurrency.test.ts)

There are three accessible tasks in backlog and two connections with one request each. In a trace, `links` maps a source to its blocked tasks or a child to its parent, and `pending` shows the check result held by each transaction. The model excludes task creation, link removal, status changes, hidden paths, pagination and contention on history rows.

## Inbox

| Invariant                      | Property                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `newArrivalsStayUnread`        | A read cannot mark a previously unread row above the original view boundary.                                             |
| `readAllLeavesSnoozedGroups`   | The bulk read leaves groups with no awake row at statement time untouched.                                               |
| `readMatchesView`              | Each row's remaining read-state changes agree with the requested operation and its view.                                 |
| `snoozeMatchesView`            | Snoozing or unsnoozing affects exactly the rows for the viewed task through its boundary, leaving newer arrivals awake.  |
| `viewUsesNewestShown`          | The sent ID identifies the newest row in the relevant view with the current Show snoozed setting.                        |
| `unreadCountMatchesRows`       | The badge counts task groups with at least one awake unread row.                                                         |
| `newestNotificationPerTask`    | Each group uses the newest row for its task, and groups sort newest first.                                               |
| `snoozedGroupsFollowAwakeRows` | A group is hidden by default while all its rows are snoozed, and uses awake rows for its unread flag when any are awake. |

The model calls the real `newestShownId` and `unreadBadgeOf`. The screen passes the selected ID for group operations and the newest shown ID for read-all. `viewInbox` records the newest shown sequence independently of the ID the request sends. `resolveNotificationId` models the separate awaited `namedNotification` or `ownNotificationSeq` lookup. `applyInboxChange` models `updateGroup` and `readAllUpTo`, including `event_seq <=` the resolved sequence, the bulk statement's awake-group condition, and the ordered row update. The oracle uses the view-time sequence, selected task and update-time state to compare the exact row changes. [Inbox helpers](../apps/web/src/inbox.ts), [inbox screen](../apps/web/src/screens/inbox.tsx), [web client](../apps/web/src/api.ts), [notification routes](../apps/server/src/http/routes/notifications.ts), [notification queries](../apps/server/src/db/notifications.ts), [notification tests](../apps/server/test/notifications.test.ts)

`appendEvent` publishes an event. `beginNotificationFanOut` selects committed events after the singleton fan-out cursor, and `commitNotificationFanOut` publishes the initially awake, unread rows together with the cursor. `expireSnoozes` models the deadline passing. The displayed grouping and badge use the same update-time rules as `inboxGroups`. [Notification fan-out](../apps/server/src/events/inbox.ts), [notification schema](../apps/server/src/db/schema.ts)

There is one recipient, two readable tasks, up to three events, one request in flight and one abstract snooze deadline. The first event is for Alpha by task symmetry. Fan-out can publish notifications before the view, between the view and ID lookup, or between lookup and the write. Each view explores both Show snoozed settings. A toggle between a view and its update leaves the captured request unchanged, so the setting is an argument to `viewInbox`. In a trace, `fanoutThrough` is the selected range boundary, `rows` contains durable read and snooze status, and `request` separates `viewed` from the ID and `named` lookup result. Ordering within a page is covered. Pagination, access changes, archiving, retention, preferences and simultaneous inbox requests are outside the model.

## Mutants

Mutants stage the same actions and invariants with one altered behavior. Each property has a witness. Delivery mutants run the delivery branch, where claim, wire and receipt changes take effect. Graph mutants for blocking-only or parent-only behavior run the relevant graph kind. The action sequence in each row is an ordered subsequence of the required trace.

| Mutant                               | What the trace shows                                                                           | Expected invariant                  | Required action sequence                                                                                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handoff-keep-delegate`              | Reassigns the task to its delegate and leaves that delegate in place.                          | `delegateDiffersFromAssignee`       | `requestPatch` → `lockPatchMembers` → `lockTaskForPatch` → `commitPatch` → `commitPatch`                                                                        |
| `handoff-wrong-holder`               | Uses the assignee as holder after a successful delegation.                                     | `holderMatchesAssignment`           | `requestPatch` → `lockPatchMembers` → `lockTaskForPatch` → `commitPatch`                                                                                        |
| `handoff-skip-departure`             | Commits the departure while Bob still holds the delegation.                                    | `departedDelegateCleared`           | `commitPatch` → `commitDeparture`                                                                                                                               |
| `handoff-drop-note`                  | Drops the persisted comment from a relay that supplied a note.                                 | `handoffNoteRequiresChange`         | `requestPatch` → `lockPatchMembers` → `lockTaskForPatch` → `commitPatch`                                                                                        |
| `handoff-wrong-assignment`           | Commits an assignment request while leaving the assignee empty.                                | `patchResultMatchesRequest`         | `requestPatch` → `lockPatchMembers` → `lockTaskForPatch` → `commitPatch`                                                                                        |
| `handoff-drop-embedded-handoff`      | Drops the embedded handoff from a forward delegation with a note.                              | `assignmentEventsMatchChanges`      | `requestPatch` → `lockPatchMembers` → `lockTaskForPatch` → `commitPatch`                                                                                        |
| `handoff-wrong-deactivation-message` | Uses the project-leave patch, including its note, for a deactivation.                          | `assignmentEventsMatchChanges`      | `commitPatch` → `commitDeparture`                                                                                                                               |
| `event-log-no-head-lock`             | Allows a later reservation to commit before the preceding one.                                 | `gaplessCommitOrder`                | `allocateSeq` → `allocateSeq` → `insertEvents` → `commitWrite`                                                                                                  |
| `event-log-poll-full-page-head`      | Advances a full page to the snapshot head and skips an eligible row.                           | `pollingReadsEachEligibleEventOnce` | `commitWrite` → `beginPoll` → `finishPoll`                                                                                                                      |
| `event-log-drop-delivery`            | Advances fan-out across a matching event without queuing it.                                   | `noCommittedEventLost`              | `beginFanOut` → `commitFanOut`                                                                                                                                  |
| `event-log-scan-predecessor`         | Uses the scan cursor as the predecessor after a scan includes the unmatched event.             | `predecessorsMatchCommittedEvents`  | `beginFanOut` → `commitFanOut` → `beginFanOut` → `commitFanOut`                                                                                                 |
| `event-log-stale-record`             | Lets the expired first worker overwrite the current claim after the second worker sends.       | `staleOutcomePreservesCurrentClaim` | `startDeliverySearch` → `beginFanOut` → `commitFanOut` → `claimDelivery` → `sendDelivery` → `expireClaim` → `claimDelivery` → `sendDelivery` → `recordDelivery` |
| `event-log-no-receipt`               | Handles an acknowledgement without recording success on the current delivery row.              | `acknowledgedDeliveryIsRecorded`    | `startDeliverySearch` → `beginFanOut` → `commitFanOut` → `claimDelivery` → `sendDelivery` → `receiveResponse` → `recordDelivery`                                |
| `event-log-drop-observation`         | Handles a response from an observing receiver without recording what that receiver saw.        | `acknowledgedDeliveryIsRecorded`    | `commitFanOut` → `claimDelivery` → `sendDelivery` → `receiveResponse`                                                                                           |
| `event-log-no-predecessor-header`    | Sends sequence 3 without its sequence 1 predecessor header.                                    | `predecessorsMatchCommittedEvents`  | `commitFanOut` → `commitFanOut` → `claimDelivery` → `sendDelivery`                                                                                              |
| `event-log-failed-stays-claimed`     | Records a failed or unacknowledged attempt but keeps the row claimed.                          | `failedDeliveryReturnsToRetry`      | `startDeliverySearch` → `beginFanOut` → `commitFanOut` → `claimDelivery` → `sendDelivery` → `receiveResponse` → `recordDelivery`                                |
| `event-log-ignore-failure`           | Discards the outcome of a failed attempt and leaves the row claimed.                           | `failedDeliveryReturnsToRetry`      | `startDeliverySearch` → `beginFanOut` → `commitFanOut` → `claimDelivery` → `sendDelivery` → `receiveResponse` → `recordDelivery`                                |
| `event-log-retry-changes-id`         | Uses a different event ID on the retry after a failed or unacknowledged attempt was recorded.  | `retryKeepsEventIdentity`           | `startDeliverySearch` → `claimDelivery` → `sendDelivery` → `receiveResponse` → `recordDelivery` → `makeRetryDue` → `claimDelivery` → `sendDelivery`             |
| `event-log-send-twice`               | Sends twice under a single live claim.                                                         | `deliveredOnlyWithRetry`            | `startDeliverySearch` → `beginFanOut` → `commitFanOut` → `claimDelivery` → `sendDelivery` → `sendDelivery`                                                      |
| `graph-no-advisory-lock`             | Lets two blocking requests check and then commit a cycle.                                      | `blockingGraphAcyclic`              | `chooseGraph` → `requestLink` → `checkLink` → `checkLink` → `commitLink` → `commitLink`                                                                         |
| `graph-no-parent-lock`               | Lets two parent requests check and then commit a cycle.                                        | `parentGraphAcyclic`                | `chooseGraph` → `requestLink` → `checkLink` → `checkLink` → `commitLink` → `commitLink`                                                                         |
| `graph-immediate-parent-only`        | Accepts a parent link after overlooking the third entry in its ancestor chain.                 | `linkRefusalsMatchGraph`            | `chooseGraph` → `requestLink` → `checkLink` → `commitLink` → `checkLink`                                                                                        |
| `graph-wrong-parent`                 | Commits a parent response that returns the old parent.                                         | `linkWritesMatchRequest`            | `chooseGraph` → `requestLink` → `checkLink` → `commitLink`                                                                                                      |
| `graph-wrong-created`                | Returns `created: false` for a new dependency and omits the requested insert.                  | `linkWritesMatchRequest`            | `chooseGraph` → `requestLink` → `checkLink` → `commitLink`                                                                                                      |
| `graph-omit-task-from-order`         | Drops a task from the topological order of an acyclic graph with two edges.                    | `topologicalOrderCoversTasks`       | `chooseGraph` → `requestLink` → `checkLink` → `commitLink`                                                                                                      |
| `inbox-unbounded-read`               | Marks a notification read after fan-out publishes it between the view and bulk update.         | `newArrivalsStayUnread`             | `commitNotificationFanOut` → `viewInbox` → `commitNotificationFanOut` → `applyInboxChange`                                                                      |
| `inbox-latest-lookup`                | Resolves the viewed ID to a newer row of the same task published by fan-out and marks it read. | `newArrivalsStayUnread`             | `commitNotificationFanOut` → `viewInbox` → `commitNotificationFanOut` → `resolveNotificationId` → `applyInboxChange`                                            |
| `inbox-no-op-read`                   | Resolves a group read and leaves its unread row unchanged.                                     | `readMatchesView`                   | `commitNotificationFanOut` → `viewInbox` → `resolveNotificationId` → `applyInboxChange`                                                                         |
| `inbox-unbounded-snooze`             | Snoozes a same-task notification published by fan-out after the view.                          | `snoozeMatchesView`                 | `commitNotificationFanOut` → `viewInbox` → `commitNotificationFanOut` → `applyInboxChange`                                                                      |
| `inbox-oldest-view`                  | Sends the oldest shown group ID when a newer group is shown.                                   | `viewUsesNewestShown`               | `commitNotificationFanOut` → `viewInbox`                                                                                                                        |
| `inbox-read-hidden`                  | Marks a completely snoozed group read through a bulk request.                                  | `readAllLeavesSnoozedGroups`        | `commitNotificationFanOut` → `viewInbox` → `resolveNotificationId` → `applyInboxChange` → `viewInbox` → `resolveNotificationId` → `applyInboxChange`            |
| `inbox-omit-badge`                   | Omits an unread group from the badge after fan-out publishes it.                               | `unreadCountMatchesRows`            | `beginNotificationFanOut` → `commitNotificationFanOut`                                                                                                          |
| `inbox-oldest-group`                 | Shows the older of two same-task notification rows after fan-out.                              | `newestNotificationPerTask`         | `beginNotificationFanOut` → `commitNotificationFanOut`                                                                                                          |
| `inbox-show-hidden`                  | Shows a fully snoozed group with Show snoozed off.                                             | `snoozedGroupsFollowAwakeRows`      | `commitNotificationFanOut` → `viewInbox` → `resolveNotificationId` → `applyInboxChange`                                                                         |

## Limits

A pass covers the stated finite bounds and transitions. The models assume the transaction isolation, row locks, lock ordering and statement visibility mirrored from the repository. They model database and HTTP behavior independently because those operations require external state. Integration tests exercise those paths with a database. The check is for safety, with no fairness or eventual-progress assumptions.

## Measured run

| File                                                | Result        | Distinct states | Seconds |
| --------------------------------------------------- | ------------- | --------------: | ------: |
| `handoff.tla.ts`                                    | Pass          |          17,201 |   34.85 |
| `event-log.tla.ts`                                  | Pass          |           1,732 |   13.59 |
| `graph.tla.ts`                                      | Pass          |           2,374 |   24.73 |
| `inbox.tla.ts`                                      | Pass          |           9,204 |   51.81 |
| `mutants/handoff-keep-delegate.tla.ts`              | Rejected (12) |           6,444 |   15.28 |
| `mutants/handoff-wrong-holder.tla.ts`               | Rejected (12) |             750 |    8.03 |
| `mutants/handoff-skip-departure.tla.ts`             | Rejected (12) |           2,512 |   10.00 |
| `mutants/handoff-drop-note.tla.ts`                  | Rejected (12) |             750 |    7.49 |
| `mutants/handoff-wrong-assignment.tla.ts`           | Rejected (12) |             934 |    7.10 |
| `mutants/handoff-drop-embedded-handoff.tla.ts`      | Rejected (12) |             750 |    6.64 |
| `mutants/handoff-wrong-deactivation-message.tla.ts` | Rejected (12) |           2,512 |    9.48 |
| `mutants/event-log-no-head-lock.tla.ts`             | Rejected (12) |             234 |    5.15 |
| `mutants/event-log-poll-full-page-head.tla.ts`      | Rejected (12) |             802 |    9.03 |
| `mutants/event-log-drop-delivery.tla.ts`            | Rejected (12) |              68 |    2.86 |
| `mutants/event-log-scan-predecessor.tla.ts`         | Rejected (12) |             181 |    4.50 |
| `mutants/event-log-stale-record.tla.ts`             | Rejected (12) |              43 |    3.13 |
| `mutants/event-log-no-receipt.tla.ts`               | Rejected (12) |              16 |    2.44 |
| `mutants/event-log-drop-observation.tla.ts`         | Rejected (12) |              10 |    1.61 |
| `mutants/event-log-no-predecessor-header.tla.ts`    | Rejected (12) |               8 |    1.70 |
| `mutants/event-log-failed-stays-claimed.tla.ts`     | Rejected (12) |              14 |    2.14 |
| `mutants/event-log-ignore-failure.tla.ts`           | Rejected (12) |              14 |    2.14 |
| `mutants/event-log-retry-changes-id.tla.ts`         | Rejected (12) |              44 |    2.97 |
| `mutants/event-log-send-twice.tla.ts`               | Rejected (12) |               9 |    1.68 |
| `mutants/graph-no-advisory-lock.tla.ts`             | Rejected (12) |           1,187 |   13.29 |
| `mutants/graph-no-parent-lock.tla.ts`               | Rejected (12) |           1,838 |   18.13 |
| `mutants/graph-immediate-parent-only.tla.ts`        | Rejected (12) |           1,361 |   15.08 |
| `mutants/graph-wrong-parent.tla.ts`                 | Rejected (12) |             461 |    6.99 |
| `mutants/graph-wrong-created.tla.ts`                | Rejected (12) |             239 |    5.97 |
| `mutants/graph-omit-task-from-order.tla.ts`         | Rejected (12) |           1,148 |   10.73 |
| `mutants/inbox-unbounded-read.tla.ts`               | Rejected (12) |           1,102 |   10.15 |
| `mutants/inbox-latest-lookup.tla.ts`                | Rejected (12) |           1,181 |   10.97 |
| `mutants/inbox-no-op-read.tla.ts`                   | Rejected (12) |             247 |    6.66 |
| `mutants/inbox-unbounded-snooze.tla.ts`             | Rejected (12) |           1,593 |   11.13 |
| `mutants/inbox-oldest-view.tla.ts`                  | Rejected (12) |              46 |    5.00 |
| `mutants/inbox-read-hidden.tla.ts`                  | Rejected (12) |           1,129 |    8.98 |
| `mutants/inbox-omit-badge.tla.ts`                   | Rejected (12) |              14 |    2.70 |
| `mutants/inbox-oldest-group.tla.ts`                 | Rejected (12) |              24 |    3.52 |
| `mutants/inbox-show-hidden.tla.ts`                  | Rejected (12) |             206 |    6.12 |

All 38 checks passed in 364.81 seconds of wall time on a run pinned to four cores.
