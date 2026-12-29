import {
  type ActivityEntry,
  ActivityKind,
  type ActivityStatus,
  ActorId,
  type TaskChanges,
  ViewId,
} from "@resolay/schema";
import { delegationEnded, pullRequestSentence } from "./changes.ts";
import { calendarDay, shortDay } from "./due.ts";

export const kindLabels: Record<ActivityKind, string> = {
  created: "Created",
  status: "Status",
  assignment: "Assignment",
  comment: "Comments",
  other: "Other",
};

export type ActivitySearch = {
  group?: "task" | undefined;
  period?: "day" | "7d" | "week" | undefined;
  outcome?: keyof typeof outcomes | undefined;
  report?: true | undefined;
  by?: ActorId | undefined;
  sort?: "open" | "wait" | undefined;
  view?: ViewId | undefined;
  actor?: ActorId | undefined;
  kind?: string | undefined;
  teams?: "all" | undefined;
};

export const isReport = ({ period, view, outcome, report }: ActivitySearch) =>
  period === "week" || !!(view || outcome || report);

export const thisWeek = {
  group: "task",
  period: "week",
  teams: "all",
} as const;

export const outcomes = {
  all: "All outcomes",
  closed: "Closed",
  completed: "Completed",
  canceled: "Canceled",
  open: "Still open",
} as const;

export function kindsOf(value: unknown): ActivityKind[] {
  const given = typeof value === "string" ? value.split(",") : [];
  return ActivityKind.options.filter((kind) => given.includes(kind));
}

export function activitySearchOf(
  search: Record<string, unknown>,
): ActivitySearch {
  const actor = ActorId.safeParse(search.actor);
  const kinds = kindsOf(search.kind);
  const group = search.group === "task" ? "task" : undefined;
  const period =
    search.period === "day" ||
    search.period === "7d" ||
    search.period === "week"
      ? search.period
      : undefined;
  const view = group ? ViewId.safeParse(search.view).data : undefined;
  const canReport = Boolean(group && (period || view));
  const selected = Object.keys(outcomes).find(
    (value) => value === search.outcome,
  );
  const outcome = canReport
    ? (selected as ActivitySearch["outcome"])
    : undefined;
  const report = canReport && search.report === true ? true : undefined;
  const inReport =
    Boolean(group) && (period === "week" || Boolean(view || outcome || report));
  const sort =
    inReport && (search.sort === "open" || search.sort === "wait")
      ? search.sort
      : undefined;
  return {
    group,
    period,
    outcome,
    report,
    by:
      outcome === "completed" || outcome === "canceled"
        ? ActorId.safeParse(search.by).data
        : undefined,
    sort,
    view,
    actor: actor.data,
    kind: kinds.length > 0 ? kinds.join(",") : undefined,
    teams: search.teams === "all" ? "all" : undefined,
  };
}

type SentencePart =
  | string
  | { side: "from" | "to"; status: ActivityStatus | null };

const changedField: Partial<Record<keyof TaskChanges, string>> = {
  title: "changed title",
  description: "changed description",
  priority: "changed priority",
  dueOn: "changed due date",
  parentId: "changed parent task",
  labelIds: "changed labels",
  projectId: "moved to another team",
  blockerIds: "changed blockers",
  blockingIds: "changed dependencies",
};

export function activitySentence(
  entry: ActivityEntry,
  nameOf = (_id: ActorId, name: string) => name,
): SentencePart[] {
  if (entry.kind === "created") return ["created"];
  if (entry.kind === "comment") {
    return [
      entry.commentType === "agent_progress"
        ? "posted progress on"
        : "commented on",
    ];
  }
  const { changes, status, assignee, delegate } = entry;
  const actions: SentencePart[][] = [];
  if (changes.statusId) {
    actions.push([
      "changed status from ",
      { side: "from", status: status?.from ?? null },
      " to ",
      { side: "to", status: status?.to ?? null },
    ]);
  }
  if (changes.assigneeId) {
    actions.push([
      changes.assigneeId.to === null
        ? "removed the assignee"
        : `assigned ${assignee?.to?.name ?? nameOf(changes.assigneeId.to, "a former member")}`,
    ]);
  }
  if (changes.delegateId) {
    actions.push([
      changes.delegateId.to === null
        ? delegationEnded(entry.actor.id === changes.delegateId.from)
        : `delegated to ${delegate?.to?.name ?? nameOf(changes.delegateId.to, "a former member")}`,
    ]);
  }
  for (const [field, text] of Object.entries(changedField)) {
    if (changes[field as keyof TaskChanges]) actions.push([text]);
  }
  if (changes.pullRequest) {
    actions.push([pullRequestSentence(changes.pullRequest)]);
  }
  if (changes.archivedAt) {
    actions.push([
      changes.archivedAt.to === null
        ? "restored the task"
        : "archived the task",
    ]);
  }
  const outcome = changes.outcomeId;
  if (outcome) {
    for (const [verb, id, hidden, name] of [
      [
        "removed the task from",
        outcome.from,
        outcome.fromHidden,
        entry.outcome?.from?.name,
      ],
      [
        "added the task to",
        outcome.to,
        outcome.toHidden,
        entry.outcome?.to?.name,
      ],
    ] as const) {
      if (hidden || id)
        actions.push([
          `${verb} ${!hidden && name ? `project ${name}` : "a project"}`,
        ]);
    }
  }
  if (actions.length === 0) return ["updated"];
  return [
    ...actions.flatMap((action, index) =>
      index === 0 ? action : [", ", ...action],
    ),
    ...(outcome ? [] : [" on"]),
  ];
}

const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const relativeTime = new Intl.RelativeTimeFormat("en", {
  numeric: "auto",
});

function localDay(date: Date): number {
  const day = new Date(date);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

export function groupByDay<Entry extends { at: string }>(
  entries: readonly Entry[],
  now = new Date(),
) {
  const today = localDay(now);
  const previous = new Date(now);
  previous.setDate(previous.getDate() - 1);
  const yesterday = localDay(previous);
  const groups = new Map<
    number,
    { day: number; label: string; entries: Entry[] }
  >();
  for (const entry of entries) {
    const day = localDay(new Date(entry.at));
    const group = groups.get(day);
    if (group) group.entries.push(entry);
    else
      groups.set(day, {
        day,
        label:
          day === today
            ? "Today"
            : day === yesterday
              ? "Yesterday"
              : dayFormat.format(day),
        entries: [entry],
      });
  }
  return [...groups.values()];
}

export function shortTime(at: string, now: Date) {
  const age = Math.max(now.getTime() - Date.parse(at), 0);
  const minutes = Math.trunc(age / 60_000);
  const hours = Math.trunc(minutes / 60);
  if (hours >= 24) {
    const day = shortDay(calendarDay(new Date(at)), calendarDay(now));
    return { shown: day, spoken: day };
  }
  const spoken = hours
    ? relativeTime.format(-hours, "hour")
    : relativeTime.format(-minutes, "minute");
  if (hours) return { shown: `${hours} h`, spoken };
  return { shown: minutes ? `${minutes} min` : "now", spoken };
}
