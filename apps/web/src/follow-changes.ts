import { type EventsPage, listEventsRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  focusManager,
  type Query,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { api } from "./api.ts";
import { connectivity } from "./connectivity.ts";
import { taskWritesUnderWay } from "./task-writes.ts";

const endOfTheLog = Number.MAX_SAFE_INTEGER;
const openOverlay =
  ':is([role="dialog"], [role="alertdialog"], [role="menu"])[data-state="open"]';
const followed = {
  predicate: ({ queryKey: [subject] }: Query) =>
    subject === "tasks" ||
    subject === "projects" ||
    subject === "notifications",
};
let failures = 0;

async function readAgain(client: QueryClient): Promise<void> {
  const cache = client.getQueryCache();
  const underWay = cache.findAll({ ...followed, fetchStatus: "fetching" });
  await Promise.allSettled(underWay.map((query) => query.fetch()));
  await client
    .invalidateQueries(followed, { throwOnError: true })
    .catch((error) => {
      if (!(isProblem(error) && error.status < 500)) throw error;
    });
  if (connectivity.current() !== "online") throw new Error("Not read again");
}

export const changesQuery = queryOptions({
  queryKey: ["changes"],
  queryFn: async ({ client, queryKey, signal }): Promise<EventsPage> => {
    if (!navigator.onLine || !focusManager.isFocused())
      throw new Error("Not asked while offline or hidden");
    failures += 1;
    const held = client.getQueryData<EventsPage>(queryKey);
    const page = await api.request(listEventsRoute, {
      query: { after: held?.lastSeq ?? endOfTheLog, changesOnly: "true" },
      signal,
    });
    const changed =
      page.changed ||
      page.newestNotificationSeq !== held?.newestNotificationSeq;
    const busy =
      client.isMutating() > 0 ||
      taskWritesUnderWay() ||
      document.querySelector(openOverlay) !== null;
    if (changed && !(held && busy)) await readAgain(client);
    failures = 0;
    return changed && held && busy ? held : page;
  },
  retry: false,
  refetchInterval: () => Math.min(5_000 * 2 ** failures, 60_000),
  refetchOnWindowFocus: "always",
  refetchOnReconnect: "always",
});

export async function followFromNow(client: QueryClient): Promise<void> {
  const following = client.getQueryData(changesQuery.queryKey) !== undefined;
  if (!following && connectivity.current() === "online")
    await client.prefetchQuery(changesQuery);
}
