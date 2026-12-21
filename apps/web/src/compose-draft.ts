import type {
  ActorId,
  CreateTask,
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

export type ComposeDraft = {
  projectId: ProjectId | null;
  outcomeId: OutcomeId | null;
  title: string;
  description: string;
  statusId: StatusId | null;
  priority: Priority;
  assigneeId: ActorId | null;
};

export type ComposeContext = { projectId: ProjectId; statusId?: StatusId };

export const emptyDraft: ComposeDraft = {
  projectId: null,
  outcomeId: null,
  title: "",
  description: "",
  statusId: null,
  priority: 0,
  assigneeId: null,
};

let keptDraft = emptyDraft;

export function keptComposeDraft(): ComposeDraft {
  return keptDraft;
}

export function keepComposeDraft(draft: ComposeDraft): void {
  keptDraft = draft;
}

export function forgetComposeDraft(): void {
  keptDraft = emptyDraft;
}

export function hasContent(draft: ComposeDraft): boolean {
  return draft.title.trim() !== "" || draft.description.trim() !== "";
}

export function inProject(
  draft: ComposeDraft,
  projectId: ProjectId | null,
  activeMemberIds: ReadonlySet<ActorId>,
  outcomeIds: ReadonlySet<OutcomeId> = new Set(),
): ComposeDraft {
  if (projectId === draft.projectId) return draft;
  return {
    ...draft,
    projectId,
    outcomeId:
      draft.outcomeId && outcomeIds.has(draft.outcomeId)
        ? draft.outcomeId
        : null,
    statusId: null,
    assigneeId:
      draft.assigneeId !== null && activeMemberIds.has(draft.assigneeId)
        ? draft.assigneeId
        : null,
  };
}

export function inContext(
  draft: ComposeDraft,
  context: ComposeContext,
  activeMemberIds: ReadonlySet<ActorId>,
): ComposeDraft {
  const moved = inProject(draft, context.projectId, activeMemberIds);
  return context.statusId === undefined
    ? moved
    : { ...moved, statusId: context.statusId };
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

export function createBody(
  draft: ComposeDraft & { projectId: ProjectId },
): CreateTask {
  return {
    projectId: draft.projectId,
    title: draft.title,
    description: draft.description,
    priority: draft.priority,
    ...(draft.outcomeId == null ? {} : { outcomeId: draft.outcomeId }),
    ...(draft.statusId === null ? {} : { statusId: draft.statusId }),
    ...(draft.assigneeId === null ? {} : { assigneeId: draft.assigneeId }),
  };
}
