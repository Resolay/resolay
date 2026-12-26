import type { StatusType, Task, TaskChange, TaskSpan } from "@resolay/schema";
import { type Place, standingAfter, withTimes } from "./task-since.ts";

export type Entry = Pick<TaskChange, "actorId" | "changes"> & {
  at: Date;
  statusType: StatusType | null;
};

const neverReopens = { entered: "canceled", left: "backlog" } as const;

export function spansOf(
  task: Task,
  entries: readonly Entry[],
  since: string,
): TaskSpan[] {
  const starts: Omit<TaskSpan, "to">[] = [];
  let last = null as (Place & ReturnType<typeof standingAfter>) | null;
  let { assigneeId, delegateId } = { assigneeId: null, delegateId: null } as {
    [Field in "assigneeId" | "delegateId"]: Task[Field];
  };
  for (const { actorId: by, at, changes, statusType } of entries) {
    if (changes.assigneeId) assigneeId = changes.assigneeId.to;
    if (changes.delegateId) delegateId = changes.delegateId.to;
    const from = at.toISOString();
    const statusId = changes.statusId?.to ?? last?.statusId ?? task.statusId;
    const holderId = delegateId ?? assigneeId;
    const type = changes.statusId ? statusType : (last?.statusType ?? null);
    const standing = standingAfter(
      last,
      { statusId, holderId, statusType: type ?? neverReopens.entered },
      { by, at: from, pickedStatus: true },
    );
    const moved = last?.statusId !== statusId || last.holderId !== holderId;
    last = {
      ...standing,
      statusId,
      holderId,
      statusType: type ?? neverReopens.left,
    };
    if (!moved) continue;
    const unblocked = { ...task, isBlocked: false, archivedAt: null };
    const waiting = withTimes(unblocked, last).isWaiting ?? false;
    starts.push({ from, statusId, holderId, waiting });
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
