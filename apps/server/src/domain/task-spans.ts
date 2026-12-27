import type { StatusType, Task, TaskChanges, TaskSpan } from "@resolay/schema";
import { type Place, standingAfter, withTimes } from "./task-since.ts";
import type { Writer } from "./tasks.ts";

const neverReopens = { entered: "canceled", left: "backlog" } as const;

type Kept = Pick<Task, "assigneeId" | "delegateId" | "archivedAt">;

export function spansOf(
  task: Task,
  entries: readonly { by: Writer; at: string; changes: TaskChanges }[],
  types: ReadonlyMap<string, StatusType>,
  since: Date,
): TaskSpan[] {
  const starts: (Omit<TaskSpan, "from" | "to" | "statusType"> & {
    from: number;
  })[] = [];
  let last = null as (Place & ReturnType<typeof standingAfter>) | null;
  const kept = { assigneeId: null, delegateId: null, archivedAt: null } as Kept;
  for (const { by, at, changes } of entries) {
    if (changes.assigneeId) kept.assigneeId = changes.assigneeId.to;
    if (changes.delegateId) kept.delegateId = changes.delegateId.to;
    if (changes.archivedAt) kept.archivedAt = changes.archivedAt.to;
    const statusId = changes.statusId?.to ?? last?.statusId ?? task.statusId;
    const holderId = kept.delegateId ?? kept.assigneeId;
    const type = changes.statusId ? types.get(statusId) : last?.statusType;
    const place = { statusId, holderId };
    const standing = standingAfter(
      last,
      { ...place, statusType: type ?? neverReopens.entered },
      { by, at },
    );
    last = { ...standing, ...place, statusType: type ?? neverReopens.left };
    const unblocked = { isBlocked: false, archivedAt: kept.archivedAt };
    const waiting = types.has(statusId) && withTimes(unblocked, last).isWaiting;
    const open = starts.at(-1);
    const moved = open?.statusId !== statusId || open.holderId !== holderId;
    if (!moved && open.waiting === waiting) continue;
    starts.push({ from: Date.parse(at), ...place, waiting });
  }
  const { statusId, holderId, isWaiting: waiting = false } = task;
  const latest = starts.pop()?.from ?? Date.parse(task.createdAt);
  const from = task.waitingSince ? Date.parse(task.waitingSince) : latest;
  const shown = [...starts, { from, statusId, holderId, waiting }].map(
    (span) => {
      const start = new Date(Math.max(span.from, since.getTime()));
      const statusType = types.get(span.statusId) ?? null;
      return { ...span, statusType, from: start.toISOString() };
    },
  );
  return shown.flatMap((span, n) => {
    const to = shown[n + 1]?.from ?? null;
    return to === span.from ? [] : [{ ...span, to }];
  });
}
