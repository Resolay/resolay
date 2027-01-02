import * as schema from "@resolay/schema";
import { and, eq, inArray, min, sql } from "drizzle-orm";
import { lineExcerpt } from "../domain/excerpt.ts";
import { isResolved } from "../domain/graph.ts";
import { elapsedTimes, spansOf } from "../domain/task-spans.ts";
import { headSeq } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import { changesOf } from "./activity-changes.ts";
import { type Database, readSnapshot, type Transaction } from "./client.ts";
import { callerInSnapshot } from "./outcomes.ts";
import { actor, event, status, task, taskChange } from "./schema.ts";
import {
  inReport,
  lastBlockerFinish,
  readTasks,
  readView,
  taskPage,
  visibleTo,
} from "./tasks.ts";

const plain = (text: string | null) =>
  text && lineExcerpt(text, { length: 120, firstLine: true });

function queryError(pointer: string, detail: string) {
  const errors = [{ in: "query" as const, pointer, detail }];
  return { problem: "validation", errors } as const;
}

function spanError(start: Date, now: Date) {
  const age = now.getTime() - start.getTime();
  if (age >= 0 && age <= schema.taskSpanDays * 86_400_000) return null;
  const detail = `Use a time in the last ${schema.taskSpanDays} days.`;
  return queryError("/since", detail);
}

export async function listTaskSpans(
  db: Database,
  caller: Caller,
  { since, ids: named, ...query }: schema.TaskSpansQuery,
  now: Date,
) {
  const start = new Date(since);
  const error = spanError(start, now);
  if (error) return error;
  return db.transaction(async (tx) => {
    const current = await callerInSnapshot(tx, caller);
    if (!current) return { problem: "not-found" } as const;
    const page = named
      ? {
          data: await readTasks(tx, current, inArray(task.id, named)),
          nextCursor: null,
        }
      : await taskPage(tx, current, query, now);
    if ("problem" in page) return page;
    const history = await spanReader(tx, current);
    const historyOf = await history(page.data.map((row) => row.id));
    const data = page.data.map((shown) => ({
      taskId: shown.id,
      spans: spansOf(shown, historyOf(shown.id), start).spans,
    }));
    return { ...page, data };
  }, readSnapshot);
}

async function spanReader(tx: Transaction, current: Caller) {
  const statuses = await tx
    .select({ id: status.id, type: status.type })
    .from(status)
    .where(visibleTo(current, status.projectId));
  const types = new Map(statuses.map((row) => [row.id, row.type]));
  return async (ids: schema.TaskId[]) => {
    const { changes, taskId, actorId, createdAt, id } = taskChange;
    const by = { id: actorId, kind: actor.kind };
    const fields = sql<schema.TaskChanges>`jsonb_build_object('statusId', ${changes}->'statusId', 'assigneeId', ${changes}->'assigneeId', 'delegateId', ${changes}->'delegateId', 'archivedAt', ${changes}->'archivedAt')`;
    const at = sql<string>`${createdAt}`;
    const deleted = sql<
      boolean | null
    >`(${changes} #>> '{statusId,to}') not in (select id::text from status)`;
    const entries = await tx
      .select({ taskId, by, at, changes: fields, deleted })
      .from(taskChange)
      .innerJoin(actor, eq(actor.id, actorId))
      .where(
        and(
          inArray(taskId, ids),
          sql`${changes} ?| array['statusId', 'assigneeId', 'delegateId', 'archivedAt']`,
        ),
      )
      .orderBy(taskId, id);
    const entriesOf = Map.groupBy(entries, (entry) => entry.taskId);
    const blockerFinish = lastBlockerFinish.mapWith(task.statusSince);
    const blockers = await tx
      .select({ id: task.id, finish: blockerFinish })
      .from(task)
      .where(inArray(task.id, ids));
    const finishes = new Map(blockers.map(({ id, finish }) => [id, finish]));
    return (id: schema.TaskId) => ({
      entries: entriesOf.get(id) ?? [],
      types,
      blockerFinished: finishes.get(id),
    });
  };
}

type ReportItem = Awaited<ReturnType<typeof inReport>>["rows"][number];
type ReadHistory = Awaited<ReturnType<typeof spanReader>>;
type History = ReturnType<Awaited<ReturnType<ReadHistory>>>;
type Actors = ReadonlyMap<string, schema.ActivityActor>;
type Change = ReturnType<Awaited<ReturnType<typeof changesOf>>["get"]>;
type ChangedRow = schema.ChangedTasks["rows"][number];

export function listActivityTasks(
  db: Database,
  caller: Caller,
  query: schema.ActivityTasksQuery,
  now: () => Date,
) {
  return db.transaction(async (tx) => {
    const current = await callerInSnapshot(tx, caller);
    if (!current) return { problem: "not-found" } as const;
    return activityTasks(tx, current, query, now());
  }, readSnapshot);
}

async function activityTasks(
  tx: Transaction,
  current: Caller,
  query: schema.ActivityTasksQuery,
  end: Date,
) {
  const { joined, view, mode, after, includeQuiet = false } = query;
  const start = new Date(query.since);
  const lastSeq = await headSeq(tx);
  if (after !== undefined && after > lastSeq)
    return queryError("/after", "Use the current event sequence.");
  const error = spanError(start, end);
  if (error && (mode === "report" || start > end)) return error;
  const cursor = await keptCursor(tx, lastSeq, after);
  const changes =
    mode === "changes"
      ? await changesOf(tx, current, joined, start, end, cursor)
      : undefined;
  const saved = view && (await readView(tx, current, view, end));
  if (saved?.problem) return { problem: saved.problem } as const;
  const { rows: items, quietOpen } = await inReport(
    tx,
    current,
    joined,
    start,
    end,
    includeQuiet,
    saved?.matching,
    changes && [...changes.keys()],
  );
  const detail = changes
    ? `More than ${schema.taskReportLimit} tasks changed. Use a later start.`
    : `Report exceeds ${schema.taskReportLimit} rows. Use a saved view or a later start.`;
  if (items.length > schema.taskReportLimit)
    return queryError("/since", detail);
  const pruned = cursor !== after;
  const snapshot = { asOf: end.toISOString(), lastSeq, pruned };
  if (changes) {
    const me = current.actor.id;
    const rows = await rowsOf(tx, current, items, false, (item, _, actors) => ({
      ...changeFacts(changes.get(item.task.id), actors),
      waitingSince: (item.holderId === me && item.waitingSince) || undefined,
    }));
    const changed: ChangedRow[] = rows.sort(byTurn);
    return { ...snapshot, rows: changed };
  }
  const rows = await rowsOf(tx, current, items, true, (item, past, actors) => ({
    ...elapsedTimes(spansOf(item, past, start), actors, end),
    totalOpenMs: elapsedTimes(spansOf(item, past), actors, end).openMs,
  }));
  const shown = saved && { view: { ...saved.shown, name: saved.name } };
  return { quietOpen, ...snapshot, ...shown, rows };
}

async function keptCursor(tx: Transaction, lastSeq: number, after?: number) {
  if (after === undefined) return after;
  const [oldest] = await tx.select({ seq: min(event.seq) }).from(event);
  return after + 1 < (oldest?.seq ?? lastSeq + 1) ? undefined : after;
}

async function rowsOf<Facts>(
  tx: Transaction,
  current: Caller,
  items: ReportItem[],
  readsOpen: boolean,
  factsOf: (item: ReportItem, past: History, actors: Actors) => Facts,
) {
  if (!items.length) return [];
  const readHistory = await spanReader(tx, current);
  const { rows: directory } = await tx.execute<schema.ActivityActor>(sql`
    select id, kind, case when kind = 'system' then 'Resolay' when deactivated_at is null then display_name
      else display_name || ' (suspended)' end as name from actor`);
  const actors = new Map(directory.map((a) => [a.id, a]));
  const rows = [];
  for (let i = 0; i < items.length; i += 500) {
    const batch = items.slice(i, i + 500);
    const needed = batch.filter((item) => readsOpen || item.finishedAt);
    const historyOf = await readHistory(needed.map((item) => item.task.id));
    for (const item of batch) {
      const past = historyOf(item.task.id);
      const facts = factsOf(item, past, actors);
      rows.push({ ...summaryOf(item, past, actors), ...facts });
    }
  }
  return rows;
}

function summaryOf(row: ReportItem, past: History, actors: Actors) {
  const { createdAt, statusId, holderId, waitingSince, ...item } = row;
  const { type } = item.status;
  const outcome = isResolved(type) ? type : "open";
  const finish = Date.parse(item.finishedAt ?? "");
  const [close, other] = past.entries.filter(
    (e) => e.changes.statusId && Date.parse(e.at) === finish,
  );
  const closedTo = close?.changes.statusId?.to;
  const closes =
    closedTo &&
    !other &&
    (close.deleted || past.types.get(closedTo) === outcome);
  return {
    ...item,
    outcome,
    closer: (closes && actors.get(close.by.id)) || null,
    holder: (holderId && actors.get(holderId)) || null,
  } as const;
}

function changeFacts(change: Change, actors: Actors) {
  const actor = change && actors.get(change.writer);
  if (!actor) throw new Error("Activity entry has no actor");
  const { action, snoozed, unreadComments } = change;
  const note = plain(change.note);
  const excerpt = note || plain(change.body);
  const discussion = change.mention ? "mention" : "comment";
  const source = note ? "handoff" : discussion;
  const author = actors.get(note ? change.giver : change.author);
  return {
    at: new Date(change.at).toISOString(),
    action,
    actor,
    snoozed,
    unreadComments,
    request: author && excerpt ? { source, author, excerpt } : null,
  } satisfies Partial<ChangedRow>;
}

const awake = (row: ChangedRow) => (row.snoozed ? undefined : row.waitingSince);

function byTurn(a: ChangedRow, b: ChangedRow) {
  const [first, second] = [a, b].map(awake);
  if (first && second)
    return first.localeCompare(second) || a.task.id.localeCompare(b.task.id);
  if (first || second) return first ? -1 : 1;
  return b.at.localeCompare(a.at) || b.task.id.localeCompare(a.task.id);
}
