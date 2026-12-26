import {
  type TaskChange,
  type TaskSpansQuery,
  taskSpanDays,
} from "@resolay/schema";
import { and, asc, inArray, sql } from "drizzle-orm";
import { spansOf } from "../domain/task-spans.ts";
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
    const { changes, taskId, actorId, createdAt: at, id } = taskChange;
    const ids = page.data.map((task) => task.id);
    const entries = await tx
      .select({
        taskId,
        actorId,
        at,
        changes: sql<TaskChange["changes"]>`${changes} - 'description'`,
        statusType: status.type,
      })
      .from(taskChange)
      .leftJoin(
        status,
        sql`${status.id} = (${changes} #>> '{statusId,to}')::uuid`,
      )
      .where(
        and(
          inArray(taskId, ids),
          sql`${changes} ?| array['statusId', 'assigneeId', 'delegateId']`,
        ),
      )
      .orderBy(asc(taskId), asc(id));
    const histories = Map.groupBy(entries, (entry) => entry.taskId);
    const data = page.data.map((task) => ({
      taskId: task.id,
      spans: spansOf(task, histories.get(task.id) ?? [], start.toISOString()),
    }));
    return { ...page, data };
  }, readSnapshot);
}
