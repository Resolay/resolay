import type {
  ActorId,
  ChangeTimelineItem,
  TaskDetail,
  TimelineItem,
} from "@resolay/schema";
import { saveChange, unconfirmed } from "./api.ts";

export const isFinished = (task: TaskDetail) =>
  (task.archivedAt ?? task.completedAt ?? task.canceledAt) !== null;

export function handedBack(
  timeline: readonly TimelineItem[],
  task: TaskDetail,
  me: ActorId,
): { item: ChangeTimelineItem; canReturn: boolean } | null {
  if (isFinished(task) || task.holderId !== me) return null;
  let assignee: ActorId | null = null;
  let delegate: ActorId | null = null;
  for (const item of timeline) {
    if (item.kind !== "change") continue;
    const { actorId, createdAt, changes } = item.change;
    const before = delegate ?? assignee;
    if (changes.assigneeId) assignee = changes.assigneeId.to;
    if (changes.delegateId) delegate = changes.delegateId.to;
    if (
      before === me ||
      (delegate ?? assignee) !== me ||
      createdAt !== task.holderSince
    )
      continue;
    const canReturn =
      (actorId === before || (before === null && actorId === assignee)) &&
      changes.delegateId !== undefined;
    if (actorId !== me && (canReturn || item.handoff))
      return { item, canReturn };
  }
  return null;
}

export const holding = (task: TaskDetail) =>
  `${task.holderSince} ${task.assigneeId} ${task.delegateId} ${isFinished(task)}`;

export function handOffOnce(opened: TaskDetail): typeof saveChange {
  let last: { seen: TaskDetail; text: string } | null = null;
  return async (_, change) => {
    const text = JSON.stringify(change);
    const changeOf = (now: TaskDetail) =>
      holding(now) === holding(opened) ? change : null;
    try {
      const again = last?.text === text ? last.seen : opened;
      return await saveChange(again, change, changeOf, (seen) => {
        last = { seen, text };
      });
    } catch (error) {
      if (!unconfirmed(error)) last = null;
      throw error;
    }
  };
}
