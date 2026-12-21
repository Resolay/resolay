import type { Outcome, User } from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import { meQuery, outcomeQuery, outcomesQuery } from "./api.ts";

const queues = new WeakMap<QueryClient, Promise<void>>();

export function showCreatedOutcome(
  client: QueryClient,
  outcome: Outcome,
  session: User | undefined,
  open: () => void,
): Promise<void> {
  const previous = queues.get(client) ?? Promise.resolve();
  const work = previous.then(async () => {
    const sameSession = () =>
      session !== undefined &&
      client.getQueryData(meQuery.queryKey) === session;
    if (!sameSession()) return;
    const query = outcomesQuery();
    await client.cancelQueries({ queryKey: query.queryKey, exact: true });
    if (!sameSession()) return;
    client.setQueryData(query.queryKey, (items) =>
      items?.some((item) => item.id === outcome.id)
        ? items
        : [outcome, ...(items ?? [])],
    );
    client.setQueryData(outcomeQuery(outcome.id).queryKey, outcome);
    open();
    void client.invalidateQueries({
      queryKey: query.queryKey,
      exact: true,
      refetchType: "none",
    });
    void client.fetchQuery(query).catch(() => {});
  });
  queues.set(
    client,
    work.catch(() => {}),
  );
  return work;
}
