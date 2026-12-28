import {
  listActivityTasksRoute,
  reviewMark as mark,
  type TaskReport,
  ValidationProblem,
} from "@resolay/schema";
import { createClient, isProblem } from "@resolay/sdk";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { type ActivitySearch, isReport } from "../activity.ts";
import {
  apiFetch,
  everyActorQuery,
  meQuery,
  onMismatch,
  projectsQuery,
} from "../api.ts";
import { calendarDay, shortDay } from "../due.ts";
import { duration } from "../elapsed.ts";
import { liveOnlyHeader } from "../offline.ts";
import {
  groupReport,
  reportMarkdown,
  reportRange,
  reportStart,
} from "../task-report.ts";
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
  filter: (actors?: GroupedReport["actors"]) => ReactNode;
};
type ReportChoice = { since: string; includeQuiet: boolean };
const keyOf = (me: string, teams?: string) =>
  `review:${me}:${teams ?? "joined"}`;
async function load(
  me: string,
  search: ActivitySearch,
  signal: AbortSignal,
  choice?: ReportChoice,
) {
  const { teams, period, view } = search;
  const joined = teams || view ? "false" : "true";
  if (isReport(search)) {
    const since = choice?.since ?? reportStart(period);
    const includeQuiet = choice?.includeQuiet ? "true" : undefined;
    const query = { mode: "report", since, joined, view } as const;
    const data = await live.request(listActivityTasksRoute, {
      query: { ...query, includeQuiet },
      signal,
    });
    if (!("quietOpen" in data) || data.view?.id !== view)
      throw new Error("Expected report.");
    return { ...data, since };
  }
  const storage = keyOf(me, teams);
  const { saved, local } = await review(storage);
  const read = async (start?: Mark, refused?: Mark) => {
    const since = start?.asOf ?? reportStart(period);
    const after = start?.lastSeq.toString();
    const query = { mode: "changes", since, joined, after } as const;
    const data = await live.request(listActivityTasksRoute, { query, signal });
    if ("quietOpen" in data) throw new Error("Expected changes.");
    const scope = { local, storage, me, period, since };
    return { ...data, ...scope, refused, first: !start && !period && !refused };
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

type Snapshot = Awaited<ReturnType<typeof load>>;
type GroupedReport = ReturnType<typeof groupReport>;

export function ActivityTasks(props: Props) {
  const { teams, period, view } = props.search;
  const key = JSON.stringify([teams, period, view, isReport(props.search)]);
  return <ActivityTaskFeed key={key} {...props} />;
}

function ActivityTaskFeed({ search, change, filter }: Props) {
  const { teams, period, by, view } = search;
  const report = isReport(search);
  const reviewOnly = search.report && !period;
  const online = useOnline();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const key = keyOf(me.id, teams);
  const access = projects.map((t) => [t.id, t.myRole, t.visibility]);
  const [choice, choose] = useState<ReportChoice>();
  const feed = useQuery({
    queryKey: [key, period, report, view, me.workspaceRole, access, choice],
    enabled: online && !reviewOnly,
    gcTime: 0,
    retry: false,
    staleTime: Infinity,
    queryFn: ({ signal }) => load(me.id, search, signal, choice),
  });
  const { isFetching, error, data } = feed;
  const invalid = ValidationProblem.safeParse(
    isProblem(error, "validation") ? error.problem : null,
  ).data;
  const overflow = report && invalid?.errors[0]?.pointer === "/since";
  const { data: directory } = useQuery({
    ...everyActorQuery,
    enabled: online && !!by,
  });
  const snapshot =
    online && !error && data && "quietOpen" in data ? data : undefined;
  const quietProblem = choice?.includeQuiet
    ? overflow
      ? "This report exceeds 5,000 rows. Open This week from a narrower saved Team view."
      : snapshot?.quietOpen || (isProblem(error) && error.status === 400)
        ? "Unavailable. This server cannot include quiet tasks."
        : undefined
    : undefined;
  const name = directory?.find((a) => a.id === by)?.displayName;
  const shown =
    snapshot && !quietProblem ? groupReport(snapshot, search, name) : undefined;
  const fallback = !report && isProblem(error) && error.status === 400;
  return (
    <>
      <div className="my-4 flex flex-wrap items-center gap-2">
        {filter(shown?.actors)}
        <Button
          disabled={!online || isFetching || reviewOnly}
          onClick={() => void feed.refetch()}
        >
          {feed.isError ? "Retry" : "Refresh"}
        </Button>
      </div>
      {reviewOnly ? (
        <p>
          Since last review shows changes. Choose a dated period to see the
          report.
        </p>
      ) : !online ? (
        <p>Connect to review</p>
      ) : isFetching ? (
        <LoadingRows />
      ) : quietProblem && choice ? (
        <div role="alert">
          {quietProblem}{" "}
          <Button onClick={() => choose({ ...choice, includeQuiet: false })}>
            Back to summary
          </Button>
        </div>
      ) : error ? (
        <div role="alert">
          {overflow
            ? "This report exceeds 5,000 rows. Open This week from a saved Team view or choose a shorter period."
            : fallback
              ? "Choose a later start."
              : report
                ? "Could not load report."
                : "Could not load changes."}{" "}
          {fallback ? (
            <Button onClick={() => change({ period: "day" })}>
              Last 24 hours
            </Button>
          ) : (
            "Try By day."
          )}
        </div>
      ) : snapshot && shown ? (
        <ReportList
          key={JSON.stringify([feed.dataUpdatedAt, by, shown.filter])}
          shown={shown}
          range={reportRange(snapshot.since, snapshot.asOf)}
          includeQuiet={() =>
            choose({ since: snapshot.since, includeQuiet: true })
          }
        />
      ) : (
        data &&
        !("quietOpen" in data) && <List key={feed.dataUpdatedAt} {...data} />
      )}
    </>
  );
}

function useActivityRows(items: Pick<TaskReport["rows"][number], "task">[]) {
  const ref = useRowNavigation<HTMLDivElement>();
  const remember = useReturnFocus(ref);
  const back = useSavedRow();
  const index = items.findIndex((r) => r.task.identifier === back);
  useLayoutEffect(() => {
    if (back && index < 0) document.getElementById("activity")?.focus();
  }, [index, back]);
  const [limit, show] = useState(
    Math.max(50, Math.ceil((index + 1) / 50) * 50),
  );
  const more = () => {
    show(limit + 50);
    requestAnimationFrame(() =>
      ref.current?.querySelectorAll<HTMLElement>("[data-row]")[limit]?.focus(),
    );
  };
  return { ref, remember, limit, more };
}

function ReportList({
  shown,
  range,
  includeQuiet,
}: {
  shown: GroupedReport;
  range: string;
  includeQuiet: () => void;
}) {
  const tasks = shown.groups.flatMap((g) => g.items);
  const { ref, remember, limit, more } = useActivityRows(tasks);
  const count = tasks.length;
  let left = limit;
  const groups = shown.groups.flatMap((group) => {
    if (!left && limit < count && !group.quiet) return [];
    const items = group.items.slice(0, left);
    left -= items.length;
    return [{ ...group, items }];
  });
  const [clipboard, setClipboard] = useState<string | null>();
  const copy = async () => {
    const text = reportMarkdown(shown, range, location.origin);
    try {
      await navigator.clipboard.writeText(text);
      setClipboard(null);
    } catch {
      setClipboard(text);
    }
  };
  return (
    <div ref={ref} className="grid min-w-0 gap-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2 text-ink-muted">
        <Button onClick={copy}>
          Copy {count} {count === 1 ? "task" : "tasks"} as Markdown
        </Button>
        <span>Share only with people who can read these tasks.</span>
      </div>
      <p role="status" className="wrap-anywhere text-ink-muted">
        {shown.scope} · {shown.filter} · {range} · Approximate times
        <br />
        {shown.groups.map((g) => g.heading).join(" · ")}
      </p>
      <output className="empty:hidden">
        {clipboard === null
          ? "Copied."
          : clipboard && "Select and copy the Markdown."}
      </output>
      {clipboard && (
        <textarea
          aria-label="Report Markdown"
          readOnly
          className="w-full rounded border p-2 font-mono"
          rows={6}
          value={clipboard}
          onFocus={(e) => e.currentTarget.select()}
        />
      )}
      {groups.map(({ label, heading, quiet, items }) => (
        <section key={heading}>
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <h2 className="font-semibold" aria-label={heading}>
              {shown.groups.length === 1 ? label : heading}
            </h2>
            {quiet > 0 && (
              <Button onClick={includeQuiet}>
                Include {quiet} quiet {quiet === 1 ? "task" : "tasks"}
              </Button>
            )}
          </div>
          {items.length > 0 && (
            <ul className={rows}>
              {items.map((r) => (
                <TaskRow
                  key={r.task.id}
                  rowData={r}
                  remember={remember}
                  when={r.time}
                  wrap
                >
                  {[
                    r.waitingFor ? `Waiting for ${r.waitingFor}` : r.person,
                    ...r.times.map(([short]) => short),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </TaskRow>
              ))}
            </ul>
          )}
        </section>
      ))}
      {limit < count && <Button onClick={more}>Show more</Button>}
    </div>
  );
}

function List(data: Exclude<Snapshot, TaskReport>) {
  const { asOf, me, since, storage, period } = data;
  const { ref, remember, limit, more } = useActivityRows(data.rows);
  const [done, set] = useState<Awaited<ReturnType<typeof review>>>();
  const waitingTitle = "Waiting for you";
  const groups = Map.groupBy(data.rows.slice(0, limit), (r) =>
    r.isWaiting && r.holder?.id === me && !r.snoozed
      ? waitingTitle
      : "Other changes",
  );
  const assigned = (
    <Link to="/my-tasks/assigned" className="underline">
      {waitingTitle}
    </Link>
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
  const save = async () =>
    set(await review(storage, mark.parse(data), data.refused));
  return (
    <div ref={ref} className="grid grid-cols-1 gap-3 text-[13px]">
      <p role="status" aria-label="Changes" className="text-ink-muted">
        {data.first && !done?.saved && (
          <span className="mb-2 flex flex-wrap items-center gap-2">
            No review saved on this browser. Showing the last 24 hours.
            <Link
              from="/activity"
              to="/activity"
              search={(prev) => ({ ...prev, period: "7d" })}
              className="underline"
            >
              Last 7 days
            </Link>
          </span>
        )}
        {n ? `${n} changed` : "No changes"} · {stamp(since)} to {stamp(asOf)}
        {done?.local && " · This tab only"}
        {data.pruned && " · Event history expired. Showing changes by date."}
        {data.refused &&
          !done &&
          " · Review is ahead of the server. Showing the last 24 hours."}
        {done?.saved && ` · Reviewed through ${stamp(done.saved.asOf)}`}
      </p>
      {!groups.has(waitingTitle) && assigned}
      {[...groups].map(([title, items]) => (
        <section key={title}>
          <h2 className="mb-1 font-semibold">
            {title === waitingTitle ? assigned : title}
          </h2>
          <ul className={rows}>
            {items.map((r) => {
              const { id } = r.task;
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
                waiting ? (wait ? `Waiting ${wait}` : "Waiting") : held,
                r.archivedAt && action !== "archived" && "Archived",
                r.snoozed && "Snoozed",
                last,
                r.unreadComments &&
                  `${r.unreadComments} unread comment${r.unreadComments === 1 ? "" : "s"}`,
              ].filter(Boolean);
              return (
                <TaskRow
                  key={id}
                  rowData={r}
                  remember={remember}
                  when={r.at}
                  note={note}
                >
                  {finishedAt ? (
                    `${r.outcome === "completed" ? "Completed" : "Canceled"} by ${r.closer?.name ?? "Unknown"}${closed ? "" : ` · ${age(finishedAt)} ago`}`
                  ) : (
                    <ClippedName label={r.holder?.name ?? "Unassigned"} />
                  )}
                  {details.map((detail) => (
                    <span key={String(detail)}>{detail}</span>
                  ))}
                </TaskRow>
              );
            })}
          </ul>
        </section>
      ))}
      {limit < n && <Button onClick={more}>Show more</Button>}
      {!period && !done && limit < n && (
        <p className="text-ink-muted">
          Show all {n} tasks to mark them reviewed.
        </p>
      )}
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

function TaskRow({
  rowData: {
    task: { id, identifier, title },
    status,
    isBlocked,
  },
  when,
  wrap,
  note,
  remember,
  children,
}: {
  rowData: Pick<TaskReport["rows"][number], "task" | "status" | "isBlocked">;
  when: string;
  wrap?: boolean;
  note?: ReactNode;
  remember: ReturnType<typeof useReturnFocus>;
  children: ReactNode;
}) {
  return (
    <li className={row}>
      <Link
        data-row
        to="/tasks/$identifier"
        params={{ identifier }}
        onClick={(e) => remember(identifier, e)}
        aria-label={`${identifier} ${title}`}
        aria-describedby={`${id}-status ${id}-facts`}
        className="grid w-full min-w-0 grid-cols-1 gap-0.5 wrap-anywhere rounded-sm hover:bg-hover"
      >
        <span className="flex items-center gap-2">
          <span className="font-mono text-ink-muted text-xs">{identifier}</span>
          <span title={status.name}>
            <StatusDot status={status} />
          </span>
          <bdi
            className={`min-w-0 flex-1 font-semibold ${wrap ? "" : "truncate"}`}
            title={title}
          >
            {title}
          </bdi>
          <span id={`${id}-status`} className="shrink-0">
            <span className="sr-only">{status.name} </span>
            <ShortWhen at={when} />
          </span>
        </span>
        <span id={`${id}-facts`}>
          {note && <span className="line-clamp-2 text-ink">{note}</span>}
          <span className="flex flex-wrap items-center gap-x-3 text-ink-muted text-xs">
            {isBlocked && <BlockedSign />}
            {children}
          </span>
        </span>
      </Link>
    </li>
  );
}
