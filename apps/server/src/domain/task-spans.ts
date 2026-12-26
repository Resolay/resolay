import type { StatusType, Task, TaskChange, TaskSpan } from "@resolay/schema";
import { type Place, standingAfter, withTimes } from "./task-since.ts";

export type Entry = Omit<TaskChange, "createdAt" | "relay"> & { at: string };

const unblocked = { isBlocked: false, archivedAt: null };
const neverReopens = { entered: "canceled", left: "backlog" } as const;

type Hands = Pick<Task, "assigneeId" | "delegateId">;

export function spansOf(
  task: Task,
  entries: readonly Entry[],
  types: ReadonlyMap<string, StatusType>,
  since: Date,
): TaskSpan[] {
  const starts: (Omit<TaskSpan, "from" | "to"> & { from: number })[] = [];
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
    const { isWaiting: waiting } = withTimes(unblocked, last);
    starts.push({ from: Date.parse(at), ...place, waiting });
  }
  const { statusId, holderId, isWaiting: waiting = false } = task;
  const from = starts.pop()?.from ?? Date.parse(task.createdAt);
  const shown = [...starts, { from, statusId, holderId, waiting }].map(
    (span) => {
      const start = new Date(Math.max(span.from, since.getTime()));
      return { ...span, from: start.toISOString() };
    },
  );
  return shown.flatMap((span, n) => {
    const to = shown[n + 1]?.from ?? null;
    return to === span.from ? [] : [{ ...span, to }];
  });
}
