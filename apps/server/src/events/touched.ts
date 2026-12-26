import type { EventsPage, TaskId } from "@resolay/schema";
import { and, inArray, or, type SQL, sql } from "drizzle-orm";
import type { Transaction } from "../db/client.ts";
import { visitsPublicTeams } from "../db/projects.ts";
import { dependency, event, task } from "../db/schema.ts";
import { readableBy } from "../db/tasks.ts";
import type { Caller } from "../http/caller.ts";

const listChanges = [
  "task.created",
  "task.archived",
  "task.restored",
  "priority",
];

export async function touchedBy(
  tx: Transaction,
  caller: Caller,
  asked: SQL | undefined,
  written: number,
): Promise<Pick<EventsPage, "teamIds" | "taskIds">> {
  const events = await tx
    .select({
      id: sql<TaskId | null>`${event.taskId}`,
      blockerId: sql<TaskId | null>`${event.data}->'object'->>'blockerId'`,
      changes: sql<
        string[]
      >`array(select jsonb_object_keys(coalesce(${event.data}->'previous', '{}') || coalesce(${event.data}->'change'->'changes', '{}'))) || ${event.type}`,
    })
    .from(event)
    .where(asked);
  const own = events.flatMap(({ id }) => id ?? []);
  const ids = own.concat(events.flatMap(({ blockerId }) => blockerId ?? []));
  const changes = new Set(events.flatMap((each) => each.changes));
  const elsewhere = changes.has("projectId") || changes.has("parentId");
  if (own.length !== written || elsewhere) return {};
  const reader = { ...caller, visits: await visitsPublicTeams(tx, caller) };
  const parents = sql`select child.parent_id from ${task} as child where ${inArray(sql`child.id`, ids)}`;
  const blocked = sql`select ${dependency.blockedId} from ${dependency} where ${inArray(dependency.blockerId, ids)}`;
  const touched = await tx
    .select({ id: task.id, teamId: task.projectId })
    .from(task)
    .where(
      and(
        readableBy(reader),
        or(
          inArray(task.id, ids),
          sql`${task.id} in (${parents} union ${blocked})`,
        ),
      ),
    );
  const teamIds = [...new Set(touched.map(({ teamId }) => teamId))];
  if (listChanges.some((change) => changes.has(change))) return { teamIds };
  return { teamIds, taskIds: touched.map(({ id }) => id) };
}
