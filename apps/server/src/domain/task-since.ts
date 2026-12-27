import type { StatusType, Task, TaskChanges } from "@resolay/schema";
import { isResolved } from "./graph.ts";
import type { Writer } from "./tasks.ts";

export type Standing = {
  statusType: StatusType;
  statusSince: string;
  holderSince: string | null;
  awaitsHolder: boolean;
  handedBack: boolean;
};

export type Write = { by: Writer; at: string; changes: TaskChanges };

export type Place = Pick<Task, "statusId" | "holderId"> &
  Pick<Standing, "statusType">;

export function standingAfter(
  before: (Place & Standing) | null,
  { statusId, statusType, holderId }: Place,
  { by, at, changes }: Write,
  pickedStatus = true,
): Standing {
  const entered = before?.statusId !== statusId;
  const statusSince = before && !entered ? before.statusSince : at;
  if (!holderId) {
    const none = { holderSince: null, awaitsHolder: false, handedBack: false };
    return { statusType, statusSince, ...none };
  }
  const reopened =
    before && isResolved(before.statusType) && !isResolved(statusType);
  if (before?.holderId !== holderId || reopened) {
    const gaveUp = [changes.assigneeId?.from, changes.delegateId?.from];
    const handedBack = by.kind === "agent" && gaveUp.includes(by.id);
    const given = { awaitsHolder: by.id !== holderId, handedBack };
    return { statusType, statusSince, holderSince: at, ...given };
  }
  const actedOn = entered && pickedStatus && by.id === holderId;
  return {
    statusType,
    statusSince,
    holderSince: before.holderSince,
    awaitsHolder: before.awaitsHolder && !actedOn,
    handedBack: before.handedBack,
  };
}

export function withTimes<Shown extends Pick<Task, "isBlocked" | "archivedAt">>(
  task: Shown,
  { statusType, awaitsHolder, handedBack, ...since }: Standing,
) {
  const isPlanned = statusType === "unstarted" || statusType === "started";
  const isDue = isPlanned || (handedBack && !isResolved(statusType));
  return {
    ...task,
    ...since,
    isWaiting:
      awaitsHolder && isDue && !task.isBlocked && task.archivedAt === null,
  };
}
