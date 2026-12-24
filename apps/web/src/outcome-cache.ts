import type { ActorId, Outcome, OutcomeId } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import type { Session } from "./api.ts";

export type ShownOutcome = Outcome & { teamsUnread?: boolean };

export const outcomeListsKey = (userId: ActorId) =>
  ["outcomes", userId, "list"] as const;

const outcomeDetailsKey = (userId: ActorId) =>
  ["outcomes", userId, "detail"] as const;

export const outcomeDetailKey = (userId: ActorId, id: OutcomeId) =>
  [...outcomeDetailsKey(userId), id] as const;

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
  reading?: Query,
) {
  const lists = {
    ...listFilter(userId),
    predicate: (query: Query) => query !== reading,
  };
  void client.cancelQueries(lists);
  client.removeQueries({
    ...lists,
    predicate: (query) => query !== reading && query.state.status === "error",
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

function forgetLostTeams(
  client: QueryClient,
  userId: ActorId,
  reading: Query | undefined,
  answers: readonly Pick<Outcome, "id" | "teams">[],
) {
  const details = { queryKey: outcomeDetailsKey(userId) };
  const answered = new Map(
    answers.map(({ id, teams }) => [id, new Set(teams.map((team) => team.id))]),
  );
  const lost = new Set(
    [
      ...client.getQueriesData<Outcome>(details).map(([, shown]) => shown),
      ...client
        .getQueriesData<Outcome[]>(listFilter(userId))
        .flatMap(([, rows]) => rows),
    ].flatMap((shown) => {
      const visible = shown && answered.get(shown.id);
      return visible
        ? shown.teams.map(({ id }) => id).filter((id) => !visible.has(id))
        : [];
    }),
  );
  if (!lost.size) return;
  const hidden = (shown: Outcome | undefined) =>
    shown?.teams.some((team) => lost.has(team.id)) ?? false;
  evictRows(client, userId, hidden, reading);
  void client.resetQueries({
    ...details,
    predicate: (query) =>
      query !== reading && hidden(query.state.data as Outcome | undefined),
  });
  void client.invalidateQueries({ queryKey: ["projects"], exact: true });
}

function seenThrough(outcome: Outcome, visible: Outcome): ShownOutcome {
  return {
    ...outcome,
    teams: visible.teams,
    teamsUnread: true,
    taskCounts: visible.taskCounts,
    progress: visible.progress,
    leadTeamId: visible.teams.some((team) => team.id === outcome.leadTeamId)
      ? outcome.leadTeamId
      : null,
  };
}

export async function readOutcomes(
  client: QueryClient,
  session: Session,
  userId: ActorId,
  queryKey: QueryKey,
  signal: AbortSignal,
  load: () => Promise<Outcome[]>,
) {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  const rows = await load();
  if (!signal.aborted && session?.userId === userId && session.isCurrent())
    forgetLostTeams(client, userId, query, rows);
  return rows;
}

export async function readOutcome(
  client: QueryClient,
  session: Session,
  userId: ActorId,
  id: OutcomeId,
  signal: AbortSignal,
  load: () => Promise<Outcome>,
): Promise<ShownOutcome> {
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
      if (!standingDenials.has(query))
        forgetLostTeams(client, userId, query, [{ id, teams: [] }]);
      standingDenials.set(query, error);
      forgetTasksAndRows(client, userId, id);
      throw error;
    }
    throw standingDenials.get(query) ?? error;
  }
  if (!isCurrentRead()) return next;
  if (query) standingDenials.delete(query);
  const shown = client.getQueryData<Outcome>(queryKey);
  forgetLostTeams(client, userId, query, [next]);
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
  const detail = { queryKey, exact: true };
  void client.cancelQueries(detail);
  await client.invalidateQueries({ ...detail, refetchType: "all" });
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
    shown &&
    !accessDenied(query.state.error) &&
    shown.version <= saved.version
  )
    client.setQueryData(queryKey, seenThrough(saved, shown));
  void client.invalidateQueries(listFilter(session.userId));
  await refreshOutcomeAfterWrite(client, session, id, leave);
}
