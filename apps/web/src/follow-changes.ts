import { listEventsRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  focusManager,
  type Query,
  type QueryClient,
  type QueryPersister,
  queryOptions,
} from "@tanstack/react-query";
import {
  api,
  holderMentionsQuery,
  myTasksQueryKey,
  networkFailures,
  savedReads,
} from "./api.ts";
import { connectivity } from "./connectivity.ts";
import { taskBatches, taskWritesUnderWay } from "./task-writes.ts";

const unknown = { lastSeq: Number.MAX_SAFE_INTEGER, readOnceMore: true };
const owed = new WeakMap<Query, object>();
const reconnected = new WeakSet<QueryClient>();
const batchReadsThrough = new WeakMap<QueryClient, number>();
const batchReads = ({ queryKey: [subject] }: Query) =>
  subject === "tasks" || subject === "outcomes";

async function eventHead() {
  const limit = 200;
  const since = new Date().toISOString();
  const signal = AbortSignal.timeout(10_000);
  let after: number | undefined;
  for (;;) {
    const page = await api.request(listEventsRoute, {
      query: { after, since, limit, types: "task.created" },
      signal,
    });
    if (page.data.length < limit) return page.lastSeq;
    after = page.lastSeq;
  }
}

export function beginTaskBatch(client: QueryClient, isCurrent: () => boolean) {
  const running = taskBatches.get(client);
  const batch = running?.pending ? running : { pending: 0 };
  taskBatches.set(client, batch);
  if (batch.pending++ === 0) void client.cancelQueries(changesQuery);
  return async (afterRead?: () => void) => {
    const current = () => taskBatches.get(client) === batch;
    --batch.pending;
    try {
      if (batch.pending || !isCurrent()) return;
      const head = await eventHead().catch(() => undefined);
      if (!current() || !isCurrent()) return;
      if (head !== undefined) batchReadsThrough.set(client, head);
      for (const query of client
        .getQueryCache()
        .findAll({ predicate: batchReads, type: "active" }))
        owed.set(query, {});
      await client.invalidateQueries({ predicate: batchReads });
    } finally {
      try {
        afterRead?.();
      } finally {
        if (current() && !batch.pending) taskBatches.delete(client);
      }
    }
  };
}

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
  taskBatches.has(client) ||
  taskWritesUnderWay() ||
  settingsPage.test(location.pathname) ||
  document.querySelector(openOverlay) !== null;

export const isFollowed = ({ queryKey: [subject, , part] }: Query) =>
  /^(actors|tasks|projects|outcomes|favorites|joinable-teams|deleted-teams|notifications|views)$/.test(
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
  queryFn: async ({ client, queryKey, signal }) => {
    let held = client.getQueryData<typeof unknown>(queryKey) ?? unknown;
    if (isBusy(client)) return held;
    void readAssignedAgain(client);
    const check = (after: number) =>
      api.request(listEventsRoute, {
        query: { after, changesOnly: "true" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    const through = batchReadsThrough.get(client);
    const { lastSeq, changed = false } = await check(held.lastSeq);
    const tasksChanged =
      changed && through !== undefined && held.lastSeq < through
        ? (await check(through)).changed
        : changed;
    held = client.getQueryData<typeof unknown>(queryKey) ?? held;
    if (signal.aborted || isBusy(client)) return held;
    if (through !== undefined && lastSeq >= through)
      batchReadsThrough.delete(client);
    const rejoined = reconnected.delete(client);
    const readOnceMore = rejoined || held.readOnceMore;
    const filters = { predicate: isFollowed };
    for (const query of client.getQueryCache().findAll(filters)) {
      const active = query.isActive() && !query.isStatic();
      if (
        batchReads(query) && through !== undefined
          ? tasksChanged || rejoined
          : changed || readOnceMore
      ) {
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
