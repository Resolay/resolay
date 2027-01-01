import { describe, expect, test, vi } from "vitest";
import { calendarDay, dueOf, shortDay } from "./due.ts";

describe("calendarDay", () => {
  const now = new Date("2026-12-31T20:00:00Z");

  const early = new Date("2027-01-01T03:00:00Z");

  test.each([
    [now, "UTC", "2026-12-31"],
    [now, "Asia/Tokyo", "2027-01-01"],
    [now, "Pacific/Honolulu", "2026-12-31"],
    [early, "America/New_York", "2026-12-31"],
    [early, "Asia/Kolkata", "2027-01-01"],
  ])("%o in %s is %s", (instant, zone, day) => {
    expect(calendarDay(instant, zone)).toBe(day);
  });

  test("follows a change of the local time zone", () => {
    const early = new Date("2027-01-01T02:00:00Z");
    try {
      vi.stubEnv("TZ", "UTC");
      expect(calendarDay(early)).toBe("2027-01-01");
      vi.stubEnv("TZ", "America/Los_Angeles");
      expect(calendarDay(early)).toBe("2026-12-31");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("dueOf", () => {
  test.each([
    ["2026-12-24", "2026-12-25", false, "overdue"],
    ["2026-12-25", "2026-12-25", false, "soon"],
    ["2026-12-26", "2026-12-25", false, "soon"],
    ["2027-01-01", "2026-12-25", false, "soon"],
    ["2027-01-02", "2026-12-25", false, "later"],
    ["2027-04-01", "2027-03-25", false, "soon"],
    ["2027-04-02", "2027-03-25", false, "later"],
    ["2026-12-01", "2026-12-25", true, "later"],
    ["2026-12-25", "2026-12-25", true, "later"],
    ["2027-06-01", "2026-12-25", true, "later"],
  ])(
    "a task due %s, seen on %s with finished %s, is %s",
    (dueOn, today, finished, due) => {
      expect(dueOf(dueOn, today, finished)).toBe(due);
    },
  );
});

describe("shortDay", () => {
  const inEnglish = (dueOn: string, today: string) =>
    shortDay(dueOn, today).replace(/\s/g, " ");

  test("leaves out the year of today and keeps any other", () => {
    expect(inEnglish("2026-12-31", "2026-12-25")).toBe("Dec 31");
    expect(inEnglish("2027-01-01", "2026-12-31")).toBe("Jan 1, 2027");
    expect(inEnglish("2025-12-31", "2026-01-01")).toBe("Dec 31, 2025");
  });
});
