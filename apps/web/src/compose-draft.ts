import type {
  ActorId,
  CreateTask,
  LabelId,
  Outcome,
  OutcomeId,
  Priority,
  ProblemSlug,
  ProjectId,
  Status,
  StatusId,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { errorAt, fieldErrors } from "./forms.ts";
import { problemMessage } from "./problem-message.ts";
import { createTabDraftStore } from "./tab-draft.ts";

export type ComposeRetry = { body: string; key: string };

export type ComposeDraft = {
  projectId: ProjectId | null;
  outcomeId: OutcomeId | null;
  title: string;
  description: string;
  statusId: StatusId | null;
  priority: Priority;
  assigneeId: ActorId | null;
  delegateId: ActorId | null;
  labelIds: LabelId[];
  dueOn: string | null;
  start?: ComposeStart | undefined;
  chosen?: readonly string[] | undefined;
  retry?: ComposeRetry | undefined;
};

export type ComposeStart = Partial<ComposeDraft> & { holderId?: ActorId };
export type ComposeContext = {
  projectId?: ProjectId;
  outcome?: Pick<Outcome, "id" | "name" | "teams">;
  column?: ComposeStart;
  hidden?: (draft: ComposeDraft) => boolean;
  start?: ComposeStart | undefined;
};

export const emptyDraft: ComposeDraft = {
  projectId: null,
  outcomeId: null,
  title: "",
  description: "",
  statusId: null,
  priority: 0,
  assigneeId: null,
  delegateId: null,
  labelIds: [],
  dueOn: null,
};

const store = createTabDraftStore<ComposeDraft>("resolay-compose-draft", true);

export function keptComposeDraft(userId: ActorId): ComposeDraft {
  const draft = store.read(userId);
  if (!draft || typeof draft !== "object" || Array.isArray(draft))
    return emptyDraft;
  return {
    ...emptyDraft,
    ...draft,
    title: typeof draft.title === "string" ? draft.title : "",
    description: typeof draft.description === "string" ? draft.description : "",
    labelIds: Array.isArray(draft.labelIds) ? draft.labelIds : [],
  };
}

export function keepComposeDraft(userId: ActorId, draft: ComposeDraft) {
  return (
    store.write(userId, draft) ||
    Boolean(draft.retry && store.write(userId, { ...draft, retry: undefined }))
  );
}

export function forgetComposeDraft(keepForUserId?: string): void {
  store.forget(keepForUserId);
}

export function inProject(
  draft: ComposeDraft,
  projectId: ProjectId | null,
  activeMemberIds?: ReadonlySet<ActorId>,
): ComposeDraft {
  if (projectId === draft.projectId) return draft;
  return {
    ...draft,
    start: undefined,
    delegateId: null,
    chosen: draft.chosen?.filter((field) => field === "assigneeId"),
    retry: undefined,
    projectId,
    outcomeId: projectId === null ? null : draft.outcomeId,
    statusId: null,
    labelIds: [],
    assigneeId:
      draft.assigneeId !== null &&
      (projectId === null || activeMemberIds?.has(draft.assigneeId) === false)
        ? null
        : draft.assigneeId,
  };
}

export function defaultStatusOf(statuses: readonly Status[]): Status | null {
  const ordered = [...statuses].sort((a, b) => a.position - b.position);
  return (
    ordered.find((status) => status.type === "triage") ??
    ordered.find((status) => status.type === "backlog") ??
    null
  );
}

export const fieldOrder = [
  "projectId",
  "outcomeId",
  "title",
  "description",
  "statusId",
  "priority",
  "assigneeId",
  "delegateId",
  "labelIds",
  "dueOn",
] as const;

export type ComposeField = (typeof fieldOrder)[number];

export type ComposeProblems = Partial<Record<ComposeField, string>>;

export function missingFields(draft: ComposeDraft): ComposeProblems {
  return {
    ...(draft.projectId === null ? { projectId: "Choose a team." } : {}),
    ...(draft.title.trim() === "" ? { title: "Enter a title." } : {}),
  };
}

const fieldOfRefusal = [
  ["actor-not-member", "assigneeId"],
  ["status-not-in-project", "statusId"],
  ["label-not-in-project", "labelIds"],
  ["labels-share-group", "labelIds"],
  ["team-not-in-outcome", "outcomeId"],
  ["outcome-archived", "outcomeId"],
] as const satisfies readonly (readonly [ProblemSlug, ComposeField])[];

export function refusedFields(error: unknown): ComposeProblems {
  const problems: ComposeProblems = {};
  const errors = fieldErrors(error);
  for (const field of fieldOrder) {
    const detail = errorAt(errors, `/${field}`);
    if (detail !== undefined) problems[field] = detail;
  }
  for (const [slug, field] of fieldOfRefusal) {
    if (isProblem(error, slug)) problems[field] = problemMessage(error);
  }
  return problems;
}

export function firstProblem(problems: ComposeProblems): ComposeField | null {
  return fieldOrder.find((field) => problems[field] !== undefined) ?? null;
}

export function eligibleOutcomeId(
  draft: ComposeDraft,
  outcomes: readonly Pick<Outcome, "id">[],
): OutcomeId | null {
  return outcomes.some(({ id }) => id === draft.outcomeId)
    ? draft.outcomeId
    : null;
}

export function createBody(
  draft: ComposeDraft & { projectId: ProjectId },
  outcomes: readonly Pick<Outcome, "id">[],
): CreateTask {
  const outcomeId = eligibleOutcomeId(draft, outcomes);
  return {
    projectId: draft.projectId,
    title: draft.title,
    description: draft.description,
    priority: draft.priority,
    ...(draft.labelIds.length === 0 ? {} : { labelIds: draft.labelIds }),
    ...(outcomeId === null ? {} : { outcomeId }),
    ...(draft.statusId === null ? {} : { statusId: draft.statusId }),
    ...(draft.assigneeId === null ? {} : { assigneeId: draft.assigneeId }),
    ...(draft.delegateId && { delegateId: draft.delegateId }),
    ...(draft.dueOn === null ? {} : { dueOn: draft.dueOn }),
  };
}
