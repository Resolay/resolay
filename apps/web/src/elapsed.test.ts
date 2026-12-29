import type { TimelineItem } from "@resolay/schema";
import { afterEach, expect, test, vi } from "vitest";
import {
  elapsed,
  lastUpdate,
  millisecondsSince,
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
  [0, null, "last update just now"],
  [12 * minute, null, "last update 12 min ago"],
  [day - 1, null, "last update 23 h ago"],
  [day, null, "no update in 24 h, last 1 day ago"],
  [0, "Atlas", "no update yet, under 1 min with Atlas"],
  [5 * hour, "Atlas", "no update yet, 5 h with Atlas"],
  [2 * day, "Atlas", "no update in 24 h, 2 days with Atlas"],
])(
  "%i ms after the last write, or since %s got the started task, a row says %s",
  (age, holder, words) => {
    vi.useFakeTimers({ now: new Date("2026-12-26T10:00:00Z") });
    const at = new Date(Date.now() - age).toISOString();
    expect(lastUpdate(at, holder, true)).toBe(words);
  },
);

test("a task that has not started has no stale update warning", () => {
  vi.useFakeTimers({ now: new Date("2026-12-26T10:00:00Z") });
  const at = new Date(Date.now() - 2 * day).toISOString();
  expect(lastUpdate(at, "Atlas", false)).toBe(
    "no update yet, 2 days with Atlas",
  );
  expect(lastUpdate(at, null, false)).toBe("last update 2 days ago");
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
