import {
  ActorId,
  CommentId,
  OutcomeId,
  ProjectId,
  StatusId,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  activitySearchOf,
  activitySentence,
  groupByDay,
  shortTime,
} from "./activity.ts";
import { shortDay } from "./due.ts";

const id = "018f0000-0000-7000-8000-000000000001";
const base = {
  id,
  at: "2026-12-21T12:00:00.000Z",
  actor: { id: ActorId.parse(id), kind: "human" as const, name: "Ada" },
  task: {
    id: TaskId.parse(id),
    title: "Review the release",
    identifier: TaskIdentifier.parse("APP-1"),
    projectId: ProjectId.parse(id),
  },
};
const todo = {
  id: StatusId.parse(id),
  name: "Todo",
  color: "#aabbcc",
  type: "unstarted" as const,
};
const progress = { ...todo, name: "In Progress", type: "started" as const };

test("invalid activity search fields overwrite the original router search with undefined", () => {
  const search = { actor: "bad", kind: "nope" };
  expect({ ...search, ...activitySearchOf(search) }).toEqual({
    actor: undefined,
    kind: undefined,
  });
  expect(activitySearchOf({ kind: "nope,status" }).kind).toBe("status");
  expect(activitySearchOf({ teams: "all" }).teams).toBe("all");
  expect(activitySearchOf({ teams: "joined" }).teams).toBeUndefined();
});

test("Since last review drops report-only search params and keeps sort only in reports", () => {
  const review = activitySearchOf({
    group: "task",
    report: true,
    outcome: "completed",
    by: id,
    sort: "open",
  });
  expect(review).toMatchObject({
    group: "task",
    period: undefined,
    report: undefined,
    outcome: undefined,
    by: undefined,
    sort: undefined,
  });
  expect(
    activitySearchOf({ group: "task", period: "week", sort: "open" }).sort,
  ).toBe("open");
  expect(
    activitySearchOf({ group: "task", period: "day", sort: "wait" }).sort,
  ).toBeUndefined();
  expect(
    activitySearchOf({
      group: "task",
      period: "day",
      report: true,
      sort: "wait",
    }).sort,
  ).toBe("wait");
});

describe("activity sentences", () => {
  test("creation, discussion and agent progress use distinct verbs", () => {
    expect(
      activitySentence({ ...base, kind: "created", handoff: null }),
    ).toEqual(["created"]);
    const comment = {
      ...base,
      kind: "comment" as const,
      commentId: CommentId.parse(id),
      excerpt: "Checked",
      parentId: null,
    };
    expect(activitySentence({ ...comment, commentType: "comment" })).toEqual([
      "commented on",
    ]);
    expect(
      activitySentence({ ...comment, commentType: "agent_progress" }),
    ).toEqual(["posted progress on"]);
  });

  test("status changes keep both status icons and use a placeholder for an unreadable side", () => {
    const status = {
      ...base,
      kind: "change" as const,
      handoff: null,
      changes: { statusId: { from: todo.id, to: progress.id } },
    };
    expect(
      activitySentence({ ...status, status: { from: todo, to: progress } }),
    ).toEqual([
      "changed status from ",
      { side: "from", status: todo },
      " to ",
      { side: "to", status: progress },
      " on",
    ]);
    expect(
      activitySentence({ ...status, status: { from: null, to: progress } }),
    ).toEqual([
      "changed status from ",
      { side: "from", status: null },
      " to ",
      { side: "to", status: progress },
      " on",
    ]);
  });

  test("a linked or unlinked pull request is named by its repository and number", () => {
    const change = { ...base, kind: "change" as const, handoff: null };
    const url = "https://github.com/acme/web/pull/128";
    expect(
      activitySentence({
        ...change,
        changes: { pullRequest: { from: null, to: url } },
      }),
    ).toEqual(["linked acme/web#128", " on"]);
    expect(
      activitySentence({
        ...change,
        changes: { pullRequest: { from: url, to: null } },
      }),
    ).toEqual(["unlinked acme/web#128", " on"]);
  });

  test("an assignee and a delegate keep the name of the feed, and get the name of the actor list or stay former members when the feed leaves them unnamed", () => {
    const gone = ActorId.parse("018f0000-0000-7000-8000-000000000002");
    const entry = {
      ...base,
      kind: "change" as const,
      handoff: null,
      changes: {
        assigneeId: { from: null, to: gone },
        delegateId: { from: null, to: gone },
      },
      assignee: { from: null, to: null },
      delegate: { from: null, to: null },
    };
    expect(
      activitySentence(entry, (id, name) =>
        id === gone ? "Tom (suspended)" : name,
      ),
    ).toEqual([
      "assigned Tom (suspended)",
      ", ",
      "delegated to Tom (suspended)",
      " on",
    ]);
    const named = { id: gone, kind: "human" as const, name: "Tom" };
    expect(
      activitySentence(
        {
          ...entry,
          assignee: { from: null, to: named },
          delegate: { from: null, to: named },
        },
        () => "Tom (suspended)",
      ),
    ).toEqual(["assigned Tom", ", ", "delegated to Tom", " on"]);
    expect(activitySentence(entry)).toEqual([
      "assigned a former member",
      ", ",
      "delegated to a former member",
      " on",
    ]);
  });

  test("assignment, delegation, title and priority each contribute once to a multi-field change", () => {
    expect(
      activitySentence({
        ...base,
        kind: "change",
        handoff: null,
        changes: {
          assigneeId: { from: null, to: base.actor.id },
          delegateId: { from: null, to: base.actor.id },
          title: { from: "Draft", to: "Ready" },
          priority: { from: 0, to: 1 },
        },
        assignee: { from: null, to: { ...base.actor, name: "Bea" } },
        delegate: { from: null, to: { ...base.actor, name: "Coder" } },
      }),
    ).toEqual([
      "assigned Bea",
      ", ",
      "delegated to Coder",
      ", ",
      "changed title",
      ", ",
      "changed priority",
      " on",
    ]);
  });

  test("shared project links and unlinks use feed names for visible sides and describe hidden sides", () => {
    const project = OutcomeId.parse(id);
    const delivery = { id: project, name: "Delivery" };
    const change = { ...base, kind: "change" as const, handoff: null };
    for (const [outcomeId, outcome, expected] of [
      [
        { from: null, to: project },
        { from: null, to: delivery },
        ["added the task to project Delivery"],
      ],
      [
        { from: project, to: null },
        { from: delivery, to: null },
        ["removed the task from project Delivery"],
      ],
      [
        { from: null, to: null, toHidden: { hidden: true } },
        { from: null, to: null },
        ["added the task to a project"],
      ],
      [
        { from: null, to: null, fromHidden: { hidden: true } },
        { from: null, to: null },
        ["removed the task from a project"],
      ],
      [
        { from: null, to: project, fromHidden: { hidden: true } },
        { from: null, to: delivery },
        [
          "removed the task from a project",
          ", ",
          "added the task to project Delivery",
        ],
      ],
    ] as const) {
      const entry = { ...change, changes: { outcomeId }, outcome };
      expect(activitySentence(entry)).toEqual(expected);
    }
  });

  test("clearing the assignee or delegate and other editable fields use specific descriptions", () => {
    expect(
      activitySentence({
        ...base,
        kind: "change",
        handoff: null,
        changes: {
          assigneeId: { from: base.actor.id, to: null },
          delegateId: { from: base.actor.id, to: null },
          description: { from: "Before", to: "After" },
          dueOn: { from: "2026-12-21", to: null },
          archivedAt: { from: base.at, to: null },
        },
      }),
    ).toEqual([
      "removed the assignee",
      ", ",
      "handed the task back to the assignee",
      ", ",
      "changed description",
      ", ",
      "changed due date",
      ", ",
      "restored the task",
      " on",
    ]);
  });
});

test("day grouping uses local midnight, keeps the feed order, and labels today, yesterday and older dates", () => {
  const local = (day: number, hour: number, minute = 0) =>
    new Date(2026, 11, day, hour, minute).toISOString();
  const rows = [
    { at: local(21, 12), id: "a" },
    { at: local(21, 0), id: "b" },
    { at: local(20, 23, 59), id: "c" },
    { at: local(19, 9), id: "d" },
  ];
  expect(
    groupByDay(rows, new Date(local(21, 15))).map(({ label, entries }) => [
      label,
      entries.map(({ id }) => id),
    ]),
  ).toEqual([
    ["Today", ["a", "b"]],
    ["Yesterday", ["c"]],
    [
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
        new Date(local(19, 9)),
      ),
      ["d"],
    ],
  ]);
});

test.each([
  [new Date(2026, 11, 26, 11, 59, 1), "now", "this minute"],
  [new Date(2026, 11, 26, 12, 0, 30), "now", "this minute"],
  [new Date(2026, 11, 26, 11, 55), "5 min", "5 minutes ago"],
  [new Date(2026, 11, 26, 11, 0, 1), "59 min", "59 minutes ago"],
  [new Date(2026, 11, 26, 9, 0), "3 h", "3 hours ago"],
  [new Date(2026, 11, 25, 12, 0, 1), "23 h", "23 hours ago"],
])(
  "%s is short on the screen and in words for a screen reader",
  (at, shown, spoken) => {
    const now = new Date(2026, 11, 26, 12);
    expect(shortTime(at.toISOString(), now)).toEqual({ shown, spoken });
  },
);

test("a day or more ago is a date, which names the year when it is another one", () => {
  const now = new Date(2026, 11, 26, 12);
  const shown = (...day: [number, number, number, number]) =>
    shortTime(new Date(...day).toISOString(), now).shown;
  expect(shown(2026, 11, 25, 12)).toBe(shortDay("2026-12-25", "2026-12-26"));
  expect(shown(2025, 11, 24, 9)).toBe(shortDay("2025-12-24", "2026-12-26"));
  expect(shown(2025, 11, 24, 9)).toContain("2025");
});
