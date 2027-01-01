import {
  type ActorId,
  type CreateInitiative,
  getInitiativeRoute,
  type Initiative,
  type InitiativeId,
  listInitiativesRoute,
  type OutcomeId,
  type TaskId,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api.ts";
import { keepProjectDraft, projectDrafts } from "./unsent.ts";

export type InitiativeDraft = {
  name: string;
  goal: string;
  ownerId: ActorId | "";
  targetOn: string;
  taskIds: TaskId[];
  tag?: string | undefined;
  unclear?: boolean | undefined;
  sent?: { key: string; body: CreateInitiative } | undefined;
};

export const emptyInitiative: InitiativeDraft = {
  name: "",
  goal: "",
  ownerId: "",
  targetOn: "",
  taskIds: [],
};

const slot = (home: OutcomeId) => `initiative/${home}`;

export function keptInitiativeDraft(
  person: ActorId,
  home: OutcomeId,
): InitiativeDraft | undefined {
  const kept = projectDrafts(person).find(
    ({ projectSlot }) => projectSlot === slot(home),
  );
  return kept && JSON.parse(kept.value);
}

export function keepInitiativeDraft(
  person: ActorId,
  home: OutcomeId,
  draft?: InitiativeDraft,
) {
  const projectSlot = slot(home);
  keepProjectDraft(
    person,
    projectSlot,
    draft && { projectSlot, value: JSON.stringify(draft), original: "" },
  );
}

export type ShownInitiatives = { rows: Initiative[]; etag: string };

const closedKey = "resolay-planning-closed";

export function planningWasClosed() {
  try {
    return localStorage.getItem(closedKey) !== null;
  } catch {
    return false;
  }
}

function rememberPlanning(closed: boolean) {
  try {
    if (closed) localStorage.setItem(closedKey, "true");
    else localStorage.removeItem(closedKey);
  } catch {}
}

function nullWhenSuspended(error: unknown): null {
  if (isProblem(error, "planning-suspended")) return null;
  throw error;
}

async function readInitiatives(
  home: OutcomeId,
  signal: AbortSignal,
): Promise<ShownInitiatives> {
  const read = (cursor?: string) =>
    api.request(listInitiativesRoute, {
      params: { id: home },
      query: { limit: 200, cursor },
      signal,
    });
  let page = await read();
  const { etag } = page;
  const rows = [...page.data];
  while (page.nextCursor) {
    page = await read(page.nextCursor);
    rows.push(...page.data);
  }
  return { rows, etag };
}

export const initiativesQuery = (person: ActorId, home: OutcomeId) =>
  queryOptions({
    queryKey: ["initiatives", person, "list", home],
    staleTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: async ({ client, signal }) => {
      const shown = await readInitiatives(home, signal).catch(
        nullWhenSuspended,
      );
      rememberPlanning(shown === null);
      if (shown === null)
        client.setQueriesData(
          { queryKey: ["initiatives", person, "list"] },
          null,
        );
      return shown;
    },
  });

export const initiativeQuery = (person: ActorId, id: InitiativeId) =>
  queryOptions({
    queryKey: ["initiatives", person, "detail", id],
    staleTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: ({ signal }) =>
      api
        .request(getInitiativeRoute, { params: { id }, signal })
        .catch(nullWhenSuspended),
  });
