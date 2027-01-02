import {
  type ActorId,
  type CommitmentId,
  type CreateInitiative,
  type CreateMilestone,
  createInitiativeRoute,
  createMilestoneRoute,
  getInitiativeRoute,
  getInitiativeTaskRoute,
  getMilestoneRoute,
  getMilestoneTaskRoute,
  type Initiative,
  type InitiativeId,
  listInitiativeOutcomesRoute,
  listInitiativesRoute,
  listInitiativeTasksRoute,
  listMilestonesRoute,
  listMilestoneTasksRoute,
  type Milestone,
  type OutcomeId,
  saveInitiativeTaskRoute,
  saveMilestoneTaskRoute,
  type TaskId,
  type UpdateInitiative,
  updateInitiativeRoute,
  updateMilestoneRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api.ts";
import { keepProjectDraft, projectDrafts } from "./unsent.ts";

export const planKinds = {
  initiative: {
    title: "Initiative",
    about:
      "An initiative is a goal with an owner, a target date and the tasks it requires.",
    list: listInitiativesRoute,
    create: createInitiativeRoute,
    get: getInitiativeRoute,
    update: updateInitiativeRoute,
    tasks: listInitiativeTasksRoute,
    task: getInitiativeTaskRoute,
    save: saveInitiativeTaskRoute,
  },
  milestone: {
    title: "Milestone",
    about: "A milestone is a name, a target date and the tasks it requires.",
    list: listMilestonesRoute,
    create: createMilestoneRoute,
    get: getMilestoneRoute,
    update: updateMilestoneRoute,
    tasks: listMilestoneTasksRoute,
    task: getMilestoneTaskRoute,
    save: saveMilestoneTaskRoute,
  },
};
export type PlanKind = keyof typeof planKinds;
export type Planned = Initiative | Milestone;
export type PlanId = Planned["id"];

export const homeOf = (plan: Planned) =>
  "homeOutcomeId" in plan ? plan.homeOutcomeId : plan.outcomeId;

export type PlanDraft = {
  name: string;
  goal: string;
  ownerId: ActorId | "";
  targetOn: string;
  taskIds: TaskId[];
  linkedOutcomeIds: OutcomeId[];
  tag?: string | undefined;
  unclear?: boolean | undefined;
  sent?:
    | {
        key: string;
        body: CreateInitiative | CreateMilestone | UpdateInitiative;
      }
    | undefined;
};

export const emptyDraft: PlanDraft = {
  name: "",
  goal: "",
  ownerId: "",
  targetOn: "",
  taskIds: [],
  linkedOutcomeIds: [],
};

type DraftKind = PlanKind | "commitment";
type FormId = OutcomeId | PlanId | `${OutcomeId}/${CommitmentId}`;

const slot = (kind: DraftKind, form: FormId) => `${kind}/${form}`;

export function keptPlanDraft<Draft = Partial<PlanDraft>>(
  person: ActorId,
  kind: DraftKind,
  form: FormId,
): Draft | undefined {
  const kept = projectDrafts(person).find(
    ({ projectSlot }) => projectSlot === slot(kind, form),
  );
  return kept && JSON.parse(kept.value);
}

export function keepPlanDraft<Draft = Partial<PlanDraft>>(
  person: ActorId,
  kind: DraftKind,
  form: FormId,
  draft?: Draft,
) {
  const projectSlot = slot(kind, form);
  keepProjectDraft(
    person,
    projectSlot,
    draft && { projectSlot, value: JSON.stringify(draft), original: "" },
  );
}

type PlanFilter = "withdrawn" | "linked";
export type ShownPlans = { rows: Planned[]; etag: string };

export function nullWhenSuspended(error: unknown): null {
  if (isProblem(error, "planning-suspended")) return null;
  throw error;
}

export async function readAll<Row>(
  read: (
    cursor?: string,
  ) => Promise<{ data: Row[]; etag: string; nextCursor: string | null }>,
) {
  let page = await read();
  const { etag } = page;
  const rows = [...page.data];
  while (page.nextCursor) {
    page = await read(page.nextCursor);
    rows.push(...page.data);
  }
  return { rows, etag };
}

async function readPlans(
  kind: PlanKind,
  home: OutcomeId,
  filter: PlanFilter | undefined,
  signal: AbortSignal,
): Promise<ShownPlans> {
  return readAll<Planned>((cursor) =>
    api.request(planKinds[kind].list, {
      params: { id: home },
      query: {
        limit: 200,
        cursor,
        ...(filter === "withdrawn" && { withdrawn: "true" as const }),
        ...(filter === "linked" && { linked: "true" as const }),
      },
      signal,
    }),
  );
}

export const plansQuery = (
  person: ActorId,
  kind: PlanKind,
  home: OutcomeId,
  filter?: PlanFilter,
) =>
  queryOptions({
    queryKey: [`${kind}s`, person, "list", home, filter ?? "own"],
    staleTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: async ({ client, signal }) => {
      const shown = await readPlans(kind, home, filter, signal).catch(
        nullWhenSuspended,
      );
      if (shown === null)
        client.setQueriesData({ queryKey: [`${kind}s`, person, "list"] }, null);
      return shown;
    },
  });

export const planQuery = (person: ActorId, kind: PlanKind, id: PlanId) =>
  queryOptions({
    queryKey: [`${kind}s`, person, "detail", id],
    staleTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: ({ signal }) =>
      api
        .request(planKinds[kind].get, { params: { id }, signal })
        .catch(nullWhenSuspended),
  });

export const linkedQuery = (person: ActorId, id: InitiativeId) =>
  queryOptions({
    queryKey: ["initiatives", person, "linked", id],
    staleTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: ({ signal }) =>
      api.requestAll(listInitiativeOutcomesRoute, {
        params: { id },
        query: { limit: 200 },
        signal,
      }),
  });
