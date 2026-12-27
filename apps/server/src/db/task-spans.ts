import * as schema from "@resolay/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { isResolved } from "../domain/graph.ts";
import { elapsedTimes, spansOf } from "../domain/task-spans.ts";
import { headSeq } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import { type Database, readSnapshot, type Transaction } from "./client.ts";
import { callerInSnapshot } from "./outcomes.ts";
import { actor, status, task, taskChange } from "./schema.ts";
import { inReport, readTasks, readView, taskPage, visibleTo } from "./tasks.ts";

function spanError(start: Date, now: Date) {
  const age = now.getTime() - start.getTime();
  if (age < 0 || age > schema.taskSpanDays * 86_400_000) {
    const detail = `Use a time in the last ${schema.taskSpanDays} days.`;
    const errors = [{ in: "query" as const, pointer: "/since", detail }];
    return { problem: "validation", errors } as const;
  }
  return null;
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
    const { entriesOf, types } = await history(page.data.map((row) => row.id));
    const data = page.data.map((shown) => ({
      taskId: shown.id,
      spans: spansOf(shown, entriesOf.get(shown.id) ?? [], types, start).spans,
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
    return { entriesOf, types };
  };
}

export function listActivityTasks(
  db: Database,
  caller: Caller,
  { since, joined, view }: schema.ActivityTasksQuery,
  now: () => Date,
) {
  return db.transaction(async (tx) => {
    const current = await callerInSnapshot(tx, caller);
    if (!current) return { problem: "not-found" } as const;
    const end = now(),
      start = new Date(since);
    const error = spanError(start, end);
    if (error) return error;
    const saved = view && (await readView(tx, current, view, end));
    if (saved?.problem) return { problem: saved.problem } as const;
    const filter = saved?.matching;
    const page = await inReport(tx, current, joined, start, end, filter);
    if (page.rows.length > schema.taskReportLimit) {
      const detail = `Report exceeds ${schema.taskReportLimit} rows. Use a saved view or a later start.`;
      const errors = [{ in: "query" as const, pointer: "/since", detail }];
      return { problem: "validation", errors } as const;
    }
    const result: schema.TaskReport = {
      quietOpen: page.quietOpen,
      asOf: end.toISOString(),
      lastSeq: await headSeq(tx),
      pruned: false,
      ...(saved && { view: { ...saved.shown, name: saved.name } }),
      rows: [],
    };
    const { rows } = page;
    if (!rows.length) return result;
    const history = await spanReader(tx, current);
    const { rows: directory } = await tx.execute<schema.ActivityActor>(sql`
      select id, kind, case when kind = 'system' then 'Resolay' when deactivated_at is null then display_name
        else display_name || ' (suspended)' end as name from actor`);
    const actors = new Map(directory.map((a) => [a.id, a]));
    for (let i = 0; i < rows.length; i += 500) {
      const batch = rows.slice(i, i + 500);
      const { entriesOf, types } = await history(batch.map((r) => r.task.id));
      for (const row of batch) {
        const { createdAt, statusId, holderId, ...item } = row;
        const entries = entriesOf.get(item.task.id) ?? [];
        const replay = spansOf(row, entries, types, start);
        const { type } = item.status;
        const outcome = isResolved(type) ? type : "open";
        const at = Date.parse(item.finishedAt ?? "");
        const closes = entries.filter(
          (e) => e.changes.statusId && Date.parse(e.at) === at,
        );
        const [close] = closes;
        const closer =
          close?.changes.statusId &&
          closes.length === 1 &&
          (close.deleted || types.get(close.changes.statusId.to) === outcome)
            ? actors.get(close.by.id)
            : null;
        result.rows.push({
          ...item,
          outcome,
          closer: closer ?? null,
          holder: holderId ? (actors.get(holderId) ?? null) : null,
          ...elapsedTimes(replay, actors, end),
        });
      }
    }
    return result;
  }, readSnapshot);
}
