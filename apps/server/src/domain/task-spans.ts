import type { StatusType, Task, TaskChange, TaskSpan } from "@resolay/schema";
import { type Place, standingAfter, withTimes } from "./task-since.ts";

export type Entry = Pick<TaskChange, "id" | "actorId" | "changes"> & {
  at: string;
};

const unblocked = { isBlocked: false, archivedAt: null };
const neverReopens = { entered: "canceled", left: "backlog" } as const;

type Hands = Pick<Task, "assigneeId" | "delegateId">;

export function spansOf(
  task: Task,
  entries: readonly Entry[],
  types: ReadonlyMap<string, StatusType>,
  since: string,
): TaskSpan[] {
  const starts: Omit<TaskSpan, "to">[] = [];
  let last = null as (Place & ReturnType<typeof standingAfter>) | null;
  const held = { assigneeId: null, delegateId: null } as Hands;
  for (const { actorId: by, at, changes } of entries) {
    if (changes.assigneeId) held.assigneeId = changes.assigneeId.to;
    if (changes.delegateId) held.delegateId = changes.delegateId.to;
    const statusId = changes.statusId?.to ?? last?.statusId ?? task.statusId;
    const holderId = held.delegateId ?? held.assigneeId;
    const type = changes.statusId ? types.get(statusId) : last?.statusType;
    const place = { statusId, holderId };
    const standing = standingAfter(
      last,
      { ...place, statusType: type ?? neverReopens.entered },
      { by, at, pickedStatus: true },
    );
    const moved = last?.statusId !== statusId || last.holderId !== holderId;
    last = { ...standing, ...place, statusType: type ?? neverReopens.left };
    if (!moved) continue;
    const from = new Date(at).toISOString();
    const { isWaiting: waiting } = withTimes(unblocked, last);
    starts.push({ from, ...place, waiting });
  }
  const { statusId, holderId, isWaiting: waiting = false } = task;
  const from = starts.pop()?.from ?? task.createdAt;
  return [...starts, { from, statusId, holderId, waiting }].flatMap(
    (span, n, all) => {
      const to = all[n + 1]?.from ?? null;
      const from = span.from > since ? span.from : since;
      return to === null || to > from ? [{ ...span, from, to }] : [];
    },
  );
}
