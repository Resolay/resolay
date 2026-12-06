import type { ActorId, LabelId, StatusId, TaskChanges } from "@resolay/schema";
import { priorityOf } from "./ui/priority.tsx";

export type Names = {
  actor: (id: ActorId) => string;
  status: (id: StatusId) => string;
  label: (id: LabelId) => string;
};

export function describeChange(changes: TaskChanges, names: Names): string[] {
  const created = changes.title !== undefined && changes.title.from === null;
  const sentences: string[] = created ? ["created the task"] : [];
  if (changes.title && !created) {
    sentences.push(`renamed the task to “${changes.title.to}”`);
  }
  if (changes.description && !created) {
    sentences.push("edited the description");
  }
  if (changes.statusId && !created) {
    const { from, to } = changes.statusId;
    sentences.push(
      from === null
        ? `moved the task to ${names.status(to)}`
        : `moved the task from ${names.status(from)} to ${names.status(to)}`,
    );
  }
  if (changes.priority && !created) {
    const { to } = changes.priority;
    sentences.push(
      to === 0
        ? "removed the priority"
        : `set the priority to ${priorityOf(to).label}`,
    );
  }
  if (changes.assigneeId) {
    const { to } = changes.assigneeId;
    if (to !== null) {
      sentences.push(`assigned the task to ${names.actor(to)}`);
    } else if (!created) {
      sentences.push("removed the assignee");
    }
  }
  if (changes.delegateId) {
    const { to } = changes.delegateId;
    if (to !== null) {
      sentences.push(`delegated the task to ${names.actor(to)}`);
    } else if (!created) {
      sentences.push("handed the task back to the assignee");
    }
  }
  if (changes.parentId && !created) {
    sentences.push(
      changes.parentId.to === null
        ? "removed the parent task"
        : "moved the task under a parent",
    );
  }
  if (changes.labelIds && !created) {
    const before = new Set(changes.labelIds.from ?? []);
    const after = new Set(changes.labelIds.to);
    for (const id of changes.labelIds.to) {
      if (!before.has(id)) sentences.push(`added the label ${names.label(id)}`);
    }
    for (const id of before) {
      if (!after.has(id)) {
        sentences.push(`removed the label ${names.label(id)}`);
      }
    }
  }
  if (changes.dueOn && !created) {
    const { to } = changes.dueOn;
    sentences.push(
      to === null ? "removed the due date" : `set the due date to ${to}`,
    );
  }
  return sentences;
}
