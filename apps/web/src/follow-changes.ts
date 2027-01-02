import { listEventsRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  focusManager,
  type Query,
  QueryClient,
  type QueryPersister,
  queryOptions,
} from "@tanstack/react-query";
import {
  api,
  holderMentionsQuery,
  meQuery,
  myTasksQueryKey,
  networkFailures,
  savedReads,
} from "./api.ts";
import { connectivity } from "./connectivity.ts";
import { taskWritesUnderWay } from "./task-writes.ts";

const unknown = { lastSeq: Number.MAX_SAFE_INTEGER, readOnceMore: true };
const owed = new WeakMap<Query, object>();
const reconnected = new WeakSet<QueryClient>();

export const rememberRead: QueryPersister = async (read, context, query) => {
  const debt = owed.get(query);
  if (!debt) return read(context);
  const { signal } = context;
  savedReads.delete(signal);
  const result = await (async () => read(context))().catch((error: unknown) => {
    if (owed.get(query) !== debt || !isProblem(error)) throw error;
    if (error.status >= 400 && error.status < 500) owed.delete(query);
    throw error;
  });
  if (signal.aborted || savedReads.has(signal)) return result;
  if (owed.get(query) === debt && result !== undefined) owed.delete(query);
  return result;
};
export const readVisitKey = ["read-visit"];
const settingsPage = /^\/(settings|teams\/[^/]+\/settings)(\/|$)/i;
const openOverlay =
  ':is([role="dialog"]:not(:has([data-peek])), [role="alertdialog"], [role="menu"])[data-state="open"], [data-link-popover]';

const isBusy = (client: QueryClient) =>
  !navigator.onLine ||
  !focusManager.isFocused() ||
  client.isMutating({
    predicate: ({ options }) => options.mutationKey !== readVisitKey,
  }) > 0 ||
  taskWritesUnderWay() ||
  settingsPage.test(location.pathname) ||
  document.querySelector(openOverlay) !== null;

export const isFollowed = ({ queryKey: [subject, , part] }: Query) =>
  /^(actors|tasks|projects|outcomes|initiatives|milestones|favorites|joinable-teams|deleted-teams|notifications|views)$/.test(
    `${subject}`,
  ) && part !== "connection-events";

const readAssignedAgain = (client: QueryClient) =>
  client.refetchQueries(
    {
      queryKey: [...myTasksQueryKey, [{ assignee: "me" }]],
      type: "active",
      predicate: ({ state: { dataUpdatedAt, errorUpdatedAt } }) =>
        Date.now() - Math.max(dataUpdatedAt, errorUpdatedAt) > 25_000,
    },
    { cancelRefetch: false },
  );

const restartWait = (error: unknown) =>
  isProblem(error) && [502, 503, 504].includes(error.status)
    ? Math.min(60_000, (error.retryAfterSeconds ?? 0) * 1000)
    : null;

const pollOnReturn = ({
  state: { error, errorUpdatedAt },
}: {
  state: Pick<Query["state"], "error" | "errorUpdatedAt">;
}) => Date.now() >= errorUpdatedAt + (restartWait(error) ?? 0) && "always";

export const changesQuery = queryOptions({
  queryKey: ["changes"],
  queryFn: async ({ client, queryKey }) => {
    let held = client.getQueryData<typeof unknown>(queryKey) ?? unknown;
    if (isBusy(client)) return held;
    void readAssignedAgain(client);
    const { lastSeq, changed = false } = await api.request(listEventsRoute, {
      query: { after: held.lastSeq, changesOnly: "true" },
      signal: AbortSignal.timeout(10_000),
    });
    held = client.getQueryData<typeof unknown>(queryKey) ?? held;
    if (isBusy(client)) return held;
    const readOnceMore = reconnected.delete(client) || held.readOnceMore;
    const filters = { predicate: isFollowed };
    for (const query of client.getQueryCache().findAll(filters)) {
      const active = query.isActive() && !query.isStatic();
      if (changed || readOnceMore) {
        query.invalidate();
        if (active) owed.set(query, {});
      }
      if (active && owed.has(query) && query.state.fetchStatus === "idle")
        void query.fetch().catch(() => {});
    }
    return { lastSeq, readOnceMore: false };
  },
  retry: false,
  refetchInterval: ({ state: { error } }) => {
    const wait = restartWait(error);
    if (wait !== null) return Math.max(5_000, wait);
    const timedOut =
      error instanceof DOMException && error.name === "TimeoutError";
    return error && !networkFailures.has(error) && !timedOut ? 60_000 : 5_000;
  },
  refetchOnWindowFocus: pollOnReturn,
  refetchOnReconnect: pollOnReturn,
});

export const readAfterReconnect = (client: QueryClient) =>
  connectivity.subscribe(() => {
    if (connectivity.current() !== "online") return;
    reconnected.add(client);
    void client.refetchQueries(
      {
        queryKey: holderMentionsQuery.queryKey,
        type: "active",
        predicate: ({ state }) =>
          state.data === undefined &&
          state.error !== null &&
          networkFailures.has(state.error),
      },
      { cancelRefetch: false },
    );
  });

export async function readAgainUnderControl(client: QueryClient) {
  const cache = client.getQueryCache();
  const again = new QueryClient({ defaultOptions: client.getDefaultOptions() });
  const readAgain = async ({ options, queryKey }: Query) => {
    const { queryFn } = options;
    const pageParam =
      "initialPageParam" in options ? options.initialPageParam : undefined;
    if (typeof queryFn === "function")
      await again.fetchQuery({
        queryKey,
        queryFn: (context) => queryFn({ ...context, pageParam }),
      });
  };
  const readsUnderWay = () =>
    Promise.allSettled(cache.getAll().map(({ promise }) => promise));
  await readsUnderWay();
  const me = cache.find(meQuery);
  if (me?.state.data) await readAgain(me);
  await readsUnderWay();
  const shown = ({ state }: Query) => state.data !== undefined;
  await Promise.allSettled(
    cache.findAll({ predicate: shown }).map((query) => readAgain(query)),
  );
  again.clear();
}
