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

const standingDenials = new WeakMap<Query, unknown>();

export function outcomeNotFound(error: unknown) {
  return isProblem(error) && error.status === 404;
}

function accessDenied(error: unknown) {
  return isProblem(error) && (error.status === 403 || error.status === 404);
}

function listFilter(userId: ActorId) {
  return { queryKey: outcomeListsKey(userId) };
}

function evictRows(
  client: QueryClient,
  userId: ActorId,
  hidden: (row: Outcome) => boolean,
) {
  const lists = listFilter(userId);
  void client.cancelQueries(lists);
  client.removeQueries({
    ...lists,
    predicate: (query) => query.state.status === "error",
  });
  client.setQueriesData<Outcome[]>(lists, (rows) =>
    rows?.some(hidden) ? rows.filter((row) => !hidden(row)) : undefined,
  );
  void client.invalidateQueries(lists);
}

function forgetTasksAndRows(
  client: QueryClient,
  userId: ActorId,
  id: OutcomeId,
) {
  const tasks = { queryKey: outcomeTasksKey(userId, id) };
  void client.cancelQueries(tasks);
  client.removeQueries(tasks);
  evictRows(client, userId, (row) => row.id === id);
}

function forgetOutcome(client: QueryClient, userId: ActorId, id: OutcomeId) {
  const detail = { queryKey: outcomeDetailKey(userId, id), exact: true };
  void client.cancelQueries(detail);
  client.removeQueries(detail);
  forgetTasksAndRows(client, userId, id);
}

function teamsNoLongerVisible(
  client: QueryClient,
  userId: ActorId,
  shown: Outcome | undefined,
  next: Outcome,
) {
  const cachedRows = client
    .getQueriesData<Outcome[]>(listFilter(userId))
    .flatMap(([, rows]) => rows?.filter((row) => row.id === next.id) ?? []);
  const lost = new Set(
    [shown, ...cachedRows].flatMap((outcome) =>
      (outcome?.teams ?? []).map((team) => team.id),
    ),
  );
  for (const team of next.teams) lost.delete(team.id);
  return lost;
}

function seenThrough(outcome: Outcome, visible: Outcome): Outcome {
  return {
    ...outcome,
    teams: visible.teams,
    taskCounts: visible.taskCounts,
    progress: visible.progress,
    leadTeamId: visible.teams.some((team) => team.id === outcome.leadTeamId)
      ? outcome.leadTeamId
      : null,
  };
}

export async function readOutcome(
  client: QueryClient,
  session: Session,
  userId: ActorId,
  id: OutcomeId,
  signal: AbortSignal,
  load: () => Promise<Outcome>,
): Promise<Outcome> {
  const queryKey = outcomeDetailKey(userId, id);
  const query = client.getQueryCache().find({ queryKey, exact: true });
  const isCurrentRead = () =>
    !signal.aborted && session?.userId === userId && session.isCurrent();
  let next: Outcome;
  try {
    next = await load();
  } catch (error) {
    if (!isCurrentRead() || !query) throw error;
    if (accessDenied(error)) {
      standingDenials.set(query, error);
      forgetTasksAndRows(client, userId, id);
      throw error;
    }
    throw standingDenials.get(query) ?? error;
  }
  if (!isCurrentRead()) return next;
  if (query) standingDenials.delete(query);
  const shown = client.getQueryData<Outcome>(queryKey);
  const lost = teamsNoLongerVisible(client, userId, shown, next);
  if (lost.size)
    evictRows(client, userId, (row) =>
      row.teams.some((team) => lost.has(team.id)),
    );
  return shown && shown.version > next.version
    ? seenThrough(shown, next)
    : next;
}

export async function refreshOutcomeAfterWrite(
  client: QueryClient,
  session: Session,
  id: OutcomeId,
  leave: () => void,
) {
  if (!session?.isCurrent()) return;
  const queryKey = outcomeDetailKey(session.userId, id);
  await client.invalidateQueries({ queryKey, exact: true, refetchType: "all" });
  if (
    !session.isCurrent() ||
    !outcomeNotFound(client.getQueryState(queryKey)?.error)
  )
    return;
  forgetOutcome(client, session.userId, id);
  leave();
}

export async function showSavedOutcome(
  client: QueryClient,
  session: Session,
  id: OutcomeId,
  saved: Outcome | undefined,
  leave: () => void,
) {
  if (!session?.isCurrent()) return;
  if (!saved) {
    forgetOutcome(client, session.userId, id);
    leave();
    return;
  }
  const queryKey = outcomeDetailKey(session.userId, id);
  const query = client.getQueryCache().find<Outcome>({ queryKey, exact: true });
  const shown = query?.state.data;
  if (
    query?.state.status === "success" &&
    shown &&
    shown.version <= saved.version
  )
    client.setQueryData(queryKey, seenThrough(saved, shown));
  void client.invalidateQueries(listFilter(session.userId));
  await refreshOutcomeAfterWrite(client, session, id, leave);
}
