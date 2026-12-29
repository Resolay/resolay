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
export const md = (text: string) =>
  plain(text)
    .replace(/[\\`*[\]<>|~@]/g, "\\$&")
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_")
    .replace(/^([-+]|#+)(?=\s|$)/, "\\$1")
    .replace(/^(\d+)([.)])(?=\s|$)/, "$1\\$2")
    .replace(/(\s)(#+)$/, "$1\\$2")
    .replace(/\b([a-z][a-z0-9+.-]*):(\/\/)/gi, "$1\\:$2")
    .replace(/\b(mailto):/gi, "$1\\:")
    .replace(/\b(www)\.([a-z0-9])/gi, "$1\\.$2")
    .replace(/&(?=[a-zA-Z#])/g, "\\&");
const dateStyle = { dateStyle: "medium", timeStyle: "short" } as const;
export function reportRange(since: string, asOf: string) {
  const format = new Intl.DateTimeFormat(undefined, dateStyle);
  return `${format.format(new Date(since))} to ${format.format(new Date(asOf))} · ${format.resolvedOptions().timeZone}`;
}

function elapsed(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 1440) {
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    const rest = hours % 24;
    return `${days} ${days === 1 ? "day" : "days"}${rest ? ` ${rest} h` : ""}`;
  }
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
    ["Open total", "Open total", r.totalOpenMs ?? r.openMs],
    ["Agents in period", "With agents in period", r.agentMs],
    ["Waited in period", "Waited for a person in period", r.waitMs],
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
  { outcome = "all", by, teams, sort }: ActivitySearch,
  actorName = "Selected actor",
) {
  const teamsScope = teams ? "All visible teams" : "Joined teams";
  const scope = data.view
    ? `${plain(data.view.name)} (version ${data.view.version})`
    : teamsScope;
  const actors = new Map<ActorId, { name: string; count: number }>();
  const groups = [];
  for (const kind of ["completed", "canceled", "open"] as const) {
    if (outcome === "closed" && kind === "open") continue;
    if (outcome !== kind && outcome !== "closed" && outcome !== "all") continue;
    const rows = [];
    for (const r of data.rows) {
      if (r.outcome !== kind) continue;
      if (kind === outcome && r.closer) {
        const current = actors.get(r.closer.id);
        actors.set(r.closer.id, {
          name: current?.name ?? plain(r.closer.name),
          count: (current?.count ?? 0) + 1,
        });
      }
      if (!by || r.closer?.id === by) rows.push(r);
    }
    if (sort === "open")
      rows.sort(
        (a, b) =>
          (b.totalOpenMs ?? b.openMs ?? -1) - (a.totalOpenMs ?? a.openMs ?? -1),
      );
    if (sort === "wait")
      rows.sort((a, b) => (b.waitMs ?? -1) - (a.waitMs ?? -1));
    const items = rows.map(facts);
    const quiet = kind === "open" ? data.quietOpen : 0;
    const label = outcomes[kind];
    const heading = `${label} ${items.length + quiet}`;
    groups.push({ label, heading, quiet, items });
  }
  if (by && !actors.has(by))
    actors.set(by, { name: plain(actorName), count: 0 });
  const filter =
    outcomes[outcome] + (by ? ` · By ${actors.get(by)?.name}` : "");
  return {
    scope,
    filter,
    groups,
    actors: [...actors]
      .map(([id, { name, count }]) => [name, id, count] as const)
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
