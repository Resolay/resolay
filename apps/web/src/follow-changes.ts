import { listEventsRoute } from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import {
  focusManager,
  type Query,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { api, savedAnswers } from "./api.ts";
import { taskWritesUnderWay } from "./task-writes.ts";

type Known = { lastSeq: number; notificationsDue: boolean };

const endOfTheLog = Number.MAX_SAFE_INTEGER;
const settingsPage = /^\/(settings|teams\/[^/]+\/settings)(\/|$)/;
const openOverlay =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"])[data-state="open"]';
let failures = 0;

function throwIfThePageMustWait(client: QueryClient): void {
  const free =
    navigator.onLine &&
    focusManager.isFocused() &&
    client.isMutating() === 0 &&
    !taskWritesUnderWay() &&
    !settingsPage.test(location.pathname) &&
    document.querySelector(openOverlay) === null;
  if (free) return;
  failures = 0;
  throw new Error("The page does not follow changes now");
}

const answered = ({ state: { error } }: Query) =>
  error === null ||
  (error instanceof ProblemError && [403, 404].includes(error.status));

async function readAgain(client: QueryClient, subjects: unknown[]) {
  const cache = client.getQueryCache();
  const affected = {
    predicate: ({ queryKey: [subject, , part] }: Query) =>
      subjects.includes(subject) && part !== "connection-events",
  };
  const underWay = cache.findAll({ ...affected, fetchStatus: "fetching" });
  await Promise.allSettled(underWay.map((query) => query.fetch()));
  throwIfThePageMustWait(client);
  const savedBefore = savedAnswers.count;
  await client.invalidateQueries(affected);
  const shown = cache.findAll({ ...affected, type: "active" });
  if (!shown.every(answered) || savedAnswers.count > savedBefore)
    throw new Error("The page could not read every change");
}

export const changesQuery = queryOptions({
  queryKey: ["changes"],
  queryFn: async ({ client, queryKey, signal }): Promise<Known> => {
    throwIfThePageMustWait(client);
    failures += 1;
    const held = client.getQueryData<Known>(queryKey);
    const after = held?.lastSeq ?? endOfTheLog;
    const query = { after, changesOnly: "true" } as const;
    const page = await api.request(listEventsRoute, { query, signal });
    const changed = page.changed === true || held === undefined;
    if (changed)
      await readAgain(client, ["tasks", "projects", "notifications"]);
    else if (held.notificationsDue) await readAgain(client, ["notifications"]);
    failures = 0;
    return { lastSeq: page.lastSeq, notificationsDue: changed };
  },
  retry: false,
  refetchInterval: () => Math.min(5_000 * 2 ** failures, 60_000),
  refetchOnWindowFocus: "always",
  refetchOnReconnect: "always",
});

export async function followFromNow(client: QueryClient): Promise<void> {
  if (client.getQueryState(changesQuery.queryKey) !== undefined) return;
  const oneSecond = new Promise((resolve) => setTimeout(resolve, 1_000));
  await Promise.race([client.prefetchQuery(changesQuery), oneSecond]);
}
