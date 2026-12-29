import type {
  ActorId,
  StatusType,
  TaskId,
  TimelineItem,
} from "@resolay/schema";
import { afterEach, expect, test, vi } from "vitest";
import {
  elapsed,
  isQuietUpdate,
  lastUpdate,
  millisecondsSince,
  partitionAgentRows,
  statusTotals,
} from "./elapsed.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

afterEach(() => vi.useRealTimers());

test.each([
  [0, "now"],
  [minute - 1, "now"],
  [minute, "1 min"],
  [hour - 1, "59 min"],
  [hour, "1 h"],
  [day - 1, "23 h"],
  [day, "1 day"],
  [2 * day - 1, "1 day"],
  [2 * day, "2 days"],
  [400 * day, "400 days"],
])("%i ms are written as %s", (milliseconds, words) => {
  expect(elapsed(milliseconds)).toBe(words);
});

test.each([
  [0, null, "last update just now", false],
  [12 * minute, null, "last update 12 min ago", false],
  [2 * hour - 1, null, "last update 1 h ago", false],
  [2 * hour, null, "no update for 2 hours", true],
  [5 * hour, null, "no update for 5 hours", true],
  [day - 1, null, "no update for 23 hours", true],
  [day, null, "no update for 1 day", true],
  [2 * day, null, "no update for 2 days", true],
  [0, "Atlas", "no update yet, under 1 min with Atlas", false],
  [2 * hour - 1, "Atlas", "no update yet, 1 h with Atlas", false],
  [2 * hour, "Atlas", "no update for 2 hours", true],
  [5 * hour, "Atlas", "no update for 5 hours", true],
  [2 * day, "Atlas", "no update for 2 days", true],
])(
  "%i ms after the last write, or since %s got the started task, a row says %s",
  (age, holder, words, quiet) => {
    vi.useFakeTimers({ now: new Date("2026-12-26T10:00:00Z") });
    const at = new Date(Date.now() - age).toISOString();
    expect(lastUpdate(at, holder, true)).toBe(words);
    expect(isQuietUpdate(at, true)).toBe(quiet);
  },
);

test("a task that has not started has no stale update warning", () => {
  vi.useFakeTimers({ now: new Date("2026-12-26T10:00:00Z") });
  const at = new Date(Date.now() - 2 * day).toISOString();
  expect(lastUpdate(at, "Atlas", false)).toBe(
    "no update yet, 2 days with Atlas",
  );
  expect(lastUpdate(at, null, false)).toBe("last update 2 days ago");
  expect(isQuietUpdate(at, false)).toBe(false);
});

test("partitionAgentRows orders quiet 2h-7d longest silence first, then active newest first, and folds >7d", () => {
  const now = Date.parse("2026-12-26T10:00:00Z");
  const holder = "0195f3a4-0000-7000-8000-000000000001" as ActorId;
  const row = (id: string, type: StatusType, age: number, acted = true) => {
    const at = new Date(now - age).toISOString();
    return {
      task: {
        id: id as TaskId,
        holderId: holder,
        holderActedAt: acted ? at : null,
        holderSince: at,
      },
      status: { type },
    };
  };
  const { shown, dormant } = partitionAgentRows(
    [
      row("dormant-144d", "started", 144 * day),
      row("active-1h", "started", hour),
      row("quiet-2h", "started", 2 * hour),
      row("todo-10m", "unstarted", 10 * minute),
      row("quiet-7d", "started", 7 * day),
      row("dormant-8d", "started", 8 * day),
      row("quiet-5h", "started", 5 * hour, false),
      row("active-5m", "started", 5 * minute),
      row("backlog-20d", "backlog", 20 * day, false),
    ],
    now,
  );
  expect(shown.map(({ task }) => task.id)).toEqual([
    "quiet-7d",
    "quiet-5h",
    "quiet-2h",
    "active-5m",
    "active-1h",
    "todo-10m",
    "backlog-20d",
  ]);
  expect(dormant.map(({ task }) => task.id)).toEqual([
    "dormant-8d",
    "dormant-144d",
  ]);
});

test("a clock that is behind the server shows no negative time", () => {
  vi.useFakeTimers({ now: new Date("2026-12-26T10:00:00Z") });
  expect(millisecondsSince("2026-12-26T10:05:00.000Z")).toBe(0);
  expect(millisecondsSince("2026-12-26T09:00:00.000Z")).toBe(hour);
});

const change = (at: string, statusId?: string) =>
  ({
    kind: "change",
    change: {
      createdAt: at,
      changes: statusId ? { statusId: { from: null, to: statusId } } : {},
    },
  }) as unknown as TimelineItem;

test("the total of a status adds up every stay, also of a reopened task and of a status that is gone", () => {
  const timeline = [
    change("2026-12-01T00:00:00.000Z", "todo"),
    change("2026-12-02T00:00:00.000Z", "deleted"),
    change("2026-12-02T12:00:00.000Z"),
    { kind: "comment" } as TimelineItem,
    change("2026-12-04T00:00:00.000Z", "done"),
    change("2026-12-05T00:00:00.000Z", "todo"),
    change("2026-12-08T00:00:00.000Z", "done"),
  ];
  expect(statusTotals(timeline, (id) => id)).toEqual([
    { statusId: "todo", past: 4 * day, since: null },
    { statusId: "deleted", past: 2 * day, since: null },
    { statusId: "done", past: day, since: "2026-12-08T00:00:00.000Z" },
  ]);
  expect(statusTotals([], (id) => id)).toEqual([]);
});

test("stays in statuses of the same kind add up in one total, also when the task is there now, and unknown ones stay apart", () => {
  const timeline = [
    change("2026-12-01T00:00:00.000Z", "backlog-of-one-team"),
    change("2026-12-07T00:00:00.000Z", "todo"),
    change("2026-12-08T00:00:00.000Z", "backlog-of-another-team"),
  ];
  const known = new Map([
    ["backlog-of-one-team", "Backlog"],
    ["backlog-of-another-team", "Backlog"],
  ]);
  const totals = statusTotals(timeline, (id) => known.get(id) ?? id);
  expect(totals.map(({ past, since }) => ({ past, since }))).toEqual([
    { past: 6 * day, since: "2026-12-08T00:00:00.000Z" },
    { past: day, since: null },
  ]);
});
