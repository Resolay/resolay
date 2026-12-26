import { listEventsRoute } from "@resolay/schema";
import {
  focusManager,
  type Query,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { api, myTasksQueryKey } from "./api.ts";
import { connectivity } from "./connectivity.ts";
import { taskWritesUnderWay } from "./task-writes.ts";

let answers = 0;
new PerformanceObserver((finished) => {
  for (const { name } of finished.getEntries())
    if (/\/api\/v1\/(?!events)/.test(name)) answers += 1;
}).observe({ type: "resource" });
let connectionChanged = false;
connectivity.subscribe(() => {
  connectionChanged = true;
});

const none = new Map<Query, Promise<unknown> | boolean>();
const unknown = { lastSeq: Number.MAX_SAFE_INTEGER, answers, pending: none };
const settingsPage = /^\/(settings|teams\/[^/]+\/settings)(\/|$)/i;
const openOverlay =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"])[data-state="open"], [data-link-popover]';

const isBusy = (client: QueryClient) =>
  !navigator.onLine ||
  !focusManager.isFocused() ||
  client.isMutating() > 0 ||
  taskWritesUnderWay() ||
  settingsPage.test(location.pathname) ||
  document.querySelector(openOverlay) !== null;

const isFollowed = ({ queryKey: [subject, , part] }: Query) =>
  /^(tasks|projects|joinable-teams|notifications|views)$/.test(`${subject}`) &&
  part !== "connection-events";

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

export const changesQuery = queryOptions({
  queryKey: ["changes"],
  queryFn: async ({ client, queryKey }) => {
    const held = client.getQueryData<typeof unknown>(queryKey) ?? unknown;
    if (isBusy(client)) return held;
    void readAssignedAgain(client);
    const { lastSeq, changed = false } = await api.request(listEventsRoute, {
      query: { after: held.lastSeq, changesOnly: "true" },
      signal: AbortSignal.timeout(10_000),
    });
    if (isBusy(client)) return held;
    const pending: typeof none = new Map();
    const isDue = (query: Query) => {
      const { data, fetchStatus, isInvalidated } = query.state;
      const before = held.pending.get(query);
      if (before === undefined) return false;
      const isOutdated = before !== false || connectionChanged;
      const isInbox = query.queryKey[0] === "notifications";
      if (fetchStatus === "idle") return isOutdated || isInvalidated || isInbox;
      const isStuck = before === query.promise || answers === held.answers;
      if (!isStuck || data === undefined) pending.set(query, isOutdated);
      return isStuck;
    };
    const followed = client.getQueryCache().findAll({ predicate: isFollowed });
    if (changed || held === unknown)
      for (const query of followed)
        pending.set(query, query.promise ?? held === unknown);
    const predicate = changed ? isFollowed : isDue;
    void client.invalidateQueries({ predicate }, { cancelRefetch: !changed });
    connectionChanged = false;
    return { lastSeq, answers, pending };
  },
  retry: false,
  refetchInterval: ({ state }) => (state.status === "error" ? 60_000 : 5_000),
  refetchOnWindowFocus: "always",
  refetchOnReconnect: "always",
});
