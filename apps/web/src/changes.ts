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

function listSentences<Id>(
  change: ListChange<Id>,
  added: (id: Id) => string,
  removed: (id: Id) => string,
) {
  const before = new Set(change?.from);
  const after = new Set(change?.to);
  return Array.from(after.difference(before), added).concat(
    Array.from(before.difference(after), removed),
  );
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

function moved(from: string | null, to: string) {
  return from === null
    ? `moved the task to ${to}`
    : `moved the task from ${from} to ${to}`;
}

export function describeChange(changes: TaskChanges, names: Names): string[] {
  const created = changes.title?.from === null;
  const { title, description, statusId, priority, parentId, labelIds, dueOn } =
    created ? {} : changes;
  const { identifier, assigneeId, delegateId, archivedAt, pullRequest } =
    changes;
  const { from, to, fromHidden, toHidden } = changes.outcomeId ?? {};
  const taskName = (id: TaskId) => names.task(id) ?? "a task";

  function projectName(id: OutcomeId | null | undefined, hidden: boolean) {
    if (!hidden && (!id || names.outcome(id) === "")) return undefined;
    return (id && names.outcome(id)) || "";
  }

  function statusSentence({ from, to }: NonNullable<TaskChanges["statusId"]>) {
    if (from === null) return moved(null, names.status(to));
    if (names.status(from) === names.status(to)) return undefined;
    return moved(names.status(from), names.status(to));
  }

  function delegateSentence({
    from,
    to,
  }: NonNullable<TaskChanges["delegateId"]>) {
    if (from && to === names.actorId)
      return `took back the task from ${names.actor(from)}`;
    if (to !== null) return `delegated the task to ${names.actor(to)}`;
    return created ? undefined : delegationEnded(names.actorId === from);
  }

  const removedProject = projectName(from, Boolean(fromHidden));
  const addedProject = projectName(to, Boolean(toHidden));
  return [
    created && "created the task",
    identifier && moved(identifier.from, identifier.to),
    removedProject !== undefined &&
      (removedProject
        ? `removed the task from project ${removedProject}`
        : "removed the task from a project"),
    addedProject !== undefined &&
      (addedProject
        ? `added the task to project ${addedProject}`
        : "added the task to a project"),
    title && `renamed the task to “${title.to}”`,
    description && "edited the description",
    statusId && statusSentence(statusId),
    priority &&
      (priority.to === 0
        ? "removed the priority"
        : `set the priority to ${priorityOf(priority.to).label}`),
    assigneeId &&
      (assigneeId.to !== null
        ? `assigned the task to ${names.actor(assigneeId.to)}`
        : !created && "removed the assignee"),
    delegateId && delegateSentence(delegateId),
    parentId &&
      (parentId.to === null
        ? "removed the parent task"
        : "moved the task under a parent"),
    ...listSentences(
      labelIds,
      (id) => `added the label ${names.label(id)}`,
      (id) => `removed the label ${names.label(id)}`,
    ),
    dueOn &&
      (dueOn.to === null
        ? "removed the due date"
        : `set the due date to ${dueOn.to}`),
    archivedAt &&
      (archivedAt.to === null ? "restored the task" : "archived the task"),
    pullRequest &&
      !movedByPullRequest(changes) &&
      pullRequestSentence(pullRequest),
    ...listSentences(
      changes.blockerIds,
      (id) => `made the task wait for ${taskName(id)}`,
      (id) => `stopped the task from waiting for ${taskName(id)}`,
    ),
    ...listSentences(
      changes.blockingIds,
      (id) => `made ${taskName(id)} wait for the task`,
      (id) => `stopped ${taskName(id)} from waiting for the task`,
    ),
  ].filter((sentence) => typeof sentence === "string");
}
