import {
  type ActorId,
  type CreateTask,
  HandoffNote,
  type LabelId,
  type Outcome,
  type OutcomeId,
  type Priority,
  type ProblemSlug,
  type ProjectId,
  type Status,
  type StatusId,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { errorAt, fieldErrors } from "./forms.ts";
import { problemMessage } from "./problem-message.ts";
import { createTabDraftStore } from "./tab-draft.ts";

export type ComposeRetry = { body: string; key: string };
export type ComposeTitle = { id: string; title: string; retry?: ComposeRetry };

export const maxPastedTasks = 50;
export const maxTitleLength = 500;

const lineMarker = /^(?:(?:[-*•]|\d+[.)])(?:\s+|$))?(?:\[[ xX]\](?:\s+|$))?/;
export const parsePastedTitles = (text: string) =>
  text
    .split(/\r?\n|\r/)
    .map((line) => line.trim().replace(lineMarker, "").trim())
    .filter(Boolean);

export const stripTitleRetries = (titles?: readonly ComposeTitle[]) =>
  titles?.map(({ id, title }) => ({ id, title }));

export type ComposeDraft = {
  projectId: ProjectId | null;
  outcomeId: OutcomeId | null;
  title: string;
  titles?: ComposeTitle[] | undefined;
  description: string;
  statusId: StatusId | null;
  priority: Priority;
  assigneeId: ActorId | null;
  delegateId: ActorId | null;
  handoffNote: string;
  labelIds: LabelId[];
  dueOn: string | null;
  start?: ComposeStart | undefined;
  chosen?: readonly string[] | undefined;
  retry?: ComposeRetry | undefined;
};

export type ComposeStart = Partial<Omit<ComposeDraft, "handoffNote">> & {
  holderId?: ActorId;
};
export type ComposeContext = {
  chooseTeam?: boolean;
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
  handoffNote: "",
  labelIds: [],
  dueOn: null,
};

const store = createTabDraftStore<ComposeDraft>("resolay-compose-draft", true);

function storedTitles(raw: unknown): ComposeTitle[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw.flatMap((x): ComposeTitle[] => {
    if (!x || typeof x !== "object" || typeof x.title !== "string") return [];
    const id = typeof x.id === "string" && x.id ? x.id : crypto.randomUUID();
    const r = x.retry;
    const retry =
      typeof r?.body === "string" && typeof r?.key === "string"
        ? { body: r.body, key: r.key }
        : undefined;
    return [retry ? { id, title: x.title, retry } : { id, title: x.title }];
  });
  return list.length ? list : undefined;
}

export function keptComposeDraft(userId: ActorId): ComposeDraft {
  const draft = store.read(userId);
  if (!draft || typeof draft !== "object" || Array.isArray(draft))
    return emptyDraft;
  return {
    ...emptyDraft,
    ...draft,
    title: typeof draft.title === "string" ? draft.title : "",
    titles: storedTitles(draft.titles),
    description: typeof draft.description === "string" ? draft.description : "",
    handoffNote: typeof draft.handoffNote === "string" ? draft.handoffNote : "",
    labelIds: Array.isArray(draft.labelIds) ? draft.labelIds : [],
  };
}

export function keepComposeDraft(userId: ActorId, draft: ComposeDraft) {
  const stripped = {
    ...draft,
    retry: undefined,
    titles: stripTitleRetries(draft.titles),
  };
  return (
    store.write(userId, draft) ||
    Boolean(
      (draft.retry || draft.titles?.some((t) => t.retry)) &&
        store.write(userId, stripped),
    )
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
    titles: stripTitleRetries(draft.titles),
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

export function defaultStatusOf(
  statuses: readonly Status[],
  member = false,
): Status | null {
  const ordered = [...statuses].sort((a, b) => a.position - b.position);
  return (
    (member ? undefined : ordered.find((status) => status.type === "triage")) ??
    ordered.find((status) => status.type === "backlog") ??
    null
  );
}

export function memberStatusId(
  statuses: readonly Status[],
  member: boolean,
): StatusId | null {
  const chosen = defaultStatusOf(statuses, member);
  return chosen && chosen.id !== defaultStatusOf(statuses)?.id
    ? chosen.id
    : null;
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
  "handoffNote",
] as const;

export type ComposeField = (typeof fieldOrder)[number];

export type ComposeProblems = Partial<Record<ComposeField, string>>;

export function missingFields(draft: ComposeDraft): ComposeProblems {
  const t = draft.titles;
  const long =
    t?.findIndex((x) => x.title.trim().length > maxTitleLength) ?? -1;
  const title = !t
    ? !draft.title.trim() && "Enter a title."
    : !t.length
      ? "Enter a title."
      : t.length > maxPastedTasks
        ? `Create at most ${maxPastedTasks} tasks at once.`
        : t.some((x) => !x.title.trim())
          ? "Enter a title for every task."
          : long >= 0 &&
            `Title ${long + 1} is longer than ${maxTitleLength} characters.`;
  const note = draft.delegateId && draft.handoffNote.trim();
  const handoffError =
    note && HandoffNote.safeParse(note).error?.issues[0]?.message;
  return {
    ...(draft.projectId === null && { projectId: "Choose a team." }),
    ...(title && { title }),
    ...(handoffError && { handoffNote: handoffError }),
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
  defaultStatusId?: StatusId | null,
): CreateTask {
  const outcomeId = eligibleOutcomeId(draft, outcomes);
  const statusId = draft.statusId ?? defaultStatusId ?? null;
  const note = draft.delegateId && draft.handoffNote.trim();
  return {
    projectId: draft.projectId,
    title: draft.title,
    description: draft.description,
    priority: draft.priority,
    ...(draft.labelIds.length === 0 ? {} : { labelIds: draft.labelIds }),
    ...(outcomeId === null ? {} : { outcomeId }),
    ...(statusId === null ? {} : { statusId }),
    ...(draft.assigneeId === null ? {} : { assigneeId: draft.assigneeId }),
    ...(draft.delegateId && { delegateId: draft.delegateId }),
    ...(note && { handoffNote: note }),
    ...(draft.dueOn === null ? {} : { dueOn: draft.dueOn }),
  };
}
