import { ActorId, TaskReport } from "@resolay/schema";
import MarkdownIt from "markdown-it";
import { afterEach, expect, test, vi } from "vitest";
import { activitySearchOf } from "./activity.ts";
import { parseMarkdown } from "./markdown/format.ts";
import { groupReport, md, reportMarkdown, reportStart } from "./task-report.ts";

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
      expect(text).toContain("Open total 2 h 20 min");
      expect(text).not.toMatch(/Unknown| 0 min/);
      const html = new MarkdownIt({ linkify: true }).render(text);
      expect(html.match(/<a href=/g)).toHaveLength(keys.length);
      expect(html).toContain(
        "`[a link](https://example.test) # heading `` www.example.org &lt;https://example.test&gt;",
      );
      expect(html).not.toContain("<code>");
      if (keys.some((key) => key === "PRJ-5")) {
        expect(text).toContain(
          "Open total 2 h 20 min · With agents in period 50 min · Waited for a person in period 20 min",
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

test("total open age shows full multi-day duration distinctly from in-period times", () => {
  const stuck = TaskReport.parse({
    asOf: at,
    lastSeq: 10,
    pruned: false,
    quietOpen: 0,
    rows: [
      {
        ...one(1, "open"),
        openMs: 22 * 3_600_000,
        totalOpenMs: 20 * 86_400_000 + 5 * 3_600_000,
        agentMs: 4 * 3_600_000 + 10 * 60_000,
        waitMs: 42 * 60_000,
      },
      {
        ...one(2, "open"),
        openMs: 90 * 60_000,
        totalOpenMs: 86_400_000,
        agentMs: 0,
        waitMs: 0,
      },
    ],
  });
  const report = groupReport(stuck, {
    group: "task",
    period: "week",
    outcome: "open",
  });
  const items = report.groups[0]?.items ?? [];
  expect(items[0]?.times).toEqual([
    ["Open total 20 days 5 h", "Open total 20 days 5 h"],
    ["Agents in period 4 h 10 min", "With agents in period 4 h 10 min"],
    ["Waited in period 42 min", "Waited for a person in period 42 min"],
  ]);
  expect(items[1]?.times).toEqual([["Open total 1 day", "Open total 1 day"]]);
  const text = reportMarkdown(
    report,
    "Dec 21 to Dec 25, UTC",
    "https://work.example.test",
  );
  expect(text).toContain(
    "Open total 20 days 5 h · With agents in period 4 h 10 min · Waited for a person in period 42 min",
  );
  expect(text).toContain("Open total 1 day");
});

test("report ordering sorts by longest open or longest wait and matches copied Markdown", () => {
  const unsorted = TaskReport.parse({
    asOf: at,
    lastSeq: 10,
    pruned: false,
    quietOpen: 0,
    rows: [
      {
        ...one(1, "completed"),
        openMs: 60_000,
        totalOpenMs: 2 * 86_400_000,
        waitMs: 10 * 60_000,
      },
      {
        ...one(2, "completed"),
        openMs: 60_000,
        totalOpenMs: 20 * 86_400_000,
        waitMs: null,
      },
      {
        ...one(3, "completed"),
        openMs: 60_000,
        totalOpenMs: null,
        waitMs: 90 * 60_000,
      },
      {
        ...one(4, "completed"),
        openMs: 60_000,
        totalOpenMs: 2 * 86_400_000,
        waitMs: 0,
      },
    ],
  });
  const idsOf = (sort?: "open" | "wait") => {
    const search = activitySearchOf({ group: "task", period: "week", sort });
    const report = groupReport(unsorted, search);
    const pageIds = report.groups.flatMap((g) =>
      g.items.map((r) => r.task.identifier),
    );
    const markdown = reportMarkdown(
      report,
      "Dec 21 to Dec 25, UTC",
      "https://work.example.test",
    );
    const mdIds = [...markdown.matchAll(/^- \[(.*?)\]/gm)].map((m) => m[1]);
    expect(mdIds).toEqual(pageIds);
    return pageIds;
  };
  expect(idsOf(undefined)).toEqual(["PRJ-1", "PRJ-2", "PRJ-3", "PRJ-4"]);
  expect(idsOf("open")).toEqual(["PRJ-2", "PRJ-1", "PRJ-4", "PRJ-3"]);
  expect(idsOf("wait")).toEqual(["PRJ-3", "PRJ-1", "PRJ-4", "PRJ-2"]);
});

test("By actors include full completion counts across all rows in the report", () => {
  const second = { id: id(9), kind: "agent" as const, name: "Anvil" };
  const many = TaskReport.parse({
    asOf: at,
    lastSeq: 10,
    pruned: false,
    quietOpen: 0,
    rows: [
      ...Array.from({ length: 52 }, (_, i) => ({
        ...one(10 + i, "completed"),
        closer: i < 35 ? closer : second,
      })),
      one(99, "canceled"),
    ],
  });
  const completed = groupReport(
    many,
    { group: "task", period: "week", outcome: "completed" },
    "Birch",
  );
  expect(completed.actors).toEqual([
    ["Anvil", id(9), 17],
    ["Willow", id(1), 35],
  ]);
  const missing = groupReport(
    many,
    {
      group: "task",
      period: "week",
      outcome: "completed",
      by: ActorId.parse(id(2)),
    },
    "Birch",
  );
  expect(missing.actors).toEqual([
    ["Anvil", id(9), 17],
    ["Birch", id(2), 0],
    ["Willow", id(1), 35],
  ]);
});

test("copied Markdown leaves plain punctuation intact and keeps hard titles as plain text", () => {
  for (const plainText of [
    "Dec 28, 2026, 6:18 AM",
    "db-replica-2",
    "signing-key",
    "Offsite backup & NAS",
    "PR #422",
  ]) {
    expect(md(plainText)).toBe(plainText);
  }
  const hardTitles = [
    "- bullet item",
    "* star item",
    "+ plus item",
    "- [x] checked task",
    "- [ ] open task",
    "# heading title",
    "## subheading #",
    "1. numbered item",
    "2) second item",
    "| col1 | col2 |",
    "a | b",
    "[a link](https://example.test)",
    "![alt](https://example.test/pic.png)",
    "https://example.test/a_b?c=1&d=2",
    "www.example.org/docs",
    "<https://example.test>",
    "<b>bold</b> <script>alert(1)</script> &amp; &#60;",
    "alice@example.com",
    "<alice@example.com>",
    "mailto:alice@example.com",
    "@scribe please review @anvil_bot",
    "*em* _em_ **strong** ~~strike~~ `code` \\slash",
  ];
  for (const raw of hardTitles) {
    const standalone = parseMarkdown(md(raw));
    expect(standalone.childCount, raw).toBe(1);
    const paragraph = standalone.firstChild;
    expect(paragraph?.type.name, raw).toBe("paragraph");
    expect(paragraph?.textContent, raw).toBe(raw);
    paragraph?.descendants((node) => {
      expect(node.type.name, raw).toBe("text");
      expect(node.marks, raw).toEqual([]);
    });
  }
  const report = groupReport(
    TaskReport.parse({
      asOf: at,
      lastSeq: 10,
      pruned: false,
      quietOpen: 0,
      rows: hardTitles.map((hardTitle, i) => ({
        ...one(100 + i, "completed"),
        task: {
          id: id(100 + i),
          identifier: `PRJ-${100 + i}`,
          projectId: id(3),
          title: hardTitle,
        },
      })),
    }),
    { group: "task", period: "week", outcome: "completed" },
  );
  const text = reportMarkdown(
    report,
    "Dec 28, 2026, 6:18 AM to Dec 28, 2026, 7:18 AM · UTC",
    "https://work.example.test",
  );
  expect(text).toContain("Dec 28, 2026, 6:18 AM");
  const doc = parseMarkdown(text);
  const items: ReturnType<typeof parseMarkdown>[] = [];
  doc.descendants((node) => {
    expect(node.type.name).not.toBe("mention");
    expect(node.type.name).not.toBe("table");
    expect(node.type.name).not.toBe("image");
    expect(node.type.name).not.toBe("blockquote");
    expect(node.type.name).not.toBe("code_block");
    expect(node.type.name).not.toBe("ordered_list");
    if (node.type.name === "list_item") {
      expect(node.attrs.checked).toBeNull();
      items.push(node);
    }
  });
  expect(items).toHaveLength(hardTitles.length);
  for (const [i, item] of items.entries()) {
    const expectedId = `PRJ-${100 + i}`;
    const expectedTitle = hardTitles[i] ?? "";
    expect(item.childCount, expectedTitle).toBe(1);
    expect(item.firstChild?.type.name, expectedTitle).toBe("paragraph");
    expect(item.textContent, expectedTitle).toContain(
      `${expectedId} ${expectedTitle} · `,
    );
    const links: string[] = [];
    item.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type.name === "link") links.push(String(mark.attrs.href));
        else
          throw new Error(
            `Unexpected mark ${mark.type.name} in ${expectedTitle}`,
          );
      }
    });
    expect(links, expectedTitle).toEqual([
      `https://work.example.test/tasks/${expectedId}`,
    ]);
  }
});
