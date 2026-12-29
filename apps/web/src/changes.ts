import type {
  ActorId,
  LabelId,
  OutcomeId,
  StatusId,
  TaskChanges,
  TaskId,
} from "@resolay/schema";
import { pullRequestUrlPattern } from "@resolay/schema";
import { priorityOf } from "./ui/priority.tsx";

export type Names = {
  actorId?: ActorId;
  actor: (id: ActorId, missing?: string) => string;
  status: (id: StatusId) => string;
  label: (id: LabelId) => string;
  task: (id: TaskId) => string | undefined;
  outcome: (id: OutcomeId) => string | undefined;
};

type ListChange<Id> = { from: Id[] | null; to: Id[] } | undefined;

function listDifference<Id>(change: ListChange<Id>) {
  const before = new Set(change?.from ?? []);
  const after = new Set(change?.to ?? []);
  return {
    added: [...after].filter((id) => !before.has(id)),
    removed: [...before].filter((id) => !after.has(id)),
  };
}

const stageReasons = {
  draft: "is a draft",
  opened: "is open",
  review: "is in review",
  merged: "was merged",
};

function pullRequestName(url: string | null): string {
  const [, owner, name, number] = pullRequestUrlPattern.exec(url ?? "") ?? [];
  return owner ? `${owner}/${name}#${number}` : "a pull request";
}

const movedByPullRequest = ({ statusId, pullRequest }: TaskChanges) =>
  statusId !== undefined && pullRequest?.from === pullRequest?.to;

export function moveReason(changes: TaskChanges) {
  const { to, stage } = changes.pullRequest ?? {};
  if (!movedByPullRequest(changes) || !to) return null;
  const words = stage ? stageReasons[stage] : "";
  const lead = stage ? "because" : "because of";
  return { url: to, name: pullRequestName(to), lead, words };
}

export function pullRequestSentence({
  from,
  to,
}: NonNullable<TaskChanges["pullRequest"]>): string {
  const linked = pullRequestName(to ?? from);
  if (from === to) return `followed ${linked}`;
  return `${to === null ? "unlinked" : "linked"} ${linked}`;
}

export const delegationEnded = (returned: boolean) =>
  returned ? "handed the task back to the assignee" : "took back the task";

export function describeChange(changes: TaskChanges, names: Names): string[] {
  const created = changes.title !== undefined && changes.title.from === null;
  const sentences: string[] = created ? ["created the task"] : [];
  const taskName = (id: TaskId) => names.task(id) ?? "a task";
  if (changes.identifier) {
    const { from, to } = changes.identifier;
    sentences.push(
      from === null
        ? `moved the task to ${to}`
        : `moved the task from ${from} to ${to}`,
    );
  }
  if (changes.outcomeId) {
    const { from, to, fromHidden, toHidden } = changes.outcomeId;
    if (fromHidden || (from && names.outcome(from) !== "")) {
      const name = from && names.outcome(from);
      sentences.push(
        name
          ? `removed the task from project ${name}`
          : "removed the task from a project",
      );
    }
    if (toHidden || (to && names.outcome(to) !== "")) {
      const name = to && names.outcome(to);
      sentences.push(
        name
          ? `added the task to project ${name}`
          : "added the task to a project",
      );
    }
  }
  if (changes.title && !created) {
    sentences.push(`renamed the task to “${changes.title.to}”`);
  }
  if (changes.description && !created) {
    sentences.push("edited the description");
  }
  if (changes.statusId && !created) {
    const { from, to } = changes.statusId;
    if (from === null) {
      sentences.push(`moved the task to ${names.status(to)}`);
    } else if (names.status(from) !== names.status(to)) {
      sentences.push(
        `moved the task from ${names.status(from)} to ${names.status(to)}`,
      );
    }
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
    const { from, to } = changes.delegateId;
    if (from && to === names.actorId) {
      sentences.push(`took back the task from ${names.actor(from)}`);
    } else if (to !== null) {
      sentences.push(`delegated the task to ${names.actor(to)}`);
    } else if (!created) {
      sentences.push(delegationEnded(names.actorId === from));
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
    const { added, removed } = listDifference(changes.labelIds);
    for (const id of added) {
      sentences.push(`added the label ${names.label(id)}`);
    }
    for (const id of removed) {
      sentences.push(`removed the label ${names.label(id)}`);
    }
  }
  if (changes.dueOn && !created) {
    const { to } = changes.dueOn;
    sentences.push(
      to === null ? "removed the due date" : `set the due date to ${to}`,
    );
  }
  if (changes.archivedAt) {
    sentences.push(
      changes.archivedAt.to === null
        ? "restored the task"
        : "archived the task",
    );
  }
  if (changes.pullRequest && !movedByPullRequest(changes)) {
    sentences.push(pullRequestSentence(changes.pullRequest));
  }
  const blockers = listDifference(changes.blockerIds);
  for (const id of blockers.added) {
    sentences.push(`made the task wait for ${taskName(id)}`);
  }
  for (const id of blockers.removed) {
    sentences.push(`stopped the task from waiting for ${taskName(id)}`);
  }
  const blocking = listDifference(changes.blockingIds);
  for (const id of blocking.added) {
    sentences.push(`made ${taskName(id)} wait for the task`);
  }
  for (const id of blocking.removed) {
    sentences.push(`stopped ${taskName(id)} from waiting for the task`);
  }
  return sentences;
}
