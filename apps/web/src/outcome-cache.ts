import type { ActorId, Outcome, OutcomeId } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import type { Query, QueryClient } from "@tanstack/react-query";
import type { Session } from "./api.ts";

export const outcomeListsKey = (userId: ActorId) =>
  ["outcomes", userId, "list"] as const;

export const outcomeDetailKey = (userId: ActorId, id: OutcomeId) =>
  ["outcomes", userId, "detail", id] as const;

export const outcomeTasksKey = (userId: ActorId, id: OutcomeId) =>
  ["tasks", "outcome", userId, id] as const;

const latestDetailAnswers = new WeakMap<Query, number>();
let requestOrder = 0;

export function startOutcomeRequest() {
  return ++requestOrder;
}

export function outcomeNotFound(error: unknown) {
  return isProblem(error) && error.status === 404;
}

function accessDenied(error: unknown) {
  return isProblem(error) && (error.status === 403 || error.status === 404);
}

function listFilter(userId: ActorId) {
  return { queryKey: outcomeListsKey(userId) };
}

function evictOutcomeFromLists(
  client: QueryClient,
  userId: ActorId,
  id: OutcomeId,
) {
  const lists = listFilter(userId);
  void client.cancelQueries(lists);
  client.removeQueries({
    ...lists,
    predicate: (query) => query.state.status === "error",
  });
  client.setQueriesData<Outcome[]>(lists, (items) =>
    items?.some((item) => item.id === id)
      ? items.filter((item) => item.id !== id)
      : undefined,
  );
}

function hidesTeams(shown: Outcome | undefined, next: Outcome) {
  return shown?.teams.some(
    (team) => !next.teams.some(({ id }) => id === team.id),
  );
}

function evictWiderOutcomeRows(
  client: QueryClient,
  userId: ActorId,
  shown: Outcome | undefined,
  next: Outcome,
) {
  const lists = listFilter(userId);
  if (
    hidesTeams(shown, next) ||
    client.getQueriesData<Outcome[]>(lists).some(([, items]) =>
      hidesTeams(
        items?.find((item) => item.id === next.id),
        next,
      ),
    )
  ) {
    evictOutcomeFromLists(client, userId, next.id);
    return true;
  }
  return false;
}

export async function readOutcome(
  client: QueryClient,
  session: Session,
  userId: ActorId,
  id: OutcomeId,
  signal: AbortSignal,
  load: () => Promise<Outcome>,
): Promise<Outcome> {
  const order = startOutcomeRequest();
  const queryKey = outcomeDetailKey(userId, id);
  const query = client.getQueryCache().find({ queryKey, exact: true });
  const isCurrentRead = () =>
    !signal.aborted && session?.userId === userId && session.isCurrent();
  let next: Outcome;
  try {
    next = await load();
  } catch (error) {
    if (accessDenied(error) && isCurrentRead()) {
      if (query) latestDetailAnswers.set(query, order);
      evictOutcomeFromLists(client, userId, id);
      void client.invalidateQueries(listFilter(userId));
    }
    throw error;
  }
  if (!isCurrentRead()) return next;
  if (query) latestDetailAnswers.set(query, order);
  const shown = client.getQueryData<Outcome>(queryKey);
  if (evictWiderOutcomeRows(client, userId, shown, next))
    void client.invalidateQueries(listFilter(userId));
  if (shown && shown.version > next.version) {
    if (!hidesTeams(shown, next)) return shown;
    return {
      ...shown,
      teams: next.teams,
      taskCounts: next.taskCounts,
      progress: next.progress,
      leadTeamId: next.teams.some(({ id }) => id === shown.leadTeamId)
        ? shown.leadTeamId
        : null,
    };
  }
  return next;
}

export async function refreshOutcomeAfterWrite(
  client: QueryClient,
  session: Session,
  id: OutcomeId,
  leave: () => void,
) {
  if (!session?.isCurrent()) return;
  const detail = {
    queryKey: outcomeDetailKey(session.userId, id),
    exact: true,
  };
  await client.invalidateQueries({ ...detail, refetchType: "all" });
  if (
    !session.isCurrent() ||
    !outcomeNotFound(client.getQueryState(detail.queryKey)?.error)
  )
    return;
  client.removeQueries(detail);
  client.removeQueries({ queryKey: outcomeTasksKey(session.userId, id) });
  leave();
}

export async function showSavedOutcome(
  client: QueryClient,
  session: Session,
  id: OutcomeId,
  order: number,
  next: Outcome | undefined,
  leave: () => void,
) {
  if (!session?.isCurrent()) return;
  const detail = {
    queryKey: outcomeDetailKey(session.userId, id),
    exact: true,
  };
  if (next) {
    await client.cancelQueries(detail);
    if (!session.isCurrent()) return;
    const query = client.getQueryCache().find(detail);
    const shown = client.getQueryData<Outcome>(detail.queryKey);
    if (
      query &&
      order > (latestDetailAnswers.get(query) ?? 0) &&
      !accessDenied(query.state.error) &&
      (!shown || shown.version <= next.version)
    ) {
      latestDetailAnswers.set(query, order);
      evictWiderOutcomeRows(client, session.userId, shown, next);
      client.setQueryData(detail.queryKey, next);
    }
  }
  void client.invalidateQueries(listFilter(session.userId));
  await refreshOutcomeAfterWrite(client, session, id, leave);
}
