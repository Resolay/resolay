import type { Outcome } from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import {
  outcomeListsKey,
  outcomeQuery,
  outcomesQuery,
  type Session,
} from "./api.ts";

const queues = new WeakMap<QueryClient, Promise<void>>();

export function showCreatedOutcome(
  client: QueryClient,
  outcome: Outcome,
  session: Session,
  open: () => void,
): Promise<void> {
  const previous = queues.get(client) ?? Promise.resolve();
  const work = previous.then(async () => {
    if (!session?.isCurrent()) return;
    const query = outcomesQuery(session.userId);
    const lists = { queryKey: outcomeListsKey(session.userId) };
    const detail = outcomeQuery(session.userId, outcome.id);
    await Promise.all([
      client.cancelQueries(lists),
      client.cancelQueries({ queryKey: detail.queryKey }),
    ]);
    if (!session.isCurrent()) return;
    client.setQueryData(query.queryKey, (items) =>
      items?.some((item) => item.id === outcome.id)
        ? items
        : [outcome, ...(items ?? [])],
    );
    client.setQueryData(detail.queryKey, (shown) => shown ?? outcome);
    open();
    void client.invalidateQueries(lists);
    void client.fetchQuery(query).catch(() => {});
  });
  queues.set(
    client,
    work.catch(() => {}),
  );
  return work;
}
