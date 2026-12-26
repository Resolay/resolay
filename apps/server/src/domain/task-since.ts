import type { ActorId, StatusType, Task } from "@resolay/schema";
import { isResolved } from "./graph.ts";

export type Standing = {
  statusType: StatusType;
  statusSince: string;
  holderSince: string | null;
  awaitsHolder: boolean;
};

export type Place = Pick<Task, "statusId" | "holderId"> &
  Pick<Standing, "statusType">;

export function standingAfter(
  before: (Place & Standing) | null,
  { statusId, statusType, holderId }: Place,
  { by, at, pickedStatus }: { by: ActorId; at: string; pickedStatus: boolean },
): Standing {
  const entered = before?.statusId !== statusId;
  const statusSince = before && !entered ? before.statusSince : at;
  if (!holderId) {
    return { statusType, statusSince, holderSince: null, awaitsHolder: false };
  }
  const reopened =
    before && isResolved(before.statusType) && !isResolved(statusType);
  if (before?.holderId !== holderId || reopened) {
    const awaitsHolder = by !== holderId;
    return { statusType, statusSince, holderSince: at, awaitsHolder };
  }
  const actedOn = entered && pickedStatus && by === holderId;
  return {
    statusType,
    statusSince,
    holderSince: before.holderSince,
    awaitsHolder: before.awaitsHolder && !actedOn,
  };
}

export function withTimes<Shown extends Pick<Task, "isBlocked" | "archivedAt">>(
  task: Shown,
  { statusType, statusSince, holderSince, awaitsHolder }: Standing,
) {
  const isPlanned = statusType === "unstarted" || statusType === "started";
  return {
    ...task,
    statusSince,
    holderSince,
    isWaiting:
      awaitsHolder && isPlanned && !task.isBlocked && task.archivedAt === null,
  };
}
