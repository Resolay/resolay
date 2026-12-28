import type { ActorId, TaskReport } from "@resolay/schema";
import { type ActivitySearch, outcomes } from "./activity.ts";

export function reportStart(
  period: ActivitySearch["period"],
  now = new Date(),
) {
  if (period !== "week")
    return new Date(+now - (period === "7d" ? 7 : 1) * 86400000).toISOString();
  const day = new Date(now);
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  day.setHours(0, 0, 0, 0);
  return day.toISOString();
}

const plain = (text: string) => text.replace(/\s+/gu, " ").trim();
const md = (text: string) => plain(text).replace(/[!-/:-@[-`{-~]/g, "\\$&");
const dateStyle = { dateStyle: "medium", timeStyle: "short" } as const;
export function reportRange(since: string, asOf: string) {
  const format = new Intl.DateTimeFormat(undefined, dateStyle);
  return `${format.format(new Date(since))} to ${format.format(new Date(asOf))} · ${format.resolvedOptions().timeZone}`;
}

function elapsed(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return minutes ? `${minutes} min` : "under 1 min";
}

function facts(r: TaskReport["rows"][number]) {
  const waiting = r.isWaiting && (!r.holder || r.holder.kind === "human");
  const holder = waiting
    ? "Waiting for a person"
    : (r.holder?.name ?? "Unassigned");
  const by = r.closer ? `By ${r.closer.name}` : "";
  const durations = [
    ["Open", "Open", r.openMs],
    ["Agents", "With agents", r.agentMs],
    ["Waited", "Waited for a person", r.waitMs],
  ] as const;
  return {
    task: r.task,
    status: r.status,
    isBlocked: r.isBlocked,
    person: plain(r.outcome === "open" ? holder : by),
    waitingFor:
      r.outcome === "open" && waiting && r.holder
        ? plain(r.holder.name)
        : undefined,
    time: r.finishedAt ?? r.updatedAt,
    times: durations.flatMap(([short, full, ms]) =>
      ms
        ? [[`${short} ${elapsed(ms)}`, `${full} ${elapsed(ms)}`] as const]
        : [],
    ),
  };
}

export function groupReport(
  data: TaskReport,
  { outcome = "all", by, teams }: ActivitySearch,
  actorName = "Selected actor",
) {
  const teamsScope = teams ? "All visible teams" : "Joined teams";
  const scope = data.view
    ? `${plain(data.view.name)} (version ${data.view.version})`
    : teamsScope;
  const actors = new Map<ActorId, string>();
  const groups = [];
  for (const kind of ["completed", "canceled", "open"] as const) {
    if (outcome === "closed" && kind === "open") continue;
    if (outcome !== kind && outcome !== "closed" && outcome !== "all") continue;
    const items = [];
    for (const r of data.rows) {
      if (r.outcome !== kind) continue;
      if (kind === outcome && r.closer)
        actors.set(r.closer.id, plain(r.closer.name));
      if (!by || r.closer?.id === by) items.push(facts(r));
    }
    const quiet = kind === "open" ? data.quietOpen : 0;
    const label = outcomes[kind];
    const heading = `${label} ${items.length + quiet}`;
    groups.push({ label, heading, quiet, items });
  }
  if (by && !actors.has(by)) actors.set(by, plain(actorName));
  const filter = outcomes[outcome] + (by ? ` · By ${actors.get(by)}` : "");
  return {
    scope,
    filter,
    groups,
    actors: [...actors]
      .map(([id, name]) => [name, id] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  };
}

export function reportMarkdown(
  report: ReturnType<typeof groupReport>,
  range: string,
  origin: string,
) {
  const heading = `## ${md(report.scope)} · ${md(report.filter)} · ${md(range)} · Approximate times`;
  const format = new Intl.DateTimeFormat(undefined, dateStyle);
  const sections = report.groups.flatMap(({ heading, quiet, items }) => [
    `\n### ${heading}\n`,
    ...(quiet ? [`${quiet} quiet open tasks are not listed.`, ""] : []),
    ...items.map((r) => {
      const details = [
        r.status.name,
        r.isBlocked ? "Blocked" : "",
        r.person || "By unknown",
        format.format(new Date(r.time)),
        ...r.times.map(([, full]) => full),
      ];
      return `- [${r.task.identifier}](${origin}/tasks/${r.task.identifier}) ${md(r.task.title)} · ${details.filter(Boolean).map(md).join(" · ")}`;
    }),
  ]);
  return [heading, ...sections].join("\n");
}
