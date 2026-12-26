import { type EventsPage, listEventsRoute } from "@resolay/schema";
import {
  focusManager,
  type Query,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { api, myTasksQueryKey, projectsQuery } from "./api.ts";
import { connectivity } from "./connectivity.ts";
import { lastAnswerTo, taskWritesUnderWay } from "./task-writes.ts";

type Held = { lastSeq: number; losses: number; needed: Map<Query, number> };
const unknown: Held = {
  lastSeq: Number.MAX_SAFE_INTEGER,
  losses: 0,
  needed: new Map(),
};
const beganAt = new WeakMap<Query, number>();
let moment = 0;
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

function touches(client: QueryClient, { changed, teamIds }: EventsPage) {
  const teams = client.getQueryData(projectsQuery.queryKey);
  return ({ queryKey: [subject, part, team] }: Query) => {
    const key = subject === "projects" ? part : part === "project" && team;
    const id = teams?.find((each) => each.key === key)?.id;
    return changed === true && (!teamIds || !id || teamIds.includes(id));
  };
}

function readAgain(
  client: QueryClient,
  held: Held,
  answer: EventsPage,
  lookedAt: number,
): Held {
  const losses = connectivity.losses();
  const lost = held.needed.size > 0 && losses !== held.losses;
  const isTouched = touches(client, answer);
  const needed: Held["needed"] = new Map();
  const cache = client.getQueryCache();
  if (held === unknown)
    cache.subscribe((event) => {
      if (event.type === "updated" && event.action.type === "fetch")
        beganAt.set(event.query, ++moment);
    });
  for (const query of cache.findAll({ predicate: isFollowed })) {
    const { state } = query;
    const running = state.fetchStatus !== "idle";
    const since = held.needed.get(query);
    const touched = isTouched(query);
    const beganBefore = (then = 0) => (beganAt.get(query) ?? 0) < then;
    const again =
      lost ||
      beganBefore(since) ||
      (since !== undefined && state.fetchFailureCount > 0) ||
      (since !== undefined && running && lastAnswerTo(query) <= lookedAt);
    const now = ++moment;
    if (touched || again) {
      const whole = again || state.isInvalidated || state.error;
      const meta: object = whole ? {} : { taskIds: answer.taskIds };
      query.invalidate();
      if (query.isActive())
        query
          .fetch(undefined, { cancelRefetch: !touched, meta })
          .catch(() => {});
    }
    if (touched || held === unknown) needed.set(query, now);
    else if (since && running && (!again || beganBefore(now)))
      needed.set(query, since);
  }
  return { lastSeq: answer.lastSeq, losses, needed };
}

export const changesQuery = queryOptions({
  queryKey: ["changes"],
  queryFn: async ({ client, queryKey }) => {
    const held = client.getQueryData<Held>(queryKey) ?? unknown;
    if (isBusy(client)) return held;
    void readAssignedAgain(client);
    const answer = await api.request(listEventsRoute, {
      query: { after: held.lastSeq, changesOnly: "true" },
      signal: AbortSignal.timeout(10_000),
    });
    if (isBusy(client)) return held;
    const lookedAt = client.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
    return readAgain(client, held, answer, lookedAt);
  },
  retry: false,
  refetchInterval: ({ state }) => (state.status === "error" ? 60_000 : 5_000),
  refetchOnWindowFocus: "always",
  refetchOnReconnect: "always",
});
