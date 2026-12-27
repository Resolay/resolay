import { listEventsRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  focusManager,
  type Query,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { api, myTasksQueryKey, projectsQuery, viewQuery } from "./api.ts";
import { taskWritesUnderWay } from "./task-writes.ts";

const unknown = { lastSeq: Number.MAX_SAFE_INTEGER, firstLook: false };
const askedAgain = new WeakMap<Query, () => void>();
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

function concerns(client: QueryClient, query: Query, teams: string[]) {
  const [subject, scope, part] = query.queryKey;
  if (subject === "projects" || scope === "project" || scope === "of") {
    const key = subject === "projects" ? scope : part;
    const known = client.getQueryData(projectsQuery.queryKey);
    return !known?.some((team) => team.key === key && !teams.includes(team.id));
  }
  if (subject !== "views" && scope !== "view") return true;
  const id = subject === "views" ? scope : part;
  if (typeof id !== "string") return true;
  const view = client.getQueryData(viewQuery(id).queryKey);
  return !view?.teamId || teams.includes(view.teamId);
}

function readChanged(client: QueryClient, query: Query) {
  const pending = askedAgain.get(query);
  if (query.state.fetchStatus !== "idle") {
    if (pending) return;
    const stop = client.getQueryCache().subscribe((change) => {
      if (change.query !== query) return;
      if (change.type === "removed") return askedAgain.get(query)?.();
      if (change.type !== "updated") return;
      if (change.action.type === "fetch") askedAgain.get(query)?.();
      else if (query.state.fetchStatus === "idle" && !isBusy(client))
        readChanged(client, query);
    });
    askedAgain.set(query, () => {
      stop();
      askedAgain.delete(query);
    });
    return;
  }
  pending?.();
  query.invalidate();
  if (query.isActive() && !query.isStatic() && isFollowed(query))
    void query.fetch(undefined, { cancelRefetch: false }).catch(() => {});
}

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
    const answer = await api.request(listEventsRoute, {
      query: { after: held.lastSeq, changesOnly: "true" },
      signal: AbortSignal.timeout(10_000),
    });
    if (isBusy(client)) return held;
    const filter = { predicate: isFollowed };
    const teams = answer.changedTeamIds;
    for (const query of client.getQueryCache().findAll(filter)) {
      if (
        held.firstLook ||
        (query.state.fetchStatus === "idle" && askedAgain.has(query)) ||
        (answer.changed && (!teams || concerns(client, query, teams)))
      )
        readChanged(client, query);
    }
    return { lastSeq: answer.lastSeq, firstLook: held === unknown };
  },
  retry: false,
  refetchInterval: ({ state }) => (isProblem(state.error) ? 60_000 : 5_000),
  refetchOnWindowFocus: "always",
  refetchOnReconnect: "always",
});
