# Formal models

[TLA-ts](https://tla-ts.com) translates TypeScript into TLA+ and checks its reachable states with TLC. This repository pins `tla@0.0.22`.

From the repository root, run the full suite with the version in `.nvmrc`.

```sh
pnpm install --frozen-lockfile
pnpm formal
```

Run the graph model on its own with the checker.

```sh
pnpm exec tla formal/graph.tla.ts -noTE
```

The suite prepares bounded results from the task domain functions in a temporary directory. The standalone graph check uses the decisions written in the model and still calls the real traversal and ordering functions. Use `pnpm formal` to check the current domain decisions as well. The runner fails on an incomplete search, an export or support diagnostic, or a distinct-state count below the file's minimum.

A failing check names an invariant and lists the initial state and the actions leading to the failure. Each numbered state shows values after the action above them. The action arguments identify the requests, tasks, and writers involved. When a mutant trace displays a heap identifier for imported state, follow the action names and arguments to reconstruct the updates.

## Handoff

| Invariant                      | Property                                                                                                                                                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `holderMatchesAssignment`      | The holder is the delegate when present and the assignee otherwise.                                                                                                                                                        |
| `delegateDiffersFromAssignee`  | An assigned task never names its assignee as its delegate.                                                                                                                                                                 |
| `departedDelegateCleared`      | Bob holds no delegation after his departure or deactivation commits.                                                                                                                                                       |
| `assignmentEventsMatchChanges` | A relay emits one `task.updated`, the assignment and delegation events for the fields that changed, and a `comment.created` when a handoff note accompanies it, in that order and with the corresponding actor references. |
| `handoffNoteRequiresChange`    | A handoff note is attached to a relay and its comment event, and attempting to hand back an already cleared delegation returns `handoff-without-change`.                                                                   |
| `patchResultMatchesRequest`    | A patch either produces the requested assignment and delegation after normalization or returns the specified membership or handoff refusal.                                                                                |

The runner evaluates `applyTaskPatch` and `departurePatch` from [domain/tasks.ts](../apps/server/src/domain/tasks.ts) on every modeled assignment, delegation, and target membership combination. It projects the resulting task, refusal, change, note, and event data into the search. That import reaches database setup through `newEvent` in [events/log.ts](../apps/server/src/events/log.ts), which TLA-ts cannot evaluate because it reaches host APIs. The runner executes the real functions before invoking the checker, including schema validation of the event payloads.

`requestPatch` represents locating the task in `updateTask`. `lockPatchMembers` mirrors `handOffTargets` and `lockActiveMembers`, which lock the requested actor's membership with `FOR SHARE` and select the actor only if active. `lockTaskForPatch` models `lockTaskRows` taking `FOR UPDATE`. `commitPatch` reads the last committed assignment under that lock, applies the patch, and publishes the task, change, note, and events together. This follows `loadTask`, `writeTask`, `applyAndSave`, `saveTaskWrite`, and `transactWithEvents`. [db/tasks.ts](../apps/server/src/db/tasks.ts), [events/log.ts](../apps/server/src/events/log.ts)

`beginDeparture` models deleting Bob's project membership on leave or acquiring `FOR UPDATE` on his membership with `lockMembershipsOf` and changing his actor status on deactivation. `commitDeparture` follows `returnDelegatedTasks` and `writeEachTask`. They select tasks whose current delegate is Bob with `FOR UPDATE`, recheck the predicate after waiting, and clear the delegation with a system note. The membership change and any returned task become visible together. [http/routes/projects.ts](../apps/server/src/http/routes/projects.ts), [db/deactivation.ts](../apps/server/src/db/deactivation.ts), [db/locks.ts](../apps/server/src/db/locks.ts), [db/tasks.ts](../apps/server/src/db/tasks.ts)

The model has one task, two eligible people, a system actor, two reusable write transactions, and one possible departure. It includes assignment, delegation, reassignment to the delegate, clearing either field, and handback with a note. The row lock serializes writes to the same task. The model abstracts versions, timestamps and row IDs, and excludes moves, status edits, unrelated events, and optimistic version preconditions. The departure and relay tests exercise these assignment rules with real writes. [task-departures.test.ts](../apps/server/test/task-departures.test.ts), [task-model.test.ts](../apps/server/test/task-model.test.ts)

In a trace, `assignment` uses 0 for empty, 1 for Ada, and 2 for Bob. `pending` holds each connection's request and membership selection. `taskLock` identifies the connection that can publish a patch. `membership` distinguishes a departure holding the membership lock from a committed departure.

## Event log

| Invariant                | Property                                                                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gaplessCommitOrder`     | The committed sequence is exactly 1 through the committed head, in commit-visible order.                                                              |
| `noCommittedEventLost`   | Every event the subscription cursor passed has one durable delivery with the right predecessor, and events above the cursor remain available to scan. |
| `deliveredOnlyWithRetry` | A delivery records at most one acknowledged success, with a possible earlier receipt only after a retryable or unacknowledged attempt.                |

`beginWrite`, `allocateSeq`, `insertEvents`, `commitWrite`, and `rollbackWrite` mirror `transactWithEvents` and `appendEvents`. The singleton head upsert adds the batch length and returns the upper end of the reserved range. The head row stays locked through event insertion and outer commit or rollback. A commit publishes the updated head and its events together, and a rollback releases the range. The schema makes `seq` the event primary key. [events/log.ts](../apps/server/src/events/log.ts), [db/schema.ts](../apps/server/src/db/schema.ts)

`beginFanOut` mirrors the subscription row lock with `FOR UPDATE SKIP LOCKED` in `fanOutSubscription` and its `seq > fanoutSeq ORDER BY seq LIMIT` read. `commitFanOut` models insertion keyed by subscription and event with `ON CONFLICT DO NOTHING`, followed by advancing the subscription cursor in the same transaction. `rollbackFanOut` discards the selection. `claimDelivery` represents the due pending row claim in `claimDue`. `finishDelivery` combines the HTTP outcome in `sendWebhook` with the state update in `record`. A missed acknowledgement may reach the receiver before the retry, and both attempts identify the same event. [events/dispatcher.ts](../apps/server/src/events/dispatcher.ts), [db/schema.ts](../apps/server/src/db/schema.ts)

The checker uses a transaction and delivery model because these functions require a database or HTTP receiver. The bounds are two writers with one batch of one or two events each, a scan batch of two, one enabled subscription matching every event, and one retryable or unacknowledged attempt across the run. Delivery outcomes can complete in any order. The model covers cursor safety and durable delivery eligibility. It excludes delivery timing, lease expiry, retry exhaustion, disabling, replay, visibility filters, and retention. The public ordering and retry rules are in [Events and webhooks](../docs/webhooks.md), and the polling and rollback tests check the corresponding committed sequence. [event-log.test.ts](../apps/server/test/event-log.test.ts), [webhooks.test.ts](../apps/server/test/webhooks.test.ts)

In a trace, `writes` holds each writer's phase and private last sequence. `committed` records the order events became visible. `selected` holds the current scan, `fanoutSeq` the durable cursor, and `deliveries` the owned queue and attempt counts. `retriedSeq` identifies the event eligible for a second attempt.

## Graph

| Invariant                     | Property                                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `blockingGraphAcyclic`        | No task can reach itself via blocking edges.                                                                            |
| `parentGraphAcyclic`          | No task appears in its own ancestor chain.                                                                              |
| `linkRefusalsMatchGraph`      | A request is accepted or refused consistently with self-link, duplicate-link, and cycle rules at the time of its check. |
| `topologicalOrderCoversTasks` | For each acyclic graph, the order contains every task exactly once and puts each edge's source before its destination.  |

The model imports `pathAlong` and `topologicalOrder` directly from [domain/graph.ts](../apps/server/src/domain/graph.ts). An independent traversal supplies the acyclicity and refusal oracle. The suite evaluates the self-link, existing edge, cycle, and new edge decisions of `addDependency` and the clear, cyclic, and valid parent cases of `applyTaskPatch` before the search. These functions share the database import described under [Handoff](#handoff). [domain/dependencies.ts](../apps/server/src/domain/dependencies.ts), [domain/tasks.ts](../apps/server/src/domain/tasks.ts)

`requestLink` mirrors locating the accessible tasks in `locatePair` or `updateTask`. `checkLink` acquires the transaction advisory lock from `lockTaskGraph` and evaluates the current committed graph. For dependencies it mirrors `loadPair` and the recursive reachability query in `cycleThrough`. For parents it follows `withParent`, `lockTaskRows`, `graphContext`, and `lineOf`, which reads the proposed parent's ancestor chain under the graph lock and task row lock. `commitLink` models the edge insert in `linkTasks` or parent field update in `saveTaskWrite`, then releases the advisory lock at transaction end. A concurrent request may locate its tasks while a different connection owns the lock. [db/dependencies.ts](../apps/server/src/db/dependencies.ts), [db/tasks.ts](../apps/server/src/db/tasks.ts), [db/locks.ts](../apps/server/src/db/locks.ts)

There are three tasks, two connections with one request each, and either an empty graph or a single existing edge. The connections are interchangeable, so the first submits first. Either can check or commit first when its locks permit. The search includes two- and three-task cycles, duplicate requests, and parent clearing and replacement. It models a single graph kind per initial choice. Link removal, status transitions, unblocked events, hidden paths, graph pagination, and contention on history rows are outside the bounds. `graphAround` calls `topologicalOrder` on selected tasks and edges for blocking graph reads. [db/graph.ts](../apps/server/src/db/graph.ts), [task-dependencies.test.ts](../apps/server/test/task-dependencies.test.ts), [task-tree.test.ts](../apps/server/test/task-tree.test.ts), [task-graph-concurrency.test.ts](../apps/server/test/task-graph-concurrency.test.ts)

In a trace, `kind` identifies the graph. `links` stores each task's outgoing edges, which point from blocker to blocked or child to parent. `pending` distinguishes located, checked, and finished requests. A checked request owns the graph lock until its transaction ends.

## Inbox

| Invariant                      | Property                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `newArrivalsStayUnread`        | A read statement cannot set `read_at` on a notification above the sequence captured by the earlier view.                    |
| `readAllLeavesSnoozedGroups`   | The bulk statement leaves groups that are entirely snoozed at its statement snapshot untouched.                             |
| `unreadCountMatchesRows`       | The badge agrees with the number of displayed unread rows, one per task with at least one awake unread notification.        |
| `newestNotificationPerTask`    | Every task's group uses its highest event sequence and groups sort newest first.                                            |
| `snoozedGroupsFollowAwakeRows` | A group is hidden by default while all of its rows are snoozed, and its unread flag uses the awake rows once any row wakes. |

The model imports `newestShownId` and `unreadBadgeOf` from [apps/web/src/inbox.ts](../apps/web/src/inbox.ts). The screen sends the selected notification ID for a group change or the newest shown ID for read-all. The badge uses the unread-only inbox results, which group notification rows by task. [screens/inbox.tsx](../apps/web/src/screens/inbox.tsx), [api.ts](../apps/web/src/api.ts)

`appendEvent` makes an event visible to the fan-out worker. `beginNotificationFanOut` models `fanOutNotifications` taking its singleton `FOR UPDATE SKIP LOCKED` and `fanOutEventsAfter` selecting events above its cursor in sequence order. `commitNotificationFanOut` publishes the eligible rows and cursor together. The insert takes task key-share locks and uses the unique recipient and event key with `ON CONFLICT DO NOTHING`. New activity inserts a row with null read and snooze timestamps. [events/inbox.ts](../apps/server/src/events/inbox.ts), [db/tasks.ts](../apps/server/src/db/tasks.ts), [db/schema.ts](../apps/server/src/db/schema.ts)

`viewInbox` captures the ID, `resolveNotificationId` follows the route's await for `namedNotification` or `ownNotificationSeq`, and `applyInboxChange` models the later SQL statement. `updateGroup` scopes changes to the task and `event_seq <=` the captured sequence. `readAllUpTo` scopes unread changes to that sequence and to groups with an awake row at statement time. Both use `updateInIdOrder`, which selects the target rows with `FOR UPDATE` ordered by ID, then updates them in the same statement. The model's `inboxGroups` mirrors the SQL grouping, unread predicate, and newest-row sort. Snoozing a freshly selected group uses the `updateGroup` predicate. `expireSnoozes` models `awake` becoming true when its deadline reaches `statement_timestamp()`. [http/routes/notifications.ts](../apps/server/src/http/routes/notifications.ts), [db/notifications.ts](../apps/server/src/db/notifications.ts)

There is one person, two readable tasks, up to three events, one pending group or bulk change, and one snooze with an abstract expiration. The first event is for Alpha because the task names are interchangeable. Later events can arrive for either task before the view, between the view and ID lookup, or between lookup and update. A new awake row can show a previously hidden group while its older rows stay snoozed. Mark-all may then mark its older rows through the requested boundary. The model excludes pagination, access changes, archiving, retention, the inbox cap, notification preferences, delivery channels, and multiple simultaneous inbox requests. The notification tests cover the stale ID and snooze cases. [notifications.test.ts](../apps/server/test/notifications.test.ts)

In a trace, `events` holds committed activities, `fanoutThrough` holds the selected event boundary, and `rows` holds the published notification state. `request` holds the viewed notification ID and the resolved `through` sequence. `readAfterBoundary` and `readHiddenGroup` record whether a read crossed either limit.

## Mutants

The mutants reuse the same actions and invariants with one changed step. The runner requires each one to exit with status 12 and name its expected invariant. This checks that each search reaches a concrete failing sequence.

| Mutant                   | Change and counterexample                                                                                   | Expected invariant            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `handoff-keep-delegate`  | A task is delegated, then reassigned to its delegate while the delegate is retained.                        | `delegateDiffersFromAssignee` |
| `event-log-no-head-lock` | Two writers reserve separate ranges and the later range commits while the earlier one is still uncommitted. | `gaplessCommitOrder`          |
| `graph-no-advisory-lock` | Two opposite blocking links both pass their checks against the same graph, then both commit.                | `blockingGraphAcyclic`        |
| `inbox-unbounded-read`   | A read-all request uses an older view after fan-out publishes a new notification and marks it read too.     | `newArrivalsStayUnread`       |

## Limits

A pass covers only the modeled inputs, bounds, and transitions. The models assume the database isolation, transaction visibility, row rechecks, and locks described by the mirrored SQL. The search checks safety with no eventual-progress assumption. Action guards bound the search. Integration tests exercise the SQL against a live database and cover API, delivery, and retention paths beyond these models.

## Measured run

| File                                    | Result               | Distinct states | Seconds |
| --------------------------------------- | -------------------- | --------------: | ------: |
| `handoff.tla.ts`                        | Passed               |          11,581 |   50.37 |
| `event-log.tla.ts`                      | Passed               |           2,058 |   26.21 |
| `graph.tla.ts`                          | Passed               |           2,374 |   21.67 |
| `inbox.tla.ts`                          | Passed               |           5,166 |   70.80 |
| `mutants/handoff-keep-delegate.tla.ts`  | Rejected as expected |           4,337 |   18.27 |
| `mutants/event-log-no-head-lock.tla.ts` | Rejected as expected |              99 |    3.45 |
| `mutants/graph-no-advisory-lock.tla.ts` | Rejected as expected |           2,550 |   28.53 |
| `mutants/inbox-unbounded-read.tla.ts`   | Rejected as expected |           1,099 |   22.21 |

All eight checks passed in 243.43 seconds of wall time.
