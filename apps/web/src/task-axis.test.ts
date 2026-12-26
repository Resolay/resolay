import type { TaskSpan } from "@resolay/schema";
import { expect, test } from "vitest";
import { contrast, themes } from "./color-contrast.ts";
import styles from "./styles.css?raw";
import {
  daysOnAxis,
  type Held,
  startOfAxis,
  stayInWords,
  staysInWords,
  staysOf,
} from "./task-axis.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const now = Date.parse("2026-12-26T10:00:00Z");
const start = startOfAxis(7, now);
const at = (ago: number) => new Date(now - ago).toISOString();

const heldIn = ({ holderId, waiting }: TaskSpan): Held => ({
  holderId,
  kind: holderId ? (waiting ? "waits" : "person") : "nobody",
  who: holderId ? (waiting ? "Waits for Ada" : "With Ada") : "With nobody",
});

const spansOf = (...spans: [ago: number, holderId?: string, waits?: true][]) =>
  spans.map(([ago, holderId = null, waiting = false], index) => {
    const next = spans[index + 1];
    const to = next ? at(next[0]) : null;
    return { from: at(ago), to, statusId: "s", holderId, waiting };
  }) as TaskSpan[];

test("the words name the spans in order, and only the start of the row is a capital", () => {
  const spans = spansOf(
    [3 * day],
    [2 * day, "ada", true],
    [38 * minute, "ada"],
  );
  expect(staysInWords(staysOf(spans, start, now, heldIn))).toBe(
    "With nobody 1 day, then waits for Ada 1 day, then with Ada 38 min",
  );
});

test("spans that follow each other with the same holder and words are one, and two people of one name stay two", () => {
  const spans = spansOf([3 * day, "ada"], [2 * day, "ada"], [day, "eve"]);
  const stays = staysOf(spans, start, now, heldIn);
  expect(stays.map(stayInWords)).toEqual(["With Ada 2 days", "With Ada 1 day"]);
});

test("a span that began before the axis is cut there and says for more than, and one that ended before it is left out", () => {
  const spans = spansOf([20 * day], [7 * day, "ada"], [7 * day - minute / 2]);
  const stays = staysOf(spans, start, now, heldIn);
  expect(stays.map(stayInWords)).toEqual(["With nobody 6 days"]);
  const [held] = staysOf(spansOf([20 * day, "ada"]), start, now, heldIn);
  expect(held).toMatchObject({ from: start, to: now, isCut: true });
  expect(held && stayInWords(held)).toBe("With Ada for more than 7 days");
});

test("the last span ends now, also with a clock that is behind the server", () => {
  const [stay] = staysOf(spansOf([-hour, "ada"]), start, now, heldIn);
  expect(stay?.to).toBe(stay?.from);
  expect(stay && stayInWords(stay)).toBe("With Ada under 1 min");
});

test.each([
  [7, 1],
  [30, 5],
] as const)(
  "%i days have a mark every %i days at midnight, none before the start and none under Now",
  (days, step) => {
    const marks = daysOnAxis(days, now);
    expect(marks.length).toBeGreaterThan(3);
    expect(marks.filter(({ isMajor }) => isMajor)).toHaveLength(2);
    for (const { at, left } of marks) {
      expect([at.getHours(), at.getMinutes()]).toEqual([0, 0]);
      expect(left).toBeGreaterThan(0.1);
      expect(left).toBeLessThan(0.9);
      const ago = Math.round((now - at.getTime()) / day - 0.5);
      expect(ago % step).toBe(0);
    }
  },
);

test("the colors of the spans reach 3:1 on a row, also pointed at or selected, in both appearances", () => {
  for (const tokens of Object.values(themes(styles)))
    for (const mark of ["accent-text", "ink-muted", "ink"])
      for (const row of ["surface", "hover", "tint"])
        expect
          .soft(contrast(tokens, `--${mark}`, `--${row}`), `${mark} on ${row}`)
          .toBeGreaterThanOrEqual(3);
});
