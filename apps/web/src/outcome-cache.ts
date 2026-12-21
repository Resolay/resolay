import type { Outcome, OutcomeId } from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import {
  outcomeListsKey,
  outcomeQuery,
  outcomeTasksKey,
  type Session,
} from "./api.ts";

export async function showSavedOutcome(
  client: QueryClient,
  session: Session,
  id: OutcomeId,
  next: Outcome | undefined,
  leave: () => void,
) {
  if (!session?.isCurrent()) return;
  const detail = { queryKey: outcomeQuery(session.userId, id).queryKey };
  const lists = { queryKey: outcomeListsKey(session.userId) };
  const tasks = { queryKey: outcomeTasksKey(session.userId, id) };
  await Promise.all([
    client.cancelQueries(detail),
    client.cancelQueries(lists),
    next ? undefined : client.cancelQueries(tasks),
  ]);
  if (!session.isCurrent()) return;
  if (next) {
    client.setQueryData(detail.queryKey, (shown) =>
      shown && shown.version > next.version ? shown : next,
    );
  } else {
    client.removeQueries(detail);
    client.removeQueries(tasks);
    client.removeQueries({
      ...lists,
      predicate: (query) => query.state.status === "error",
    });
    client.setQueriesData<Outcome[]>(lists, (items) =>
      items?.filter((item) => item.id !== id),
    );
  }
  void client.invalidateQueries(lists);
  if (!next) leave();
}
