import { type TaskSpansQuery, taskSpanDays } from "@resolay/schema";
import { and, inArray, sql } from "drizzle-orm";
import { type Entry, spansOf } from "../domain/task-spans.ts";
import type { Caller } from "../http/caller.ts";
import { type Database, readSnapshot } from "./client.ts";
import { callerInSnapshot } from "./outcomes.ts";
import { status, taskChange } from "./schema.ts";
import { taskPage } from "./tasks.ts";

export async function listTaskSpans(
  db: Database,
  caller: Caller,
  { since, ...query }: TaskSpansQuery,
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
    const page = await taskPage(tx, current, query, now);
    if ("problem" in page) return page;
    const { changes, taskId, actorId, createdAt, id } = taskChange;
    const ids = page.data.map((task) => task.id);
    const entry = sql`'{"id":"' || ${id} || '","actorId":"' || ${actorId} || '","at":' || to_json(${createdAt}) || ',"changes":' || ${changes} || '}'`;
    const histories = await tx
      .select({
        taskId,
        json: sql<string>`'[' || string_agg(${entry}, ',') || ']'`,
      })
      .from(taskChange)
      .where(
        and(
          inArray(taskId, ids),
          sql`${changes} ?| array['statusId', 'assigneeId', 'delegateId']`,
        ),
      )
      .groupBy(taskId);
    const statuses = await tx
      .select({ id: status.id, type: status.type })
      .from(status);
    const types = new Map(statuses.map((row) => [row.id, row.type]));
    const jsonOf = new Map(histories.map((row) => [row.taskId, row.json]));
    const from = start.toISOString();
    const data = page.data.map((task) => {
      const entries: Entry[] = JSON.parse(jsonOf.get(task.id) ?? "[]");
      entries.sort((a, b) => (a.id < b.id ? -1 : 1));
      return { taskId: task.id, spans: spansOf(task, entries, types, from) };
    });
    return { ...page, data };
  }, readSnapshot);
}
