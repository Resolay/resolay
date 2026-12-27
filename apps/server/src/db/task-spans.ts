import { type TaskSpansQuery, taskSpanDays } from "@resolay/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { spansOf } from "../domain/task-spans.ts";
import type { Caller } from "../http/caller.ts";
import { type Database, readSnapshot } from "./client.ts";
import { callerInSnapshot } from "./outcomes.ts";
import { actor, status, task, taskChange } from "./schema.ts";
import { readTasks, taskPage, visibleTo } from "./tasks.ts";

export async function listTaskSpans(
  db: Database,
  caller: Caller,
  { since, ids: named, ...query }: TaskSpansQuery,
  now: Date,
) {
  const start = new Date(since);
  const age = now.getTime() - start.getTime();
  if (age < 0 || age > taskSpanDays * 86_400_000) {
    const detail = `Use a time in the last ${taskSpanDays} days.`;
    const errors = [{ in: "query" as const, pointer: "/since", detail }];
    return { problem: "validation", errors } as const;
  }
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
    const { changes, taskId, actorId, createdAt, id } = taskChange;
    const by = { id: actorId, kind: actor.kind };
    const ids = page.data.map((shown) => shown.id);
    const entries = await tx
      .select({ id, taskId, by, at: sql<string>`${createdAt}`, changes })
      .from(taskChange)
      .innerJoin(actor, eq(actor.id, actorId))
      .where(
        and(
          inArray(taskId, ids),
          sql`${changes} ?| array['statusId', 'assigneeId', 'delegateId', 'archivedAt']`,
        ),
      );
    entries.sort((a, b) => (a.id < b.id ? -1 : 1));
    const entriesOf = Map.groupBy(entries, (entry) => entry.taskId);
    const statuses = await tx
      .select({ id: status.id, type: status.type })
      .from(status)
      .where(visibleTo(current, status.projectId));
    const types = new Map(statuses.map((row) => [row.id, row.type]));
    const data = page.data.map((shown) => ({
      taskId: shown.id,
      spans: spansOf(shown, entriesOf.get(shown.id) ?? [], types, start),
    }));
    return { ...page, data };
  }, readSnapshot);
}
