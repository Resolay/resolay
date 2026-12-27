import {
  listActivityTasksRoute,
  reviewMark as mark,
  ValidationProblem,
} from "@resolay/schema";
import { createClient, isProblem } from "@resolay/sdk";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useState } from "react";
import type { ActivitySearch } from "../activity.ts";
import { apiFetch, meQuery, onMismatch, projectsQuery } from "../api.ts";
import { duration } from "../elapsed.ts";
import { liveOnlyHeader } from "../offline.ts";
import { Button } from "./button.tsx";
import { LoadingRows } from "./loading-rows.tsx";
import { row, rows } from "./section.tsx";
import { useOnline } from "./use-online.ts";
import { useReturnFocus, useSavedRow } from "./use-return-focus.ts";
import { useRowNavigation } from "./use-row-navigation.ts";
import { shownTime } from "./when.tsx";

const live = createClient({
  fetch: apiFetch,
  onMismatch,
  headers: { [liveOnlyHeader]: "true" },
});

type Mark = ReturnType<typeof mark.parse>;
const memory = new Map<string, Mark>();
async function review(key: string, next?: Mark) {
  const later = (old?: Mark) =>
    !next ||
    (old &&
      (old.lastSeq > next.lastSeq ||
        (old.lastSeq === next.lastSeq && old.asOf >= next.asOf)))
      ? old
      : next;
  try {
    if (!memory.has(key))
      return await navigator.locks.request(key, () => {
        const old = mark.safeParse(
          JSON.parse(localStorage.getItem(key) ?? "null"),
        ).data;
        const saved = later(old);
        if (saved && saved !== old)
          localStorage.setItem(key, JSON.stringify(saved));
        return { saved, local: false };
      });
  } catch {}
  const saved = later(memory.get(key));
  if (saved) memory.set(key, saved);
  return { saved, local: true };
}
type Props = {
  search: ActivitySearch;
  change: (next: ActivitySearch) => void;
  filter: ReactNode;
};
const keyOf = (me: string, teams?: string) =>
  `review:${me}:${teams ?? "joined"}`;
async function load(
  me: string,
  { teams, period }: ActivitySearch,
  signal: AbortSignal,
) {
  const storage = keyOf(me, teams);
  const { saved, local } = await review(storage);
  const read = async (start?: Mark, reset = false) => {
    const days = period === "7d" ? 7 : 1;
    const since =
      start?.asOf ?? new Date(Date.now() - days * 86400000).toISOString();
    const joined = teams ? "false" : "true";
    const after = start?.lastSeq.toString();
    const query = { mode: "changes", since, joined, after } as const;
    const data = await live.request(listActivityTasksRoute, { query, signal });
    if ("quietOpen" in data) throw new Error("Expected changes.");
    const scope = { local, storage, me, period, teams, since };
    return { ...data, ...scope, reset, first: !start && !period };
  };
  try {
    return await read(period ? undefined : saved);
  } catch (e) {
    if (!isProblem(e, "validation")) throw e;
    const issue = ValidationProblem.safeParse(e.problem).data?.errors[0];
    if (issue?.pointer !== "/after") throw e;
    return read(undefined, true);
  }
}
export function ActivityTasks({ search, change, filter }: Props) {
  const { teams, period } = search;
  const online = useOnline();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const key = keyOf(me.id, teams);
  const access = projects.map((t) => [t.id, t.myRole, t.visibility]);
  const feed = useQuery({
    queryKey: [key, period, me.workspaceRole, access],
    enabled: online,
    gcTime: 0,
    retry: false,
    staleTime: Infinity,
    queryFn: ({ signal }) => load(me.id, search, signal),
  });
  const select = (period?: ActivitySearch["period"]) => change({ period });
  const { isFetching, error, data } = feed;
  const fallback = isProblem(error) && error.status === 400;
  const failure = fallback ? (
    <Button onClick={() => select("day")}>Last 24 hours</Button>
  ) : (
    "Try By day."
  );
  const refresh = () => void feed.refetch();
  return (
    <>
      <div className="my-4 flex flex-wrap items-center gap-2">
        {filter}
        <select
          aria-label="Period"
          className="h-8 max-w-full rounded-md border border-line bg-surface px-2 text-[13px]"
          value={period ?? ""}
          onChange={(e) =>
            select(([undefined, "day", "7d"] as const)[e.target.selectedIndex])
          }
        >
          <option value="">Since last review on this browser</option>
          <option value="day">Last 24 hours</option>
          <option value="7d">Last 7 days</option>
        </select>
        <Button disabled={!online || isFetching} onClick={refresh}>
          {feed.isError ? "Retry" : "Refresh"}
        </Button>
      </div>
      {!online ? (
        <p>Connect to review</p>
      ) : isFetching ? (
        <LoadingRows />
      ) : error ? (
        <div role="alert">
          {fallback ? "Choose a later start." : "Could not load changes."}{" "}
          {failure}
        </div>
      ) : (
        data && <List key={feed.dataUpdatedAt} {...data} />
      )}
    </>
  );
}

function List(data: Awaited<ReturnType<typeof load>>) {
  const { asOf, me, since, storage, period } = data;
  const ref = useRowNavigation<HTMLDivElement>();
  const remember = useReturnFocus(ref);
  const back = useSavedRow();
  const index = data.rows.findIndex((r) => r.task.identifier === back);
  const [limit, show] = useState(
    Math.max(50, Math.ceil((index + 1) / 50) * 50),
  );
  const [done, set] = useState<Awaited<ReturnType<typeof review>>>();
  useLayoutEffect(() => {
    if (back && index < 0) document.getElementById("activity")?.focus();
  }, [index, back]);
  const groups = Map.groupBy(data.rows.slice(0, limit), (r) =>
    r.isWaiting && r.holder?.id === me && !r.snoozed
      ? "Waiting for you"
      : "Other changes",
  );
  const n = data.rows.length;
  const age = (at: string) => duration(Date.parse(asOf) - Date.parse(at));
  const more = () => {
    show(limit + 50);
    requestAnimationFrame(() =>
      ref.current?.querySelectorAll<HTMLElement>("[data-row]")[limit]?.focus(),
    );
  };
  const save = async () => set(await review(storage, mark.parse(data)));
  return (
    <div ref={ref} className="grid gap-3 text-[13px]">
      <p role="status" className="text-ink-muted">
        {data.teams ? "All teams" : "Joined teams"} ·{" "}
        {data.first && "Last 24 hours · "}
        {n ? `${n} changed` : "No changes"} · {shownTime(since)} to{" "}
        {shownTime(asOf)} {Intl.DateTimeFormat().resolvedOptions().timeZone}
        {(done?.local ?? data.local) && " · This tab only"}
        {data.pruned && " · Event history expired. Showing changes by date."}
        {data.reset &&
          " · Review is ahead of the server. Showing the last 24 hours."}
        {done?.saved && ` · Reviewed through ${shownTime(done.saved.asOf)}`}
      </p>
      {[...groups].map(([title, items]) => (
        <section key={title}>
          <h2 className="mb-1 font-semibold">{title}</h2>
          <ul className={rows}>
            {items.map((r) => {
              const { id, identifier, title } = r.task;
              const { request, holderSince, waitingSince, finishedAt } = r;
              const held = holderSince ? ` · Held ${age(holderSince)}` : "";
              const state = finishedAt
                ? `${r.outcome} by ${r.closer?.name ?? "Unknown"} · ${age(finishedAt)} ago`
                : `${r.holder?.name ?? "Unassigned"}${held}`;
              const wait = waitingSince && age(waitingSince);
              const note = request
                ? `${request.author.name} (${request.source}) · ${request.excerpt}`
                : holderSince && !finishedAt
                  ? "No note"
                  : "";

              return (
                <li key={id} className={row}>
                  <Link
                    data-row
                    to="/tasks/$identifier"
                    params={{ identifier }}
                    onClick={(e) => remember(identifier, e)}
                    aria-label={`${identifier} ${title}`}
                    aria-describedby={id}
                    className="w-full wrap-anywhere rounded-sm hover:bg-hover"
                  >
                    <span className="font-mono text-ink-muted">
                      {identifier}
                    </span>{" "}
                    <bdi className="font-semibold">{title}</bdi>
                    <span
                      id={id}
                      className="block text-ink-muted sm:ml-2 sm:inline"
                    >
                      {r.status.name} · {state} {r.isBlocked && " · Blocked"}{" "}
                      {r.archivedAt && " · Archived"}{" "}
                      {r.snoozed && " · Snoozed"}{" "}
                      {wait &&
                        ` · Waiting ${wait === "90 days" ? "at least 90 days" : wait === "under 1 min" ? wait : `about ${wait}`}`}
                      <span className="block text-ink">{note}</span>
                      {r.actor.name} {r.action} {age(r.at)} ago ·{" "}
                      {r.unreadComments} unread comment
                      {r.unreadComments !== 1 && "s"}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {limit < n && <Button onClick={more}>Show more</Button>}
      {limit >= n && !period && !done && (
        <Button onClick={save}>Mark reviewed through {shownTime(asOf)}</Button>
      )}
    </div>
  );
}
