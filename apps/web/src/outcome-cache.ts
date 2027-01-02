import type { ActorId, Initiative, Outcome, OutcomeId } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import { type Session, savedReads } from "./api.ts";

export type ShownOutcome = Outcome & { teamsUnread?: boolean };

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

const linkedLists = (userId: ActorId) => ({
  queryKey: ["initiatives", userId, "list"],
  predicate: ({ queryKey }: Query) => queryKey[4] === "linked",
});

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
  const linked = linkedLists(userId);
  void client.cancelQueries(linked);
  client.setQueriesData<{ rows: Initiative[] } | null>(
    linked,
    (shown) =>
      shown && {
        ...shown,
        rows: shown.rows.filter((row) => row.homeOutcomeId !== id),
      },
  );
  void client.invalidateQueries(linked);
}

function forgetOutcome(client: QueryClient, userId: ActorId, id: OutcomeId) {
  const detail = { queryKey: outcomeDetailKey(userId, id), exact: true };
  void client.cancelQueries(detail);
  client.removeQueries(detail);
  forgetTasksAndRows(client, userId, id);
}

function readAgainAfterLoss(
  client: QueryClient,
  userId: ActorId,
  reading: Query | undefined,
  answers: readonly Pick<Outcome, "id" | "teams">[],
) {
  const all = { queryKey: ["outcomes", userId] };
  const answered = new Map(
    answers.map(({ id, teams }) => [id, new Set(teams.map((team) => team.id))]),
  );
  const lost = client
    .getQueriesData<Outcome | Outcome[]>(all)
    .flatMap(([, shown]) => shown ?? [])
    .some(({ id, teams }) => {
      const visible = answered.get(id);
      return visible && teams.some((team) => !visible.has(team.id));
    });
  if (!lost) return;
  const others = { ...all, predicate: (query: Query) => query !== reading };
  void client.cancelQueries(others);
  client.removeQueries({ ...others, type: "inactive" });
  void client.resetQueries({ ...others, ...listFilter(userId) });
  void client.invalidateQueries(others);
  void client.invalidateQueries({ queryKey: ["projects"], exact: true });
}

function seenThrough(outcome: Outcome, visible: Outcome): ShownOutcome {
  return {
    ...outcome,
    teams: visible.teams,
    teamsUnread: true,
    taskCounts: visible.taskCounts,
    progress: visible.progress,
    ...(visible.overdueCount !== undefined && {
      overdueCount: visible.overdueCount,
    }),
    ...(visible.blockedCount !== undefined && {
      blockedCount: visible.blockedCount,
    }),
    ...(visible.completedLast7Days !== undefined && {
      completedLast7Days: visible.completedLast7Days,
    }),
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
  if (!signal.aborted && session?.userId === userId && session.isCurrent()) {
    if (savedReads.has(signal))
      return client.getQueryData<Outcome[]>(queryKey) ?? rows;
    const kept = new Set(rows.map(({ id }) => id));
    const gone = (client.getQueryData<Outcome[]>(queryKey) ?? [])
      .filter(({ id }) => !kept.has(id))
      .map(({ id }) => ({ id, teams: [] }));
    readAgainAfterLoss(client, userId, query, [...rows, ...gone]);
    if (gone.length) void client.invalidateQueries(linkedLists(userId));
  }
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
        readAgainAfterLoss(client, userId, query, [{ id, teams: [] }]);
      standingDenials.set(query, error);
      forgetTasksAndRows(client, userId, id);
      throw error;
    }
    throw standingDenials.get(query) ?? error;
  }
  if (!isCurrentRead()) return next;
  const shown = client.getQueryData<Outcome>(queryKey);
  if (savedReads.has(signal)) {
    const denial = query && standingDenials.get(query);
    if (denial) throw denial;
    if (shown && shown.version > next.version)
      throw new Error("The latest project could not load.");
    return shown ?? next;
  }
  if (query) standingDenials.delete(query);
  readAgainAfterLoss(client, userId, query, [next]);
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
    shown &&
    !accessDenied(query.state.error) &&
    shown.version <= saved.version
  )
    client.setQueryData(queryKey, seenThrough(saved, shown));
  void client.invalidateQueries(listFilter(session.userId));
  await refreshOutcomeAfterWrite(client, session, id, leave);
}
