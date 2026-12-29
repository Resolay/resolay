import type {
  InboxTab,
  Notification,
  NotificationId,
  NotificationType,
} from "@resolay/schema";
import { insideKeyOwner } from "./shell-keys.ts";

export const serverName = "Resolay";

const inboxPhrases: Partial<Record<NotificationType, string>> = {
  taskAssignedToYou: "assigned you",
  taskDelegatedToYou: "delegated it to you",
  taskReturnedToYou: "handed it back to you",
  taskUnassignedFromYou: "unassigned you",
  taskMention: "mentioned you",
  taskCommentMention: "mentioned you in a comment",
  taskNewComment: "commented",
  taskStatusChanged: "changed the status",
  taskPriorityUrgent: "set the priority to Urgent",
  taskUnblocked: "unblocked it",
};

const prPhrases: Partial<Record<NotificationType, (pr: string) => string>> = {
  pullRequestMerged: (pr) => `${pr} was merged`,
  pullRequestClosed: (pr) => `${pr} was closed`,
  pullRequestChecksFailed: (pr) => `Checks failed on ${pr}`,
  pullRequestChangesRequested: (pr) => `Changes were requested on ${pr}`,
  pullRequestApproved: (pr) => `${pr} was approved`,
};

export function inboxSentence({
  actor,
  type,
  pullRequest,
  status,
  task,
}: Pick<Notification, "actor" | "type" | "pullRequest" | "status"> & {
  task?: Pick<Notification["task"], "statusType">;
}): string {
  const pr = pullRequest
    ? `${pullRequest.repository}#${pullRequest.number}`
    : "A pull request";
  const now =
    task?.statusType === "completed" || task?.statusType === "canceled"
      ? ` · now ${task.statusType}`
      : "";
  if (type === "taskStatusChanged") {
    if (pullRequest) {
      const move = status ? `moved it to ${status.name}` : inboxPhrases[type];
      return `${serverName} ${move} · ${pr}${now}`;
    }
    return `${actor?.displayName ?? serverName} ${inboxPhrases[type]}${now}`;
  }
  const base =
    prPhrases[type]?.(pr) ??
    `${actor?.displayName ?? serverName} ${inboxPhrases[type] ?? ""}`;
  return `${base}${now}`;
}

export function taskHref({
  task,
  readAt,
  unreadMentionCommentId,
  mentionPreview,
}: Pick<
  Notification,
  "task" | "readAt" | "unreadMentionCommentId" | "mentionPreview"
>) {
  const mention =
    readAt === null && (mentionPreview?.commentId ?? unreadMentionCommentId);
  const hash = mention ? `comment-${mention}` : "";
  return { hash, href: `/tasks/${task.identifier}${hash && `#${hash}`}` };
}

export type InboxCommand =
  | "toggleRead"
  | "readAll"
  | "snooze"
  | "archive"
  | "archiveRead";

const inboxKeys: Partial<Record<string, InboxCommand>> = {
  KeyU: "toggleRead",
  "Alt+KeyU": "readAll",
  KeyH: "snooze",
  Backspace: "archive",
  Delete: "archive",
  "Shift+Backspace": "archiveRead",
  "Shift+Delete": "archiveRead",
};

export type KeyPress = Pick<
  KeyboardEvent,
  "code" | "altKey" | "shiftKey" | "metaKey" | "ctrlKey" | "repeat" | "target"
>;

export function inboxCommandOf(event: KeyPress): InboxCommand | null;
export function inboxCommandOf(
  event: KeyPress,
  task: true,
): InboxCommand | "next" | "previous" | null;
export function inboxCommandOf(event: KeyPress, task = false) {
  if (
    event.metaKey ||
    event.ctrlKey ||
    event.repeat ||
    insideKeyOwner(event.target)
  ) {
    return null;
  }
  const alt = event.altKey ? "Alt+" : "";
  const shift = event.shiftKey ? "Shift+" : "";
  const key = `${alt}${shift}${event.code}`;
  if (task && key === "KeyJ") return "next";
  if (task && key === "KeyK") return "previous";
  return inboxKeys[key] ?? null;
}

type SnoozeChoice = { label: string; until: Date };

export function snoozeChoices(now: Date): SnoozeChoice[] {
  const nineAfter = (days: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);
  const daysToMonday = 7 - ((now.getDay() + 6) % 7);
  const laterToday = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  const endOfWorkday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    18,
  );
  return [
    { label: "1 hour", until: new Date(now.getTime() + 60 * 60 * 1000) },
    ...(laterToday.getTime() <= endOfWorkday.getTime()
      ? [{ label: "Later today", until: laterToday }]
      : []),
    { label: "Tomorrow", until: nineAfter(1) },
    { label: "Next week", until: nineAfter(daysToMonday) },
  ];
}

export function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

const sameDayTime = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const otherDayTime = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
});

export function snoozeChoiceTime(until: Date, now: Date): string {
  return (sameLocalDay(until, now) ? sameDayTime : otherDayTime).format(until);
}

export function localDateTimeInput(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

export function newestShownId(
  serverOrder: readonly Pick<Notification, "id">[],
): NotificationId | null {
  return serverOrder[0]?.id ?? null;
}

export const unreadBadgePageSize = 100;

export function unreadBadgeOf(page: {
  data: readonly unknown[];
  nextCursor: string | null;
}): string | null {
  if (page.nextCursor !== null || page.data.length >= unreadBadgePageSize) {
    return `${unreadBadgePageSize - 1}+`;
  }
  return page.data.length === 0 ? null : String(page.data.length);
}

type Tabbed = Pick<Notification, "inboxTab" | "readAt" | "snoozedUntilAt">;

export function everyItemHasATab(
  items: readonly Pick<Tabbed, "inboxTab">[],
): boolean {
  return items.every(({ inboxTab }) => inboxTab !== undefined);
}

export function unreadCountOf(
  tab: InboxTab | undefined,
  items: readonly Tabbed[],
): string | null {
  const unread = items.filter(
    ({ inboxTab, readAt, snoozedUntilAt }) =>
      (tab === undefined || inboxTab === tab) &&
      readAt === null &&
      snoozedUntilAt === null,
  );
  return unreadBadgeOf({ data: unread, nextCursor: null });
}

export function firstWakeAt(
  items: readonly Pick<Notification, "snoozedUntilAt">[],
): number | null {
  const wakes = items.flatMap(({ snoozedUntilAt }) =>
    snoozedUntilAt === null ? [] : [Date.parse(snoozedUntilAt)],
  );
  return wakes.length === 0 ? null : Math.min(...wakes);
}

export type UndoStep = {
  sent?: boolean;
  waiting?: "pending" | "refused" | undefined;
  replaces?: boolean;
};

export function isLatestUndo(steps: readonly UndoStep[], step: UndoStep) {
  const index = steps.indexOf(step);
  return (
    index !== -1 &&
    !steps
      .slice(index + 1)
      .some(
        (later) =>
          later.replaces &&
          (later.waiting === "pending" ||
            (!later.sent && later.waiting !== "refused")),
      )
  );
}
