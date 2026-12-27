import { describe, expect, test, vi } from "vitest";
import { calendarDay, dueOf, shortDay } from "./due.ts";

describe("calendarDay", () => {
  const now = new Date("2026-12-31T20:00:00Z");

  test.each([
    ["UTC", "2026-12-31"],
    ["Asia/Tokyo", "2027-01-01"],
    ["Pacific/Honolulu", "2026-12-31"],
  ])("is the day in %s", (zone, day) => {
    expect(calendarDay(now, zone)).toBe(day);
  });

  test("is the previous day west of UTC just after midnight UTC", () => {
    const early = new Date("2027-01-01T03:00:00Z");
    expect(calendarDay(early, "America/New_York")).toBe("2026-12-31");
    expect(calendarDay(early, "Asia/Kolkata")).toBe("2027-01-01");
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
    ["2026-12-24", "overdue"],
    ["2026-12-25", "soon"],
    ["2026-12-26", "soon"],
    ["2027-01-01", "soon"],
    ["2027-01-02", "later"],
  ])("a task due %s is %s", (dueOn, due) => {
    expect(dueOf(dueOn, "2026-12-25", false)).toBe(due);
  });

  test("counts whole days across a change of clocks", () => {
    expect(dueOf("2027-04-01", "2027-03-25", false)).toBe("soon");
    expect(dueOf("2027-04-02", "2027-03-25", false)).toBe("later");
  });

  test.each(["2026-12-01", "2026-12-25", "2027-06-01"])(
    "a finished task due %s is never overdue or soon",
    (dueOn) => {
      expect(dueOf(dueOn, "2026-12-25", true)).toBe("later");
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
