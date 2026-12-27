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
import { calendarDay, shortDay } from "../due.ts";
import { duration } from "../elapsed.ts";
import { liveOnlyHeader } from "../offline.ts";
import { ClippedName } from "./actor-name.tsx";
import { Button } from "./button.tsx";
import { LoadingRows } from "./loading-rows.tsx";
import { row, rows } from "./section.tsx";
import { StatusDot } from "./status-dot.tsx";
import { BlockedSign } from "./task-views.tsx";
import { useOnline } from "./use-online.ts";
import { useReturnFocus, useSavedRow } from "./use-return-focus.ts";
import { useRowNavigation } from "./use-row-navigation.ts";
import { ShortWhen, useToday } from "./when.tsx";

const live = createClient({
  fetch: apiFetch,
  onMismatch,
  headers: { [liveOnlyHeader]: "true" },
});

type Mark = ReturnType<typeof mark.parse>;
const memory = new Map<string, Mark>();
async function review(key: string, next?: Mark, refused?: Mark) {
  const later = (old?: Mark) =>
    !next ||
    (old &&
      !(old.lastSeq === refused?.lastSeq && old.asOf === refused.asOf) &&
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
  const read = async (start?: Mark, refused?: Mark) => {
    const days = period === "7d" ? 7 : 1;
    const since =
      start?.asOf ?? new Date(Date.now() - days * 86400000).toISOString();
    const joined = teams ? "false" : "true";
    const after = start?.lastSeq.toString();
    const query = { mode: "changes", since, joined, after } as const;
    const data = await live.request(listActivityTasksRoute, { query, signal });
    if ("quietOpen" in data) throw new Error("Expected changes.");
    const scope = { local, storage, me, period, since };
    return { ...data, ...scope, refused, first: !start && !period };
  };
  try {
    return await read(period ? undefined : saved);
  } catch (e) {
    if (!isProblem(e, "validation")) throw e;
    const issue = ValidationProblem.safeParse(e.problem).data?.errors[0];
    if (issue?.pointer !== "/after") throw e;
    return read(undefined, saved);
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
  const { isFetching, error, data } = feed;
  const fallback = isProblem(error) && error.status === 400;
  const failure = fallback ? (
    <Button onClick={() => change({ period: "day" })}>Last 24 hours</Button>
  ) : (
    "Try By day."
  );
  const refresh = () => void feed.refetch();
  return (
    <>
      <div className="my-4 flex flex-wrap items-center gap-2">
        {filter}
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
  const today = useToday();
  const stamp = (at: string) => {
    const date = new Date(at);
    const day = calendarDay(date);
    const nights = (Date.parse(today) - Date.parse(day)) / 86400000;
    const label = ["today", "yesterday"][nights] ?? shortDay(day, today);
    return `${label} ${date.toLocaleTimeString(undefined, { timeStyle: "short" })}`;
  };
  const n = data.rows.length;
  const age = (at: string) => duration(Date.parse(asOf) - Date.parse(at));
  const more = () => {
    show(limit + 50);
    requestAnimationFrame(() =>
      ref.current?.querySelectorAll<HTMLElement>("[data-row]")[limit]?.focus(),
    );
  };
  const save = async () =>
    set(await review(storage, mark.parse(data), data.refused));
  return (
    <div ref={ref} className="grid grid-cols-1 gap-3 text-[13px]">
      <p role="status" aria-label="Changes" className="text-ink-muted">
        {data.first && "Last 24 hours · "}
        {n ? `${n} changed` : "No changes"} · {stamp(since)} to {stamp(asOf)}
        {done?.local && " · This tab only"}
        {data.pruned && " · Event history expired. Showing changes by date."}
        {data.refused &&
          !done &&
          " · Review is ahead of the server. Showing the last 24 hours."}
        {done?.saved && ` · Reviewed through ${stamp(done.saved.asOf)}`}
      </p>
      {[...groups].map(([title, items]) => (
        <section key={title}>
          <h2 className="mb-1 font-semibold">{title}</h2>
          <ul className={rows}>
            {items.map((r) => {
              const { id, identifier, title } = r.task;
              const { request, holderSince, finishedAt, actor, action } = r;
              const waiting = r.isWaiting && r.holder?.id === me;
              const wait = r.waitingSince && age(r.waitingSince);
              const handoff = request?.source === "handoff";
              const note = request
                ? `${request.author.name} (${handoff ? "hand-off" : request.source}) · ${request.excerpt}`
                : waiting && "No note";
              const changed = action === "updated" || action === "created";
              const closed = changed && finishedAt === r.updatedAt;
              let last = `${actor.name} ${action}`;
              if (closed) last = "";
              else if (changed && holderSince === r.updatedAt)
                last =
                  handoff && request.author.id === actor.id
                    ? ""
                    : `Assigned by ${actor.name}`;
              const held =
                !finishedAt && holderSince && `Held ${age(holderSince)}`;
              const details = [
                waiting
                  ? wait
                    ? `Waiting ${wait === "90 days" ? "at least 90 days" : wait}`
                    : "Waiting"
                  : held,
                r.archivedAt && action !== "archived" && "Archived",
                r.snoozed && "Snoozed",
                last,
                r.unreadComments &&
                  `${r.unreadComments} unread comment${r.unreadComments === 1 ? "" : "s"}`,
              ].filter(Boolean);
              return (
                <li key={id} className={row}>
                  <Link
                    data-row
                    to="/tasks/$identifier"
                    params={{ identifier }}
                    onClick={(e) => remember(identifier, e)}
                    aria-label={`${identifier} ${title}`}
                    aria-describedby={`${id}-time ${id}`}
                    className="grid w-full min-w-0 gap-0.5 wrap-anywhere rounded-sm hover:bg-hover"
                  >
                    <span className="flex items-center gap-2">
                      <span className="font-mono text-ink-muted text-xs">
                        {identifier}
                      </span>
                      <span title={r.status.name}>
                        <StatusDot status={r.status} />
                      </span>
                      <bdi
                        className="min-w-0 flex-1 truncate font-semibold"
                        title={title}
                      >
                        {title}
                      </bdi>
                      <span id={`${id}-time`} className="shrink-0">
                        <span className="sr-only">{r.status.name} </span>
                        <ShortWhen at={r.at} />
                      </span>
                    </span>
                    <span id={id}>
                      {note && (
                        <span className="line-clamp-2 text-ink">{note}</span>
                      )}
                      <span className="flex flex-wrap items-center gap-x-3 text-ink-muted text-xs">
                        {r.isBlocked && <BlockedSign />}
                        {finishedAt ? (
                          `${r.outcome === "completed" ? "Completed" : "Canceled"} by ${r.closer?.name ?? "Unknown"}${closed ? "" : ` · ${age(finishedAt)} ago`}`
                        ) : (
                          <ClippedName label={r.holder?.name ?? "Unassigned"} />
                        )}
                        {details.map((detail) => (
                          <span key={String(detail)}>{detail}</span>
                        ))}
                      </span>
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
        <div className="flex flex-wrap items-center gap-2 text-ink-muted">
          <Button onClick={save} className="text-ink">
            Mark reviewed through {stamp(asOf)}
          </Button>
          <span className="grow basis-16 text-balance text-xs">
            {data.local ? "This tab only" : "On this browser"}
          </span>
        </div>
      )}
    </div>
  );
}
