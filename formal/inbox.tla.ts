import type { NotificationId } from "@resolay/schema";
import { newestShownId, unreadBadgeOf } from "../apps/web/src/inbox.ts";

type Task = "alpha" | "beta";
type InboxChange = "read" | "unread" | "read-all" | "snooze" | "unsnooze";
type Change = InboxChange | "visit";
type Arrival = { seq: number; task: Task };
type Row = Arrival & {
  id: NotificationId;
  mention: boolean;
  read: boolean;
  deadline: number | null;
};
type Request = {
  change: Change;
  id: NotificationId;
  viewed: number;
  published: number;
  task: Task | null;
  named: Arrival | null;
};
type Group = Arrival & {
  id: NotificationId;
  unread: boolean;
  snoozed: boolean;
  wakesAt: number | null;
};

type Search = "all" | "alpha-alpha" | "alpha-beta" | "beta-alpha" | "beta-beta";
const search = "all" as Search;
const nextTasks = search === "all" ? [] : search.split("-");
const mutation = {};
const inboxOptions = {
  boundReadAll: true,
  boundVisit: true,
  keepSnoozedMention: true,
  lookupLatest: false,
  ignoreRead: false,
  boundSnooze: true,
  oldestView: false,
  readHidden: false,
  omitBadge: false,
  oldestGroup: false,
  showHidden: false,
  hideExpired: false,
  keepLateReturnUnread: false,
  ...mutation,
};

const events: Arrival[] = [];
let fanoutSeq = 0;
let fanoutThrough = 0;
const rows: Row[] = [];
let groups: Group[] = [];
let shownIds: NotificationId[] = [];
let badge: string | null = null;
const snoozeDeadline = 1;
const giveBackSeq = 2;
let snoozedOnce = false;
let now = 0;
let coveredChange: "stale-snooze" | "post-view-read" | null = null;
let request: Request | null = null;
let readAfterBoundary = false;
let readHiddenGroup = false;
let wrongRead = false;
let wrongSnooze = false;
let wrongView = false;
let wrongBadge = false;
let wrongGroup = false;
let wrongVisibility = false;
let returnUndone = false;
let wrongReturn = false;

export const appendEvent = (task: Task) => {
  const fixedTask =
    events.length === 0 ? "alpha" : nextTasks[events.length - 1];
  if (events.length === 3 || (fixedTask !== undefined && fixedTask !== task))
    return;
  events.push({ seq: events.length + 1, task });
};

export const beginNotificationFanOut = () => {
  if (fanoutThrough === 0 && events.length > fanoutSeq) {
    fanoutThrough = events.length;
  }
};

export const undoGiveBack = () => {
  if (returnUndone || events[giveBackSeq - 1]?.task !== "alpha") return;
  returnUndone = true;
  const notice = rows.find((row) => row.seq === giveBackSeq);
  if (notice) notice.read = true;
  wrongReturn ||= rows.some((row) => row.seq === giveBackSeq && !row.read);
  refreshInbox();
};

export const commitNotificationFanOut = () => {
  if (fanoutThrough === 0) return;
  for (const event of events.slice(fanoutSeq, fanoutThrough)) {
    const undone = returnUndone && event.seq === giveBackSeq;
    const read = undone && !inboxOptions.keepLateReturnUnread;
    wrongReturn ||= undone && !read;
    rows.push({
      ...event,
      id: String(event.seq) as NotificationId,
      mention: event.seq === 1,
      read,
      deadline: null,
    });
  }
  fanoutSeq = fanoutThrough;
  fanoutThrough = 0;
  refreshInbox();
};

function awake(row: Row): boolean {
  return row.deadline === null || row.deadline <= now;
}

function expectedAwake(row: Row, time: number): boolean {
  return !(row.deadline !== null && time < row.deadline);
}

function inboxGroups(includeSnoozed: boolean, unreadOnly: boolean): Group[] {
  return groups.filter(
    (group) =>
      (includeSnoozed ||
        !group.snoozed ||
        (inboxOptions.showHidden && !unreadOnly)) &&
      (!unreadOnly || group.unread) &&
      (includeSnoozed ||
        unreadOnly ||
        !inboxOptions.hideExpired ||
        !rows
          .filter((row) => row.task === group.task)
          .every((row) => row.deadline !== null && row.deadline <= now)),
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
    const wakesAt = snoozed
      ? Math.min(...group.map((row) => row.deadline ?? Infinity))
      : null;
    displayed.push({
      task: latest.task,
      seq: latest.seq,
      id: latest.id,
      unread,
      snoozed,
      wakesAt,
    });
  }
  groups = displayed.sort((left, right) => right.seq - left.seq);
  const unread = inboxGroups(false, true);
  const unreadTasks = new Set(
    rows
      .filter((row) => !row.read && expectedAwake(row, now))
      .map((row) => row.task),
  );
  const badgeRows = inboxOptions.omitBadge ? unread.slice(1) : unread;
  badge = unreadBadgeOf({ data: badgeRows, nextCursor: null });
  wrongBadge =
    badge !== (unreadTasks.size === 0 ? null : String(unreadTasks.size));

  const shown = inboxGroups(false, false);
  shownIds = shown.map((group) => group.id);
  wrongGroup =
    groups.length !== new Set(rows.map((row) => row.task)).size ||
    new Set(groups.map((group) => group.task)).size !== groups.length;
  wrongVisibility = false;
  for (const [index, group] of groups.entries()) {
    const groupRows = rows.filter((row) => row.task === group.task);
    const awakeRows = groupRows.filter((row) => expectedAwake(row, now));
    const hidden = awakeRows.length === 0;
    wrongGroup ||=
      group.seq >= (groups[index - 1]?.seq ?? Infinity) ||
      group.seq !== Math.max(...groupRows.map((row) => row.seq));
    wrongVisibility ||=
      group.snoozed !== hidden ||
      group.wakesAt !== (hidden ? snoozeDeadline : null) ||
      shownIds.includes(group.id) === hidden ||
      group.unread !==
        (hidden ? groupRows : awakeRows).some((row) => !row.read);
  }
}

function eventGroupRepresentative(group: Row[]): Row | undefined {
  return inboxOptions.oldestGroup ? group[0] : group.at(-1);
}

export const viewInbox = (
  task: Task,
  change: InboxChange,
  showSnoozed: boolean,
) => {
  if (request || (change === "snooze" && snoozedOnce)) return;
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
        rows.some(
          (other) => other.task === row.task && expectedAwake(other, now),
        )),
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

export const visitTask = (task: Task) => {
  if (request) return;
  const viewed = events.length;
  request = {
    change: "visit",
    id: String(viewed) as NotificationId,
    viewed,
    published: !inboxOptions.boundVisit ? fanoutSeq : 0,
    task,
    named: { seq: viewed, task },
  };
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
  const visit = change === "visit";
  const isSnooze = change === "snooze" || change === "unsnooze";
  const original = rows.map((row) => ({ ...row }));
  for (const row of rows) {
    const inArrivalRace = fanoutSeq > published;
    const bounded = isSnooze
      ? inboxOptions.boundSnooze
      : visit
        ? inboxOptions.boundVisit
        : !bulk || inboxOptions.boundReadAll || !inArrivalRace;
    if (bounded && row.seq > named.seq) continue;
    if (bulk) {
      if (awakeTasks.has(row.task) || inboxOptions.readHidden) row.read = true;
    } else if (visit) {
      if (
        row.task === named.task &&
        awakeTasks.has(row.task) &&
        (!row.mention || awake(row) || !inboxOptions.keepSnoozedMention)
      )
        row.read = true;
    } else if (row.task === named.task) {
      if (isSnooze) row.deadline = change === "snooze" ? snoozeDeadline : null;
      else if (!inboxOptions.ignoreRead || change !== "read")
        row.read = change === "read";
    }
  }

  for (const [index, before] of original.entries()) {
    const after = rows[index];
    const shownAtUpdate = original.some(
      (other) => other.task === before.task && expectedAwake(other, now),
    );
    const inScope =
      before.seq <= viewed &&
      (bulk
        ? shownAtUpdate
        : visit
          ? before.task === task &&
            shownAtUpdate &&
            (!before.mention || expectedAwake(before, now))
          : before.task === task);
    const expectedRead =
      inScope && !isSnooze ? change !== "unread" : before.read;
    const expectedDeadline =
      inScope && isSnooze
        ? change === "snooze"
          ? snoozeDeadline
          : null
        : before.deadline;
    wrongSnooze ||= after.deadline !== expectedDeadline;
    if (after.read === expectedRead) continue;
    if (!before.read && after.read && before.seq > viewed)
      readAfterBoundary = true;
    else if (bulk && !shownAtUpdate) readHiddenGroup = true;
    else wrongRead = true;
  }
  if (search === "all") {
    const viewedRow = rows.find((row) => row.seq === viewed);
    const newer = rows.find((row) => row.seq > viewed && row.task === task);
    if (newer && viewedRow && named.seq === viewed) {
      if (
        change === "snooze" &&
        viewedRow.deadline === snoozeDeadline &&
        awake(newer)
      ) {
        coveredChange = "stale-snooze";
      } else if (change === "read" && viewedRow.read && !newer.read) {
        coveredChange = "post-view-read";
      }
    }
  }
  if (change === "snooze") snoozedOnce = true;
  request = null;
  refreshInbox();
};

export const expireSnoozes = () => {
  if (snoozedOnce && now < snoozeDeadline) {
    now = snoozeDeadline;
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

export const undoneGiveBackIsRead = () => !wrongReturn;

export const inboxCoverage = {
  get staleSnooze() {
    return coveredChange === "stale-snooze";
  },
  get postViewRead() {
    return coveredChange === "post-view-read";
  },
};
