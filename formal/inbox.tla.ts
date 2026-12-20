import type { NotificationId } from "@resolay/schema";
import { newestShownId, unreadBadgeOf } from "../apps/web/src/inbox.ts";

type Task = "alpha" | "beta";
type Change = "read" | "unread" | "read-all" | "snooze" | "unsnooze";
type Arrival = { seq: number; task: Task };
type Row = Arrival & { id: NotificationId; read: boolean; snoozed: boolean };
type Request = {
  change: Change;
  id: NotificationId;
  viewed: number;
  published: number;
  task: Task | null;
  named: Arrival | null;
};
type Group = Row & { unread: boolean };

const mutation = {};
const inboxOptions = {
  boundReadAll: true,
  lookupLatest: false,
  ignoreRead: false,
  boundSnooze: true,
  oldestView: false,
  readHidden: false,
  omitBadge: false,
  oldestGroup: false,
  showHidden: false,
  ...mutation,
};

const events: Arrival[] = [];
let fanoutSeq = 0;
let fanoutThrough = 0;
const rows: Row[] = [];
let groups: Group[] = [];
let snooze: "unused" | "active" | "expired" = "unused";
let request: Request | null = null;
let readAfterBoundary = false;
let readHiddenGroup = false;
let wrongRead = false;
let wrongSnooze = false;
let wrongView = false;
let wrongBadge = false;
let wrongGroup = false;
let wrongVisibility = false;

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
  refreshInbox();
};

function awake(row: Row): boolean {
  return !row.snoozed || snooze === "expired";
}

function inboxGroups(includeSnoozed: boolean, unreadOnly: boolean): Group[] {
  return groups.filter(
    (group) =>
      (includeSnoozed ||
        !group.snoozed ||
        (inboxOptions.showHidden && !unreadOnly)) &&
      (!unreadOnly || group.unread),
  );
}

function refreshInbox() {
  const byTask = Map.groupBy(rows, (row) => row.task);
  const displayed: Group[] = [];
  for (const group of byTask.values()) {
    const latest = eventGroupRepresentative(group);
    if (!latest) continue;
    const snoozed = group.every((row) => !awake(row));
    const unread = group.some((row) => !row.read && (snoozed || awake(row)));
    displayed.push({ ...latest, unread, snoozed });
  }
  groups = displayed.sort((left, right) => right.seq - left.seq);
  const unread = inboxGroups(false, true);
  const unreadTasks = new Set(
    rows.filter((row) => !row.read && awake(row)).map((row) => row.task),
  );
  const badgeRows = inboxOptions.omitBadge ? unread.slice(1) : unread;
  wrongBadge =
    unreadBadgeOf({ data: badgeRows, nextCursor: null }) !==
    (unreadTasks.size === 0 ? null : String(unreadTasks.size));

  const shown = inboxGroups(false, false);
  wrongGroup =
    groups.length !== new Set(rows.map((row) => row.task)).size ||
    new Set(groups.map((group) => group.task)).size !== groups.length;
  wrongVisibility = false;
  for (const [index, group] of groups.entries()) {
    const groupRows = rows.filter((row) => row.task === group.task);
    const awakeRows = groupRows.filter(awake);
    const hidden = awakeRows.length === 0;
    wrongGroup ||=
      group.seq >= (groups[index - 1]?.seq ?? Infinity) ||
      group.seq !== Math.max(...groupRows.map((row) => row.seq));
    wrongVisibility ||=
      group.snoozed !== hidden ||
      shown.some((other) => other.task === group.task) === hidden ||
      group.unread !==
        (hidden ? groupRows : awakeRows).some((row) => !row.read);
  }
}

function eventGroupRepresentative(group: Row[]): Row | undefined {
  return inboxOptions.oldestGroup ? group[0] : group.at(-1);
}

export const viewInbox = (task: Task, change: Change, showSnoozed: boolean) => {
  if (request || (change === "snooze" && snooze !== "unused")) return;
  if (change === "read-all" && task !== "alpha") return;
  const bulk = change === "read-all";
  const shown = inboxGroups(showSnoozed, false);
  const id = bulk
    ? inboxOptions.oldestView
      ? shown.at(-1)?.id
      : newestShownId(shown)
    : shown.find((group) => group.task === task)?.id;
  const visibleRows = rows.filter(
    (row) =>
      (bulk || row.task === task) &&
      (showSnoozed ||
        rows.some((other) => other.task === row.task && awake(other))),
  );
  const viewed = visibleRows.at(-1);
  wrongView ||= (id ?? null) !== (viewed?.id ?? null);
  if (id && viewed) {
    request = {
      change,
      id,
      viewed: viewed.seq,
      published:
        !inboxOptions.boundReadAll || inboxOptions.lookupLatest ? fanoutSeq : 0,
      task: bulk ? null : task,
      named: null,
    };
  }
};

export const resolveNotificationId = () => {
  if (!request || request.named) return;
  const named = rows.find((row) => row.id === request?.id);
  const latest = rows.at(-1);
  if (
    inboxOptions.lookupLatest &&
    request.change === "read" &&
    latest &&
    latest.seq > request.published &&
    latest.task === named?.task
  ) {
    request.named = { seq: latest.seq, task: latest.task };
    return;
  }
  if (named) request.named = { seq: named.seq, task: named.task };
};

export const applyInboxChange = () => {
  if (!request?.named) return;
  const { change, viewed, published, task, named } = request;
  const awakeTasks = new Set(rows.filter(awake).map((row) => row.task));
  const bulk = change === "read-all";
  const isSnooze = change === "snooze" || change === "unsnooze";
  const original = rows.map((row) => ({ ...row }));
  for (const row of rows) {
    const inArrivalRace = fanoutSeq > published;
    const bounded = isSnooze
      ? inboxOptions.boundSnooze
      : !bulk || inboxOptions.boundReadAll || !inArrivalRace;
    if (bounded && row.seq > named.seq) continue;
    if (bulk) {
      if (awakeTasks.has(row.task) || inboxOptions.readHidden) row.read = true;
    } else if (row.task === named.task) {
      if (isSnooze) row.snoozed = change === "snooze";
      else if (!inboxOptions.ignoreRead || change !== "read")
        row.read = change === "read";
    }
  }

  for (const [index, before] of original.entries()) {
    const after = rows[index];
    const shownAtUpdate = original.some(
      (other) => other.task === before.task && awake(other),
    );
    const inScope =
      before.seq <= viewed && (bulk ? shownAtUpdate : before.task === task);
    const expectedRead =
      inScope && !isSnooze ? change !== "unread" : before.read;
    const expectedSnooze =
      inScope && isSnooze ? change === "snooze" : before.snoozed;
    wrongSnooze ||= after.snoozed !== expectedSnooze;
    if (after.read === expectedRead) continue;
    if (!before.read && after.read && before.seq > viewed)
      readAfterBoundary = true;
    else if (bulk && !shownAtUpdate) readHiddenGroup = true;
    else wrongRead = true;
  }
  if (change === "snooze") snooze = "active";
  request = null;
  refreshInbox();
};

export const expireSnoozes = () => {
  if (snooze === "active") {
    snooze = "expired";
    refreshInbox();
  }
};

export const newArrivalsStayUnread = () => !readAfterBoundary;

export const readAllLeavesSnoozedGroups = () => !readHiddenGroup;

export const readMatchesView = () => !wrongRead;

export const snoozeMatchesView = () => !wrongSnooze;

export const viewUsesNewestShown = () => !wrongView;

export const unreadCountMatchesRows = () => !wrongBadge;

export const newestNotificationPerTask = () => !wrongGroup;

export const snoozedGroupsFollowAwakeRows = () => !wrongVisibility;
