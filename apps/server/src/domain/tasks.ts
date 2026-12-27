import {
  type ActorId,
  type ActorKind,
  type ActorRef,
  applyLinkRules,
  CommentId,
  type HandoffComment,
  type LabelGroupId,
  type LabelId,
  type OutcomeId,
  type ProjectId,
  type PullRequestStage,
  type PullRequestStatuses,
  type StatusId,
  StatusType,
  type Task,
  type TaskChange,
  type TaskChangeId,
  TaskChanges,
  TaskField,
  type TaskId,
  type UpdateTask,
} from "@resolay/schema";
import MarkdownIt from "markdown-it";
import { type NewEvent, newEvent } from "../events/log.ts";
import type { DependencyField } from "./dependencies.ts";
import {
  blockedState,
  type Dependent,
  everyResolved,
  type GraphNode,
  isResolved,
  noChildren,
  type ParentNode,
  replaceNode,
  shiftChildCounts,
  unblockedByResolving,
} from "./graph.ts";
import {
  editLinks,
  type LinkEdits,
  type LinkPlan,
  type PullRequestField,
  statusAtStage,
} from "./pull-requests.ts";
import { type Standing, standingAfter } from "./task-since.ts";

export type TaskPatch = Omit<
  UpdateTask,
  "parentId" | "projectId" | DependencyField | PullRequestField
> & {
  parentId?: TaskId | null;
};
export type TaskFieldValues = Pick<Task, TaskField>;
export type Writer = { id: ActorId; kind: ActorKind };

export type TaskPlace = Pick<Task, "identifier" | "projectId" | "number">;

export type TaskSeed = TaskPlace & Pick<Task, "id" | "creatorId">;

export type TaskTarget =
  | { kind: "create"; seed: TaskSeed }
  | {
      kind: "update";
      task: Task;
      standing: Standing;
      destination?: TaskPlace;
    };

export type StatusOption = {
  id: StatusId;
  projectId: ProjectId;
  name: string;
  type: StatusType;
};

export type LabelPlacement = {
  projectId: ProjectId | null;
  groupId: LabelGroupId | null;
};

export type TaskGraphContext = {
  waitsOnBlocker: boolean;
  parentLine: readonly TaskId[];
  parent: ParentNode | null;
  dependents: readonly Dependent[];
};

export const noGraph: TaskGraphContext = {
  waitsOnBlocker: false,
  parentLine: [],
  parent: null,
  dependents: [],
};

export type TaskContext = {
  statuses: readonly StatusOption[];
  labels: ReadonlyMap<LabelId, LabelPlacement>;
  actors: ReadonlyMap<ActorId, ActorRef>;
  outcome: { id: OutcomeId; archived: boolean } | null;
  handoffMentions: readonly ActorId[];
  newDescriptionMentions: readonly ActorId[];
  visitors?: ReadonlySet<ActorId>;
  graph: TaskGraphContext;
  links?: LinkEdits | undefined;
  movedBy?: TaskChanges["pullRequest"];
  at: string;
  ids: { change: TaskChangeId; comment?: CommentId };
};

export type TaskRefusal =
  | { problem: "task-tree-cycle" }
  | { problem: "actor-not-member"; actorIds: ActorId[] }
  | {
      problem: "handoff-without-change";
      assigneeId: ActorId | null;
      delegateId: ActorId | null;
    }
  | { problem: "status-not-in-project" }
  | { problem: "team-not-in-outcome" }
  | { problem: "outcome-archived" }
  | { problem: "too-many-pull-requests" }
  | { problem: "label-not-in-project"; labelIds: LabelId[] }
  | { problem: "labels-share-group"; labelIds: LabelId[] };

export type TaskWrite = {
  task: Task;
  standing: Standing;
  change: TaskChange | null;
  handoff: HandoffComment | null;
  events: NewEvent[];
  links?: LinkPlan;
};

const blankFields: { [Field in TaskField]: Task[Field] | null } = {
  title: null,
  description: "",
  statusId: null,
  priority: 0,
  assigneeId: null,
  delegateId: null,
  parentId: null,
  labelIds: [],
  dueOn: null,
  outcomeId: null,
};

const unreportedKeys: ReadonlySet<string> = new Set([
  "version",
  "updatedAt",
  "childCounts",
]);

const handOffFields = ["assigneeId", "delegateId"] as const;

export function defaultStatus(
  statuses: readonly StatusOption[],
): StatusOption | undefined {
  return (
    statuses.find((status) => status.type === "triage") ??
    statuses.find((status) => status.type === "backlog")
  );
}

function closestStatus(
  from: StatusOption,
  candidates: readonly StatusOption[],
): StatusOption | undefined {
  const rank = (type: StatusType) => StatusType.options.indexOf(type);
  const distance = (status: StatusOption) =>
    Math.abs(rank(status.type) - rank(from.type));
  return (
    candidates.find((status) => status.name === from.name) ??
    candidates.toSorted(
      (a, b) => distance(a) - distance(b) || rank(a.type) - rank(b.type),
    )[0]
  );
}

export function statusForStage(
  { statusId, archivedAt }: Pick<Task, "statusId" | "archivedAt">,
  from: PullRequestStage | null,
  to: PullRequestStage | null,
  chosen: PullRequestStatuses,
  statuses: readonly { id: string; type: StatusType }[],
): StatusId | null {
  const target = statusAtStage(to, chosen);
  const at = statuses.findIndex((status) => status.id === statusId);
  const current = statuses[at];
  if (!current || archivedAt || isResolved(current.type)) return null;
  if (target === statusAtStage(from, chosen)) return null;
  const forward = statuses.findIndex((status) => status.id === target) > at;
  return forward ? target : null;
}

export type Mover = "member" | "outsider";

export function statusAfterMove(
  from: StatusOption,
  destination: readonly StatusOption[],
  mover: Mover,
): StatusOption | undefined {
  if (isResolved(from.type)) {
    return closestStatus(
      from,
      destination.filter((status) => isResolved(status.type)),
    );
  }
  const triage =
    mover === "outsider"
      ? destination.find((status) => status.type === "triage")
      : undefined;
  return triage ?? closestStatus(from, destination);
}

function statusOf(
  statuses: readonly StatusOption[],
  id: StatusId,
): StatusOption {
  const found = statuses.find((status) => status.id === id);
  if (!found) throw new Error(`The status ${id} was not loaded`);
  return found;
}

function statusTypeOf(
  statuses: readonly StatusOption[],
  id: StatusId,
): StatusType {
  return statusOf(statuses, id).type;
}

function carriedInto(
  current: TaskFieldValues,
  status: StatusOption,
  members: ReadonlySet<ActorId>,
  labels: ReadonlyMap<LabelId, LabelPlacement>,
  outcome: TaskContext["outcome"],
): TaskFieldValues {
  const stays = (id: ActorId | null) => (id && members.has(id) ? id : null);
  return {
    ...current,
    statusId: status.id,
    assigneeId: stays(current.assigneeId),
    delegateId: stays(current.delegateId),
    outcomeId: current.outcomeId === outcome?.id ? current.outcomeId : null,
    labelIds: current.labelIds.filter(
      (id) => labels.get(id)?.projectId === null,
    ),
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, i) => value === b[i]);
  }
  return a === b;
}

function fieldsOf(task: Task): TaskFieldValues {
  return Object.fromEntries(
    TaskField.options.map((field) => [field, task[field]]),
  ) as TaskFieldValues;
}

function withRequested(
  current: TaskFieldValues,
  requested: { [Field in TaskField]?: TaskFieldValues[Field] | undefined },
): TaskFieldValues {
  const result = { ...current };
  for (const field of TaskField.options) {
    if (requested[field] !== undefined) {
      Object.assign(result, { [field]: requested[field] });
    }
  }
  return result;
}

function labelRefusal(
  labelIds: readonly LabelId[],
  projectId: ProjectId,
  labels: ReadonlyMap<LabelId, LabelPlacement>,
): TaskRefusal | null {
  const elsewhere = labelIds.filter((id) => {
    const placement = labels.get(id);
    return (
      !placement ||
      (placement.projectId !== null && placement.projectId !== projectId)
    );
  });
  if (elsewhere.length > 0) {
    return { problem: "label-not-in-project", labelIds: elsewhere };
  }
  const byGroup = Map.groupBy(labelIds, (id) => labels.get(id)?.groupId);
  const crowded = [...byGroup].flatMap(([groupId, ids]) =>
    groupId && ids.length > 1 ? ids : [],
  );
  return crowded.length > 0
    ? { problem: "labels-share-group", labelIds: crowded }
    : null;
}

function previousTaskValues(before: Task, after: Task): Partial<Task> {
  return Object.fromEntries(
    Object.entries(before).filter(
      ([key, value]) =>
        !unreportedKeys.has(key) && !sameValue(value, after[key as keyof Task]),
    ),
  );
}

export function applyTaskPatch(
  target: TaskTarget,
  patch: TaskPatch,
  by: Writer,
  members: ReadonlySet<ActorId>,
  context: TaskContext,
): TaskWrite | TaskRefusal {
  const before = target.kind === "update" ? target.task : null;
  const place =
    target.kind === "create"
      ? target.seed
      : (target.destination ?? target.task);
  const moved = before !== null && place.projectId !== before.projectId;
  const { projectId } = place;
  const { handoffNote, ...requested } = patch;
  const { at, outcome } = context;
  if (requested.outcomeId) {
    if (outcome?.id !== requested.outcomeId) {
      return { problem: "team-not-in-outcome" };
    }
    if (outcome.archived && requested.outcomeId !== before?.outcomeId) {
      return { problem: "outcome-archived" };
    }
  }
  const links = context.links && editLinks(context.links, by.id, at);
  if (links && "problem" in links) return links;
  const linked =
    links !== undefined && links.removed.length + links.saved.length > 0;
  const statuses = context.statuses.filter(
    (status) => status.projectId === projectId,
  );

  const requestedStatus =
    requested.statusId === undefined
      ? undefined
      : statuses.find((status) => status.id === requested.statusId);
  if (requested.statusId !== undefined && !requestedStatus) {
    return { problem: "status-not-in-project" };
  }
  const enteredStatus =
    requestedStatus ??
    (moved
      ? statusAfterMove(
          statusOf(context.statuses, before.statusId),
          statuses,
          members.has(by.id) ? "member" : "outsider",
        )
      : before
        ? undefined
        : defaultStatus(statuses));

  const labelIds =
    requested.labelIds && [...new Set(requested.labelIds)].sort();
  const refusedLabels =
    labelIds && labelRefusal(labelIds, projectId, context.labels);
  if (refusedLabels) return refusedLabels;

  const taskId = target.kind === "update" ? target.task.id : target.seed.id;
  if (requested.parentId && context.graph.parentLine.includes(taskId)) {
    return { problem: "task-tree-cycle" };
  }

  const current: TaskFieldValues = before
    ? fieldsOf(before)
    : {
        title: "",
        description: "",
        statusId: requireStatus(enteredStatus).id,
        priority: 0,
        assigneeId: null,
        delegateId: null,
        parentId: null,
        labelIds: [],
        dueOn: null,
        outcomeId: null,
      };
  const carried = moved
    ? carriedInto(
        current,
        requireStatus(enteredStatus),
        members,
        context.labels,
        outcome,
      )
    : current;
  const applied = withRequested(
    carried,
    labelIds ? { ...requested, labelIds } : requested,
  );
  if (applied.delegateId === applied.assigneeId) applied.delegateId = null;

  const arrivals = handOffFields.flatMap((field) => {
    const id = applied[field];
    return id !== null && id !== carried[field] ? [id] : [];
  });
  const outsiders = [...new Set(arrivals)].filter(
    (id) => !members.has(id) && !context.visitors?.has(id),
  );
  if (outsiders.length > 0) {
    return { problem: "actor-not-member", actorIds: outsiders };
  }

  const changed = TaskField.options.filter(
    (field) =>
      !sameValue(before ? before[field] : blankFields[field], applied[field]),
  );
  const changes = TaskChanges.parse({
    ...Object.fromEntries(
      changed.map((field) => [
        field,
        { from: before ? before[field] : null, to: applied[field] },
      ]),
    ),
    ...(moved && {
      projectId: { from: before.projectId, to: place.projectId },
      identifier: { from: before.identifier, to: place.identifier },
    }),
    ...(context.movedBy && { pullRequest: context.movedBy }),
  });
  const relay = handOffFields.some((field) => changes[field] !== undefined);
  if (handoffNote !== undefined && !relay) {
    return {
      problem: "handoff-without-change",
      assigneeId: before?.assigneeId ?? null,
      delegateId: before?.delegateId ?? null,
    };
  }
  const unchanged = target.kind === "update" && !moved && changed.length === 0;
  if (unchanged && !linked) {
    const { task, standing } = target;
    return { task, standing, change: null, handoff: null, events: [] };
  }

  const resolution =
    enteredStatus && enteredStatus.id !== before?.statusId
      ? {
          completedAt:
            enteredStatus.type === "completed"
              ? (before?.completedAt ?? at)
              : null,
          canceledAt:
            enteredStatus.type === "canceled"
              ? (before?.canceledAt ?? at)
              : null,
        }
      : {
          completedAt: before?.completedAt ?? null,
          canceledAt: before?.canceledAt ?? null,
        };
  const origin =
    target.kind === "update"
      ? target.task
      : { ...target.seed, createdAt: at, archivedAt: null };
  const task: Task = {
    id: origin.id,
    identifier: place.identifier,
    projectId: place.projectId,
    number: place.number,
    creatorId: origin.creatorId,
    createdAt: origin.createdAt,
    archivedAt: origin.archivedAt,
    ...applied,
    ...resolution,
    holderId: applied.delegateId ?? applied.assigneeId,
    isBlocked: blockedState(
      statusTypeOf(context.statuses, applied.statusId),
      context.graph.waitsOnBlocker,
    ),
    childCounts: before?.childCounts ?? noChildren,
    pullRequestCount: links?.live.length ?? before?.pullRequestCount ?? 0,
    version: (before?.version ?? 0) + 1,
    updatedAt: at,
  };
  const standing = standingAfter(
    target.kind === "update" ? { ...target.task, ...target.standing } : null,
    { ...task, statusType: statusTypeOf(context.statuses, task.statusId) },
    { by: by.id, at, pickedStatus: requestedStatus !== undefined },
  );

  const change: TaskChange = {
    id: context.ids.change,
    taskId: task.id,
    actorId: by.id,
    createdAt: at,
    changes,
    relay,
  };
  const handoff: HandoffComment | null =
    handoffNote === undefined
      ? null
      : {
          id: CommentId.parse(context.ids.comment),
          taskId: task.id,
          authorId: by.id,
          parentId: null,
          body: handoffNote,
          createdAt: at,
          editedAt: null,
          deletedAt: null,
          type: "handoff",
          changeId: change.id,
          resolvedById: null,
          resolvedAt: null,
        };

  const refOf = (id: ActorId | null): ActorRef | null => {
    if (id === null) return null;
    const ref = context.actors.get(id);
    if (!ref) throw new Error(`No actor reference was loaded for ${id}`);
    return ref;
  };
  const subject = { type: "task" as const, id: task.id };
  const scope = [task.projectId, task.id] as const;
  const handOff = { object: task, change, handoff };
  const mentions = [...context.newDescriptionMentions];
  const pullRequests = linked && { pullRequests: links.live };
  const events: NewEvent[] = [
    before
      ? newEvent(
          "task.updated",
          by,
          subject,
          {
            object: task,
            previous: previousTaskValues(before, task),
            ...(changes.description && { mentions }),
            ...pullRequests,
          },
          ...scope,
        )
      : newEvent(
          "task.created",
          by,
          subject,
          { object: task, mentions, ...pullRequests },
          ...scope,
        ),
  ];
  if (changes.assigneeId) {
    events.push(
      newEvent(
        "task.assigned",
        by,
        subject,
        {
          ...handOff,
          assignee: {
            previous: refOf(changes.assigneeId.from),
            current: refOf(changes.assigneeId.to),
          },
          delegate: refOf(task.delegateId),
        },
        ...scope,
      ),
    );
  }
  if (changes.delegateId) {
    events.push(
      newEvent(
        "task.delegated",
        by,
        subject,
        {
          ...handOff,
          delegate: {
            previous: refOf(changes.delegateId.from),
            current: refOf(changes.delegateId.to),
          },
          assignee: refOf(task.assigneeId),
        },
        ...scope,
      ),
    );
  }
  if (handoff) {
    events.push(
      newEvent(
        "comment.created",
        by,
        { type: "comment", id: handoff.id },
        { object: handoff, mentions: [...context.handoffMentions] },
        ...scope,
      ),
    );
  }
  if (before) {
    events.push(
      ...graphEvents(
        before,
        task,
        statusTypeOf(context.statuses, before.statusId),
        statusTypeOf(context.statuses, task.statusId),
        context.graph,
        by,
      ),
    );
  }
  return {
    task,
    standing,
    change: unchanged ? null : change,
    handoff,
    events,
    ...(linked && { links }),
  };
}

const countedOn = (parent: Task, child: Task) =>
  child.parentId === parent.id && child.projectId === parent.projectId;

function graphEvents(
  before: Task,
  after: Task,
  typeBefore: StatusType,
  typeAfter: StatusType,
  graph: TaskGraphContext,
  by: Writer,
): NewEvent[] {
  if (isResolved(typeBefore) || !isResolved(typeAfter)) return [];
  const node: GraphNode = {
    id: after.id,
    identifier: after.identifier,
    projectId: after.projectId,
    outcomeId: after.outcomeId,
    statusType: typeAfter,
  };
  const unblocked = unblockedByResolving(node, graph.dependents);
  const parent = keptParent(before, after, graph);
  const siblings = parent && replaceNode(parent.children, node);
  const refreshed = (task: Task): Task => ({
    ...task,
    isBlocked: unblocked.some((entry) => entry.task.id === task.id)
      ? false
      : task.isBlocked,
    childCounts: shiftChildCounts(
      task.childCounts,
      countedOn(task, before) ? typeBefore : null,
      countedOn(task, after) ? typeAfter : null,
    ),
  });
  const events = unblocked.map(({ task, blockers }) =>
    newEvent(
      "task.unblocked",
      by,
      { type: "task", id: task.id },
      { object: refreshed(task), blockers },
      task.projectId,
      task.id,
    ),
  );
  const children = siblings && everyResolved(siblings);
  if (parent && children) {
    events.push(
      newEvent(
        "task.children_resolved",
        by,
        { type: "task", id: parent.task.id },
        { object: refreshed(parent.task), children },
        parent.task.projectId,
        parent.task.id,
      ),
    );
  }
  return events;
}

function keptParent(
  before: Task,
  after: Task,
  graph: TaskGraphContext,
): ParentNode | null {
  if (after.parentId === null || after.parentId !== before.parentId) {
    return null;
  }
  if (graph.parent?.task.id !== after.parentId) {
    throw new Error(`The parent of ${after.identifier} was not loaded`);
  }
  return graph.parent;
}

function requireStatus(status: StatusOption | undefined): StatusOption {
  if (!status) {
    throw new Error("A project always keeps a status of every type but triage");
  }
  return status;
}

export function archiveTask(
  task: Task,
  archived: boolean,
  by: Writer,
  { at, changeId }: { at: string; changeId: TaskChangeId },
): { task: Task; change: TaskChange | null; events: NewEvent[] } {
  if ((task.archivedAt !== null) === archived) {
    return { task, change: null, events: [] };
  }
  const after: Task = {
    ...task,
    archivedAt: archived ? at : null,
    version: task.version + 1,
    updatedAt: at,
  };
  return {
    task: after,
    change: {
      id: changeId,
      taskId: task.id,
      actorId: by.id,
      createdAt: at,
      changes: { archivedAt: { from: task.archivedAt, to: after.archivedAt } },
      relay: false,
    },
    events: [
      newEvent(
        archived ? "task.archived" : "task.restored",
        by,
        { type: "task", id: after.id },
        { object: after },
        after.projectId,
        after.id,
      ),
    ],
  };
}

export type Departure = "left" | "deactivated" | "closed";

const departureNotes: Record<Departure, (handle: string) => string> = {
  left: (handle) =>
    `@${handle} left the team, so the task returns to its assignee.`,
  deactivated: (handle) =>
    `@${handle} was deactivated, so the task returns to its assignee.`,
  closed: (handle) =>
    `@${handle} has not joined the team, which is now private, so the task returns to its assignee.`,
};

export function departurePatch(
  departure: Departure,
  handle: string,
): TaskPatch {
  return { delegateId: null, handoffNote: departureNotes[departure](handle) };
}

const mentionPattern = /(?<![\w@.-])@([a-z0-9][a-z0-9_-]{0,38})/gi;

const lazyLineLimit = 10_000;

export function markdownReader(html: boolean) {
  const reader = new MarkdownIt("commonmark", { html, linkify: true });
  reader.block.ruler.enable("table");
  reader.inline.ruler.enable("linkify");
  applyLinkRules(reader);
  reader.block.ruler.push(
    "end_table_or_quote",
    ({ parentType, tokens, src, env }, _line, _end, silent) => {
      if (!silent) return false;
      if (parentType === "table") return tokens.length > 3 * src.length;
      if (parentType !== "blockquote") return false;
      const lazyLines = Number(env.lazyLines ?? 0) + 1;
      env.lazyLines = lazyLines;
      return lazyLines > lazyLineLimit;
    },
    { alt: ["blockquote"] },
  );
  return reader;
}

const markdown = markdownReader(false);
export type Token = ReturnType<typeof markdown.parse>[number];
const codeTokens = new Set(["code_inline", "code_block", "fence"]);

const codeIn = (tokens: readonly Token[]): string[] =>
  tokens.flatMap((token) =>
    codeTokens.has(token.type)
      ? [token.info, token.content]
      : codeIn(token.children ?? []),
  );

const handlesIn = (text: string) =>
  [...text.matchAll(mentionPattern)].flatMap(([, handle]) =>
    handle ? [handle.toLowerCase()] : [],
  );

export function mentionedHandles(body: string): string[] {
  const uses = new Map<string, number>();
  const count = (handles: readonly string[], by: number) => {
    for (const handle of handles) {
      uses.set(handle, (uses.get(handle) ?? 0) + by);
    }
  };
  count(handlesIn(body), 1);
  if (uses.size === 0) return [];
  count(codeIn(markdown.parse(body, {})).flatMap(handlesIn), -1);
  return [...uses].flatMap(([handle, left]) => (left > 0 ? [handle] : []));
}
