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

export function listActivityTasks(
  db: Database,
  caller: Caller,
  query: schema.ActivityTasksQuery,
  now: () => Date,
) {
  return db.transaction(async (tx) => {
    const current = await callerInSnapshot(tx, caller);
    if (!current) return { problem: "not-found" } as const;
    const { since, joined, view, mode, after } = query;
    const end = now(),
      start = new Date(since);
    const error = spanError(start, end);
    const lastSeq = await headSeq(tx);
    if (after !== undefined && after > lastSeq) {
      const detail = "Use the current event sequence.";
      const errors = [{ in: "query" as const, pointer: "/after", detail }];
      return { problem: "validation", errors } as const;
    }
    if (error && (mode === "report" || start > end)) return error;
    const [oldest] =
      after === undefined
        ? []
        : await tx.select({ seq: min(event.seq) }).from(event);
    const pruned =
      after !== undefined && after + 1 < (oldest?.seq ?? lastSeq + 1);
    const cursor = pruned ? undefined : after;
    const changes =
      mode === "changes"
        ? await changesOf(tx, current, joined, start, end, cursor)
        : null;
    const saved = view && (await readView(tx, current, view, end));
    if (saved?.problem) return { problem: saved.problem } as const;
    const filter = saved?.matching;
    const ids = changes ? [...changes.keys()] : undefined;
    const page = await inReport(tx, current, joined, start, end, filter, ids);
    if (page.rows.length > schema.taskReportLimit) {
      const detail = changes
        ? `More than ${schema.taskReportLimit} tasks changed. Use a later start.`
        : `Report exceeds ${schema.taskReportLimit} rows. Use a saved view or a later start.`;
      const errors = [{ in: "query" as const, pointer: "/since", detail }];
      return { problem: "validation", errors } as const;
    }
    const snapshot = { asOf: end.toISOString(), lastSeq, pruned };
    const result: schema.TaskReport = {
      quietOpen: page.quietOpen,
      ...snapshot,
      ...(saved && { view: { ...saved.shown, name: saved.name } }),
      rows: [],
    };
    const { rows } = page;
    const changed: schema.ChangedTasks = { ...snapshot, rows: [] };
    if (!rows.length) return changes ? changed : result;
    const me = current.actor.id;
    const floor = +end - schema.taskSpanDays * 86400000;
    const history = await spanReader(tx, current);
    const { rows: directory } = await tx.execute<schema.ActivityActor>(sql`
      select id, kind, case when kind = 'system' then 'Resolay' when deactivated_at is null then display_name
        else display_name || ' (suspended)' end as name from actor`);
    const actors = new Map(directory.map((a) => [a.id, a]));
    for (let i = 0; i < rows.length; i += 500) {
      const batch = rows.slice(i, i + 500);
      const needed = batch.filter(
        (r) => !changes || r.finishedAt || (r.isWaiting && r.holderId === me),
      );
      const historyOf = await history(needed.map((r) => r.task.id));
      for (const row of batch) {
        const { createdAt, statusId, holderId, waitingSince: _, ...item } = row;
        const timeline = historyOf(item.task.id);

        const { type } = item.status;
        const outcome = isResolved(type) ? type : "open";
        const at = Date.parse(item.finishedAt ?? "");
        const closes = timeline.entries.filter(
          (e) => e.changes.statusId && Date.parse(e.at) === at,
        );
        const [close] = closes;
        const closer =
          close?.changes.statusId &&
          closes.length === 1 &&
          (close.deleted ||
            timeline.types.get(close.changes.statusId.to) === outcome)
            ? actors.get(close.by.id)
            : null;
        const common = {
          ...item,
          outcome,
          closer: closer ?? null,
          holder: holderId ? (actors.get(holderId) ?? null) : null,
        } as const;
        const change = changes?.get(item.task.id);
        if (!change) {
          result.rows.push({
            ...common,
            ...elapsedTimes(spansOf(row, timeline, start), actors, end),
          });
          continue;
        }
        const { action, snoozed, unreadComments } = change;
        const note = plain(change.note);
        const excerpt = note || plain(change.body);
        const discussion = change.mention ? "mention" : "comment";
        const source = note ? "handoff" : discussion;
        const author = actors.get(note ? change.giver : change.author);
        const actor = actors.get(change.writer);
        if (!actor) throw new Error("Activity entry has no actor");
        let waitingSince: string | undefined;
        if (item.isWaiting && holderId === me && item.holderSince) {
          const since = new Date(Math.max(floor, Date.parse(item.holderSince)));
          const { spans, consistent } = spansOf(row, timeline, since);
          if (consistent && spans.every((s) => s.statusType)) {
            for (const span of spans.reverse()) {
              if (!span.waiting || span.holderId !== me) break;
              waitingSince = span.from;
            }
          }
        }
        const facts = {
          at: new Date(change.at).toISOString(),
          action,
          actor,
          snoozed,
          unreadComments,
          waitingSince,
        };
        changed.rows.push({
          ...common,
          ...facts,
          request: author && excerpt ? { source, author, excerpt } : null,
        });
      }
    }
    if (!changes) return result;
    const rank = (r: (typeof changed.rows)[number]) =>
      r.isWaiting && !r.snoozed && r.holder?.id === me
        ? Date.parse(r.holderSince ?? r.at)
        : Infinity;
    changed.rows.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        b.at.localeCompare(a.at) ||
        b.task.id.localeCompare(a.task.id),
    );
    return changed;
  }, readSnapshot);
}
