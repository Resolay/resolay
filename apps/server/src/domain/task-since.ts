import type { StatusType, Task } from "@resolay/schema";
import { isResolved } from "./graph.ts";
import type { Writer } from "./tasks.ts";

export type Standing = {
  statusType: StatusType;
  statusSince: string;
  holderSince: string | null;
  awaitsHolder: boolean;
  handedBack: boolean;
};

export type Place = Pick<Task, "statusId" | "holderId"> &
  Pick<Standing, "statusType">;

export function standingAfter(
  before: (Place & Standing) | null,
  { statusId, statusType, holderId }: Place,
  { by, at }: { by: Writer; at: string },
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
    const handedBack = by.kind === "agent" && by.id === before?.holderId;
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
