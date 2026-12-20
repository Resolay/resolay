import type {
  Notification,
  NotificationId,
  NotificationType,
} from "@resolay/schema";
import { insideKeyOwner } from "./shell-keys.ts";

const inboxPhrases: Record<NotificationType, string> = {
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

export function inboxSentence({
  actor,
  type,
}: Pick<Notification, "actor" | "type">): string {
  return `${actor?.displayName ?? "Resolay"} ${inboxPhrases[type]}`;
}

export function notificationIconPath(type: NotificationType): string {
  switch (type) {
    case "taskAssignedToYou":
    case "taskDelegatedToYou":
    case "taskReturnedToYou":
    case "taskUnassignedFromYou":
      return "M10.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM3 13.5v-1a3 3 0 0 1 3-3h4a3 3 0 0 1 3 3v1";
    case "taskMention":
    case "taskCommentMention":
      return "M10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm0-2.5V9a1.5 1.5 0 0 0 3 0V8A5.5 5.5 0 1 0 8 13.5h2";
    case "taskNewComment":
      return "M5 3h6a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H7l-4 2V5a2 2 0 0 1 2-2Z";
    case "taskStatusChanged":
      return "M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM5.5 8l1.75 1.75L10.5 6.5";
    case "taskPriorityUrgent":
      return "M8 2.5v7M8 12.5v1";
    case "taskUnblocked":
      return "M5 7V5a3 3 0 0 1 5.83-1M5 7h6a1.5 1.5 0 0 1 1.5 1.5V12a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 12V8.5A1.5 1.5 0 0 1 5 7Z";
  }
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
  "Shift+Backspace": "archiveRead",
};

export type KeyPress = Pick<
  KeyboardEvent,
  "code" | "altKey" | "shiftKey" | "metaKey" | "ctrlKey" | "repeat" | "target"
>;

export function inboxCommandOf(event: KeyPress): InboxCommand | null {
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
  return inboxKeys[`${alt}${shift}${event.code}`] ?? null;
}

type SnoozeChoice = { label: string; until: Date };

export function snoozeChoices(now: Date): SnoozeChoice[] {
  const nineAfter = (days: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9);
  const daysToMonday = 7 - ((now.getDay() + 6) % 7);
  return [
    { label: "1 hour", until: new Date(now.getTime() + 60 * 60 * 1000) },
    { label: "Tomorrow", until: nineAfter(1) },
    { label: "Next week", until: nineAfter(daysToMonday) },
  ];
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

export function firstWakeAt(
  items: readonly Pick<Notification, "snoozedUntilAt">[],
): number | null {
  const wakes = items.flatMap(({ snoozedUntilAt }) =>
    snoozedUntilAt === null ? [] : [Date.parse(snoozedUntilAt)],
  );
  return wakes.length === 0 ? null : Math.min(...wakes);
}
