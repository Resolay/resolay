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

const unknown = { lastSeq: Number.MAX_SAFE_INTEGER, readOnceMore: false };
export const readVisitKey = ["read-visit"];
const settingsPage = /^\/(settings|teams\/[^/]+\/settings)(\/|$)/i;
const openOverlay =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"])[data-state="open"], [data-link-popover]';

const isBusy = (client: QueryClient) =>
  !navigator.onLine ||
  !focusManager.isFocused() ||
  client.isMutating({
    predicate: ({ options }) => options.mutationKey !== readVisitKey,
  }) > 0 ||
  taskWritesUnderWay() ||
  settingsPage.test(location.pathname) ||
  document.querySelector(openOverlay) !== null;

const isFollowed = ({ queryKey: [subject, , part] }: Query) =>
  (subject === "actors" && /^\/agents\/?$/.test(location.pathname)) ||
  (/^(tasks|projects|favorites|joinable-teams|notifications|views)$/.test(
    `${subject}`,
  ) &&
    part !== "connection-events");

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
    let held = client.getQueryData<typeof unknown>(queryKey) ?? unknown;
    if (isBusy(client)) return held;
    void readAssignedAgain(client);
    const { lastSeq, changed = false } = await api.request(listEventsRoute, {
      query: { after: held.lastSeq, changesOnly: "true" },
      signal: AbortSignal.timeout(10_000),
    });
    held = client.getQueryData<typeof unknown>(queryKey) ?? held;
    if (isBusy(client)) return held;
    const filters = { predicate: isFollowed };
    if (changed || held.readOnceMore)
      void client.invalidateQueries(filters, { cancelRefetch: !changed });
    return { lastSeq, readOnceMore: changed || held === unknown };
  },
  retry: false,
  refetchInterval: ({ state }) => (state.status === "error" ? 60_000 : 5_000),
  refetchOnWindowFocus: "always",
  refetchOnReconnect: "always",
});

export const readAfterReconnect = (client: QueryClient) =>
  connectivity.subscribe(() => {
    if (connectivity.current() !== "online") return;
    const key = changesQuery.queryKey;
    client.setQueryData(key, (held) => held && { ...held, readOnceMore: true });
  });
