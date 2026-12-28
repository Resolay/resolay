import type { StatusType, Task, TaskChanges, TaskSpan } from "@resolay/schema";
import { isResolved } from "./graph.ts";
import { type Place, standingAfter, withTimes } from "./task-since.ts";
import type { Writer } from "./tasks.ts";

const neverReopens = { entered: "canceled", left: "backlog" } as const;

type Kept = Pick<Task, "assigneeId" | "delegateId" | "archivedAt">;

export function spansOf(
  task: Pick<
    Task,
    "statusId" | "holderId" | "createdAt" | "isWaiting" | "archivedAt"
  > & { waitingSince?: string | null | undefined },
  {
    entries,
    types,
    blockerFinished,
  }: {
    entries: readonly { by: Writer; at: string; changes: TaskChanges }[];
    types: ReadonlyMap<string, StatusType>;
    blockerFinished: Date | null | undefined;
  },
  since?: Date,
) {
  const starts: (Omit<TaskSpan, "from" | "to" | "statusType"> & {
    from: number;
  })[] = [];
  let last = null as (Place & ReturnType<typeof standingAfter>) | null;
  const kept = { assigneeId: null, delegateId: null, archivedAt: null } as Kept;
  let previous = Date.parse(task.createdAt);
  let consistent =
    entries[0]?.changes.statusId?.from === null &&
    Date.parse(entries[0].at) === previous;
  for (const { by, at, changes } of entries) {
    const instant = Date.parse(at);
    const old = changes.statusId?.from;
    consistent &&= old === undefined || old === (last?.statusId ?? null);
    consistent &&= instant >= previous;
    previous = instant;
    for (const key of ["assigneeId", "delegateId", "archivedAt"] as const) {
      if (changes[key] && changes[key].from !== kept[key]) consistent = false;
    }
    if (changes.assigneeId) kept.assigneeId = changes.assigneeId.to;
    if (changes.delegateId) kept.delegateId = changes.delegateId.to;
    if (changes.archivedAt) kept.archivedAt = changes.archivedAt.to;
    const statusId = changes.statusId?.to ?? last?.statusId ?? task.statusId;
    const holderId = kept.delegateId ?? kept.assigneeId;
    const type = changes.statusId ? types.get(statusId) : last?.statusType;
    const place = { statusId, holderId };
    const standing = standingAfter(
      last,
      { ...place, statusType: type ?? neverReopens.entered },
      { by, at },
    );
    last = { ...standing, ...place, statusType: type ?? neverReopens.left };
    const unblocked = { isBlocked: false, archivedAt: kept.archivedAt };
    const waiting = types.has(statusId) && withTimes(unblocked, last).isWaiting;
    const open = starts.at(-1);
    const moved = open?.statusId !== statusId || open.holderId !== holderId;
    if (!moved && open.waiting === waiting) continue;
    starts.push({ from: instant, ...place, waiting });
  }
  const { statusId, holderId, isWaiting: waiting = false } = task;
  const previousSpan = starts.pop();
  const latest = previousSpan?.from ?? Date.parse(task.createdAt);
  const from =
    waiting && task.waitingSince ? Date.parse(task.waitingSince) : latest;
  if (from > latest && previousSpan)
    starts.push({ ...previousSpan, waiting: false });
  const shown = [...starts, { from, statusId, holderId, waiting }].map(
    (span) => {
      const start = new Date(
        since ? Math.max(span.from, since.getTime()) : span.from,
      );
      const statusType = types.get(span.statusId) ?? null;
      return { ...span, statusType, from: start.toISOString() };
    },
  );
  const at = blockerFinished?.toISOString();
  const spans = shown.flatMap((span, n) => {
    const to = shown[n + 1]?.from ?? null;
    if (to === span.from) return [];
    if (!span.waiting || !to || !at || at <= span.from || at > to)
      return [{ ...span, to }];
    const blocked = { ...span, to: at, waiting: false };
    return at === to ? [blocked] : [blocked, { ...span, from: at, to }];
  });
  consistent &&=
    last?.statusId === statusId &&
    last.holderId === holderId &&
    kept.archivedAt === task.archivedAt;
  return { spans, consistent };
}

export function elapsedTimes(
  { spans, consistent }: ReturnType<typeof spansOf>,
  actors: ReadonlyMap<string, Writer>,
  end: Date,
) {
  const unknown = { openMs: null, agentMs: null, waitMs: null };
  if (!consistent) return unknown;
  const total = { openMs: 0, agentMs: 0, waitMs: 0 };
  let known = true;
  for (const { from, to, statusType, holderId, waiting } of spans) {
    const ms = (to ? Date.parse(to) : end.getTime()) - Date.parse(from);
    if (ms === 0) continue;
    if (ms < 0 || !statusType) return unknown;
    if (isResolved(statusType)) continue;
    total.openMs += ms;
    if (!holderId) continue;
    const kind = actors.get(holderId)?.kind;
    if (kind === "agent") total.agentMs += ms;
    else if (kind !== "human") known = false;
    else if (waiting) total.waitMs += ms;
  }
  return known ? total : { ...unknown, openMs: total.openMs };
}
