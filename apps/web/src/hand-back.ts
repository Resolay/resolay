import type {
  ActorId,
  ChangeTimelineItem,
  CommentId,
  DiscussionComment,
  TaskDetail,
  TimelineItem,
  UpdateTask,
} from "@resolay/schema";
import { type SentChange, saveChange, unconfirmed } from "./api.ts";

type Held = Pick<TaskDetail, "holderId" | "holderSince">;

export function handedBack(
  timeline: readonly TimelineItem[],
  { holderId, holderSince }: Held,
  me: ActorId,
): ChangeTimelineItem | null {
  let assignee: ActorId | null = null;
  let delegate: ActorId | null = null;
  for (const item of timeline) {
    if (item.kind !== "change") continue;
    const { actorId, createdAt, changes } = item.change;
    const before = delegate ?? assignee;
    if (changes.assigneeId) assignee = changes.assigneeId.to;
    if (changes.delegateId) delegate = changes.delegateId.to;
    const cameToMe = before !== me && (delegate ?? assignee) === me;
    if (cameToMe && holderId === me && createdAt === holderSince)
      return actorId === before ? item : null;
  }
  return null;
}

export function openQuestion(
  timeline: readonly TimelineItem[],
  { holderId, holderSince }: Held,
  me: ActorId,
  mentionsMe: (markdown: string) => boolean,
): DiscussionComment | null {
  const threads = new Map<CommentId, CommentId>();
  let open: DiscussionComment[] = [];
  for (const item of timeline) {
    if (item.kind === "change") {
      const { actorId, createdAt } = item.change;
      if (actorId === me && createdAt === holderSince) open = [];
      continue;
    }
    const { id, parentId, authorId, body } = item.comment;
    const thread = parentId ? (threads.get(parentId) ?? parentId) : id;
    threads.set(id, thread);
    if (authorId === me)
      open = open.filter((each) => parentId && threads.get(each.id) !== thread);
    else if (authorId === holderId && mentionsMe(body)) open.push(item.comment);
  }
  return open[0] ?? null;
}

const holding = ({ holderSince, assigneeId, delegateId }: TaskDetail) =>
  JSON.stringify([holderSince, assigneeId, delegateId]);

export function handOffOnce(opened?: TaskDetail): typeof saveChange {
  let last: SentChange | null = null;
  const moved = (now: TaskDetail) =>
    opened !== undefined && holding(now) !== holding(opened);
  return async (seen, change) => {
    const same = JSON.stringify(last?.change) === JSON.stringify(change);
    const again = same ? last : null;
    if (!again && moved(seen))
      throw new Error(
        `Someone changed who has ${seen.identifier} while you were writing, so it was not given back. Your note is kept.`,
      );
    const changeOf = (latest: TaskDetail): UpdateTask | null =>
      moved(latest) ? null : change;
    const onSend = (sent: SentChange) => {
      last = sent;
    };
    try {
      const from = again?.seen ?? seen;
      return await saveChange(from, change, changeOf, again?.key, onSend);
    } catch (error) {
      if (!unconfirmed(error)) last = null;
      throw error;
    }
  };
}
