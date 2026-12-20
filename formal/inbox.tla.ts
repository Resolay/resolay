import type { NotificationId } from "@resolay/schema";
import { newestShownId, unreadBadgeOf } from "../apps/web/src/inbox.ts";

type Task = "alpha" | "beta";
type Change = "read" | "unread" | "read-all";
type Arrival = { seq: number; task: Task };
type Row = Arrival & { id: NotificationId; read: boolean; snoozed: boolean };
type Request = { change: Change; id: NotificationId; through: number };
type Group = {
  id: NotificationId;
  seq: number;
  task: Task;
  unread: boolean;
  snoozed: boolean;
};

export const inboxOptions = { boundReadAll: true };

const events: Arrival[] = [];
let fanoutSeq = 0;
let fanoutThrough = 0;
const rows: Row[] = [];
let snooze: "unused" | "active" | "expired" = "unused";
let request: Request | null = null;
let readAfterBoundary = false;
let readHiddenGroup = false;

export const appendEvent = (task: Task) => {
  if (events.length === 3 || (events.length === 0 && task === "beta")) return;
  events.push({ seq: events.length + 1, task });
};

export const beginNotificationFanOut = () => {
  if (fanoutThrough === 0 && events.length > fanoutSeq) {
    fanoutThrough = events.length;
  }
};

export const commitNotificationFanOut = () => {
  if (fanoutThrough === 0) return;
  for (const event of events.slice(fanoutSeq, fanoutThrough)) {
    rows.push({
      ...event,
      id: String(event.seq) as NotificationId,
      read: false,
      snoozed: false,
    });
  }
  fanoutSeq = fanoutThrough;
  fanoutThrough = 0;
};

function awake(row: Row): boolean {
  return !row.snoozed || snooze === "expired";
}

function inboxGroups(includeSnoozed: boolean, unreadOnly: boolean): Group[] {
  const groups = Map.groupBy(rows, (row) => row.task);
  const shown: Group[] = [];
  for (const group of groups.values()) {
    const latest = group.at(-1);
    if (!latest) continue;
    const snoozed = group.every((row) => !awake(row));
    const unread = group.some((row) => !row.read && (snoozed || awake(row)));
    if ((includeSnoozed || !snoozed) && (!unreadOnly || unread)) {
      shown.push({
        id: latest.id,
        seq: latest.seq,
        task: latest.task,
        unread,
        snoozed,
      });
    }
  }
  return shown.sort((left, right) => right.seq - left.seq);
}

export const viewInbox = (task: Task, change: Change) => {
  if (request !== null) return;
  const shown = inboxGroups(change !== "read-all", false);
  const id =
    change === "read-all"
      ? newestShownId(shown)
      : shown.find((group) => group.task === task)?.id;
  if (id) request = { change, id, through: 0 };
};

export const resolveNotificationId = () => {
  if (!request || request.through > 0) return;
  const named = rows.find((row) => row.id === request?.id);
  if (named) request.through = named.seq;
};

export const applyInboxChange = () => {
  if (!request || request.through === 0) return;
  const { change, through } = request;
  const named = rows.find((row) => row.seq === through);
  const awakeTasks = new Set(rows.filter(awake).map((row) => row.task));
  for (const row of rows) {
    const bounded = change !== "read-all" || inboxOptions.boundReadAll;
    if (bounded && row.seq > through) continue;
    if (change === "read-all") {
      if (!awakeTasks.has(row.task) || row.read) continue;
      row.read = true;
      readAfterBoundary ||= row.seq > through;
      readHiddenGroup ||= !rows.some(
        (other) => other.task === row.task && awake(other),
      );
    } else if (row.task === named?.task) {
      row.read = change === "read";
      readAfterBoundary ||= row.read && row.seq > through;
    }
  }
  request = null;
};

export const snoozeGroup = (task: Task) => {
  if (snooze !== "unused" || !rows.some((row) => row.task === task)) return;
  for (const row of rows) {
    if (row.task === task) row.snoozed = true;
  }
  snooze = "active";
};

export const expireSnoozes = () => {
  if (snooze === "active") snooze = "expired";
};

export const newArrivalsStayUnread = () => !readAfterBoundary;

export const readAllLeavesSnoozedGroups = () => !readHiddenGroup;

export const unreadCountMatchesRows = () => {
  const displayed = inboxGroups(false, true);
  const unreadTasks = new Set(
    rows
      .filter((row) => !row.read && (!row.snoozed || snooze === "expired"))
      .map((row) => row.task),
  );
  return (
    unreadBadgeOf({ data: displayed, nextCursor: null }) ===
    (unreadTasks.size === 0 ? null : String(unreadTasks.size))
  );
};

export const newestNotificationPerTask = () => {
  const displayed = inboxGroups(true, false);
  return (
    displayed.length === new Set(rows.map((row) => row.task)).size &&
    new Set(displayed.map((group) => group.task)).size === displayed.length &&
    displayed.every(
      (group, index) =>
        group.seq < (displayed[index - 1]?.seq ?? Infinity) &&
        group.seq ===
          Math.max(
            ...rows
              .filter((row) => row.task === group.task)
              .map((row) => row.seq),
          ),
    )
  );
};

export const snoozedGroupsFollowAwakeRows = () => {
  const shownByDefault = inboxGroups(false, false);
  return inboxGroups(true, false).every((group) => {
    const groupRows = rows.filter((row) => row.task === group.task);
    const awakeRows = groupRows.filter(
      (row) => !row.snoozed || snooze === "expired",
    );
    const hidden = awakeRows.length === 0;
    return (
      group.snoozed === hidden &&
      shownByDefault.some((other) => other.task === group.task) === !hidden &&
      group.unread === (hidden ? groupRows : awakeRows).some((row) => !row.read)
    );
  });
};
