import type {
  ActorId,
  ChangeTimelineItem,
  TaskDetail,
  TimelineItem,
} from "@resolay/schema";
import { idempotencyKey } from "@resolay/sdk";
import { saveChange, unconfirmed } from "./api.ts";

export const isFinished = (task: TaskDetail) =>
  (task.archivedAt ?? task.completedAt ?? task.canceledAt) !== null;

export function handedBack(
  timeline: readonly TimelineItem[],
  task: TaskDetail,
  me: ActorId,
): ChangeTimelineItem | null {
  if (isFinished(task) || task.holderId !== me) return null;
  let assignee: ActorId | null = null;
  let delegate: ActorId | null = null;
  for (const item of timeline) {
    if (item.kind !== "change") continue;
    const { actorId, createdAt, changes } = item.change;
    const before = delegate ?? assignee;
    if (changes.assigneeId) assignee = changes.assigneeId.to;
    if (changes.delegateId) delegate = changes.delegateId.to;
    const toMe = before !== me && (delegate ?? assignee) === me;
    if (toMe && actorId === before && createdAt === task.holderSince)
      return item;
  }
  return null;
}

const holding = (task: TaskDetail) =>
  `${task.holderSince} ${task.assigneeId} ${task.delegateId} ${isFinished(task)}`;

export function handOffOnce(opened?: TaskDetail): typeof saveChange {
  let last: { seen: TaskDetail; text: string; key: string } | null = null;
  return async (seen, change) => {
    const text = JSON.stringify(change);
    const keyOf = (from: TaskDetail) => {
      if (last?.seen !== from || last.text !== text)
        last = { seen: from, text, key: idempotencyKey() };
      return last.key;
    };
    const changeOf = (now: TaskDetail) =>
      opened && holding(now) !== holding(opened) ? null : change;
    try {
      const again = last?.text === text ? last.seen : (opened ?? seen);
      return await saveChange(again, change, changeOf, keyOf);
    } catch (error) {
      if (!unconfirmed(error)) last = null;
      throw error;
    }
  };
}
