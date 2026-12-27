import { ActorId, TaskReport } from "@resolay/schema";
import MarkdownIt from "markdown-it";
import { afterEach, expect, test, vi } from "vitest";
import { activitySearchOf } from "./activity.ts";
import { groupReport, reportMarkdown, reportStart } from "./task-report.ts";

const id = (n: number) =>
  `0190f6a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const at = "2026-12-25T17:00:00.000Z";
const closer = { id: id(1), kind: "agent", name: "Willow" };
const title =
  "`[a link](https://example.test)\n# heading `` www.example.org <https://example.test>";
const one = (n: number, outcome: "completed" | "canceled" | "open") => ({
  task: { id: id(n), identifier: `PRJ-${n}`, projectId: id(3), title },
  status: {
    id: id(4),
    name: outcome === "open" ? "In progress" : outcome,
    type: outcome === "open" ? "started" : outcome,
    color: "#123456",
  },
  updatedAt: at,
  finishedAt: outcome === "open" ? null : at,
  outcome,
  closer: outcome === "open" || n === 8 ? null : closer,
  isBlocked: outcome === "open",
  isWaiting: outcome === "open",
  holder: { id: id(2), kind: "human", name: "Person waiting" },
  holderSince: at,
  archivedAt: null,
  openMs: n === 8 ? null : 140 * 60_000,
  agentMs: n === 5 ? 50 * 60_000 : null,
  waitMs: n === 5 ? 20 * 60_000 : 0,
});
const data = TaskReport.parse({
  asOf: at,
  lastSeq: 10,
  pruned: false,
  quietOpen: 7,
  rows: [
    one(5, "open"),
    one(6, "completed"),
    one(7, "canceled"),
    one(8, "completed"),
  ],
});

test("the written and listed tasks agree for each outcome and closer", () => {
  for (const [outcome, by, headings, keys] of [
    [
      undefined,
      undefined,
      ["Completed 2", "Canceled 1", "Still open 8"],
      ["PRJ-6", "PRJ-8", "PRJ-7", "PRJ-5"],
    ],
    [
      "closed",
      undefined,
      ["Completed 2", "Canceled 1"],
      ["PRJ-6", "PRJ-8", "PRJ-7"],
    ],
    ["completed", closer.id, ["Completed 1"], ["PRJ-6"]],
    ["canceled", closer.id, ["Canceled 1"], ["PRJ-7"]],
    ["completed", id(2), ["Completed 0"], []],
    ["open", closer.id, ["Still open 8"], ["PRJ-5"]],
  ] as const) {
    const search = activitySearchOf({
      group: "task",
      outcome,
      by,
      period: "week",
    });
    const report = groupReport(data, search, "Birch");
    expect(report.groups.map((g) => g.heading)).toEqual(headings);
    expect(
      report.groups.flatMap((g) => g.items.map((r) => r.task.identifier)),
    ).toEqual(keys);
    const text = reportMarkdown(
      report,
      "Dec 21 to Dec 25, UTC",
      "https://work.example.test",
    );
    expect([...text.matchAll(/^- \[(.*?)\]/gm)].map((r) => r[1])).toEqual(keys);
    expect([...text.matchAll(/^### (.*)$/gm)].map((r) => r[1])).toEqual(
      headings,
    );
    expect(text.includes("7 quiet open tasks are not listed.")).toBe(
      keys.some((key) => key === "PRJ-5"),
    );
    expect(text).not.toContain("Person waiting");
    if (keys.length) {
      expect(text).toContain("Open 2 h 20 min");
      expect(text).not.toMatch(/Unknown| 0 min/);
      const html = new MarkdownIt({ linkify: true }).render(text);
      expect(html.match(/<a href=/g)).toHaveLength(keys.length);
      expect(html).toContain(
        "`[a link](https://example.test) # heading `` www.example.org &lt;https://example.test&gt;",
      );
      expect(html).not.toContain("<code>");
      if (keys.some((key) => key === "PRJ-5")) {
        expect(text).toContain(
          "Open 2 h 20 min · With agents 50 min · Waited for a person 20 min",
        );
      }
      if (keys.some((key) => key === "PRJ-8")) {
        const unknown = text
          .split("\n")
          .find((line) => line.startsWith("- [PRJ-8]"));
        expect(unknown).toContain("By unknown");
        expect(unknown).not.toContain(" · Open");
        expect(
          report.groups
            .flatMap((g) => g.items)
            .find((r) => r.task.identifier === "PRJ-8")?.person,
        ).toBe("");
      }
    }
  }
  expect(
    groupReport(
      data,
      { outcome: "completed", by: ActorId.parse(id(2)) },
      "Birch",
    ).filter,
  ).toBe("Completed · By Birch");
});

afterEach(() => vi.unstubAllEnvs());

test("week presets use Monday local midnight on both sides of clock changes", () => {
  vi.stubEnv("TZ", "Europe/Berlin");
  for (const [day, monday] of [
    ["2026-03-29T20:00:00Z", "2026-03-22T23:00:00.000Z"],
    ["2026-03-30T07:00:00Z", "2026-03-29T22:00:00.000Z"],
    ["2026-10-25T20:00:00Z", "2026-10-18T22:00:00.000Z"],
    ["2026-10-26T07:00:00Z", "2026-10-25T23:00:00.000Z"],
  ] as const) {
    expect(reportStart("week", new Date(day))).toBe(monday);
  }
  expect(reportStart("day", new Date("2026-03-29T20:00:00Z"))).toBe(
    "2026-03-28T20:00:00.000Z",
  );
});

test("a skipped Monday midnight starts the week at the first valid instant", () => {
  vi.stubEnv("TZ", "Asia/Tehran");
  expect(reportStart("week", new Date("2021-03-26T09:00:00Z"))).toBe(
    "2021-03-21T20:30:00.000Z",
  );
});
