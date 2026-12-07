import type {
  Notification,
  NotificationId,
  NotificationType,
} from "@resolay/schema";
import { ownsKeys } from "./ui/use-row-navigation.ts";

export const inboxPhrases: Record<NotificationType, string> = {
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
  "code" | "altKey" | "shiftKey" | "metaKey" | "ctrlKey" | "target"
>;

function insideKeyOwner(target: EventTarget | null): boolean {
  return (
    target !== null &&
    "closest" in target &&
    typeof target.closest === "function" &&
    target.closest(ownsKeys) !== null
  );
}

export function inboxCommandOf(event: KeyPress): InboxCommand | null {
  if (event.metaKey || event.ctrlKey || insideKeyOwner(event.target)) {
    return null;
  }
  const alt = event.altKey ? "Alt+" : "";
  const shift = event.shiftKey ? "Shift+" : "";
  return inboxKeys[`${alt}${shift}${event.code}`] ?? null;
}

export type SnoozeChoice = { label: string; until: Date };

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

type Shown = Pick<Notification, "id" | "createdAt">;

function newer(a: Shown, b: Shown): boolean {
  const gap = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  return gap > 0 || (gap === 0 && a.id > b.id);
}

export function newestShownId(items: readonly Shown[]): NotificationId | null {
  const newest = items.reduce<Shown | null>(
    (found, item) => (found === null || newer(item, found) ? item : found),
    null,
  );
  return newest?.id ?? null;
}
