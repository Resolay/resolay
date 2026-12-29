import { Handle, TimelineItem } from "@resolay/schema";
import { expect, test } from "vitest";
import {
  ACTIVITY_FOLD_LIMIT,
  ACTIVITY_HEAD_COUNT,
  ACTIVITY_TAIL_COUNT,
  rowsOf,
  sliceActivity,
} from "./timeline.ts";

const agent = "0190f6a0-0000-7000-8000-00000000000c";
const person = "0190f6a0-0000-7000-8000-00000000000a";
const taskId = "0190f6a0-0000-7000-8000-000000000801";
let next = 0;

function comment(
  type: "comment" | "agent_progress",
  body: string,
  answered?: TimelineItem | string,
) {
  next += 1;
  return TimelineItem.parse({
    kind: "comment",
    comment: {
      id: `0190f6a0-0000-7000-8000-${String(next).padStart(12, "0")}`,
      taskId,
      authorId: type === "agent_progress" ? agent : person,
      parentId:
        typeof answered === "object" && answered.kind === "comment"
          ? answered.comment.id
          : (answered ?? null),
      type,
      changeId: null,
      body,
      createdAt: "2026-12-06T10:00:00.000Z",
      editedAt: null,
      deletedAt: null,
    },
  });
}

const actors = [
  { kind: "human" as const, handle: Handle.parse("mira") },
  { kind: "agent" as const, handle: Handle.parse("juniper") },
];

const shape = (items: TimelineItem[]) =>
  rowsOf(items, actors).map((row) =>
    row.kind === "progress"
      ? row.comments.map((each) => each.body)
      : row.kind === "comment"
        ? row.comment.body
        : "change",
  );

test("a run of agent_progress comments becomes one row that keeps every comment, in order", () => {
  expect(
    shape([
      comment("comment", "Please start."),
      comment("agent_progress", "Reading the spec."),
      comment("agent_progress", "Writing tests."),
      comment("agent_progress", "Opened PR #7."),
      comment("comment", "Thanks."),
    ]),
  ).toEqual([
    "Please start.",
    ["Reading the spec.", "Writing tests.", "Opened PR #7."],
    "Thanks.",
  ]);
});

test("a comment between progress comments splits them into two rows, and a lone progress comment is a row of one", () => {
  expect(
    shape([
      comment("agent_progress", "One."),
      comment("comment", "Question?"),
      comment("agent_progress", "Two."),
    ]),
  ).toEqual([["One."], "Question?", ["Two."]]);
});

test("a progress update that mentions a person stands on its own, and one that mentions an agent does not", () => {
  expect(
    shape([
      comment("agent_progress", "One."),
      comment("agent_progress", "**@Mira**, euro or dollar?"),
      comment("agent_progress", "@juniper takes over."),
      comment("agent_progress", "Mail mira@example.test."),
    ]),
  ).toEqual([
    ["One."],
    "**@Mira**, euro or dollar?",
    ["@juniper takes over.", "Mail mira@example.test."],
  ]);
});

const threads = (items: TimelineItem[]) =>
  rowsOf(items, actors).map((row) =>
    row.kind === "comment"
      ? [row.comment.body, ...row.replies.map((each) => each.body)]
      : row.kind,
  );

test("replies stand under their first comment in time order, and a reply to a reply joins the same thread", () => {
  const first = comment("comment", "First.");
  const second = comment("comment", "Second.");
  const reply = comment("comment", "Reply.", first);
  const other = comment("comment", "Other thread.", second);
  const nested = comment("comment", "Reply to the reply.", reply);
  expect(threads([first, second, reply, other, nested])).toEqual([
    ["First.", "Reply.", "Reply to the reply."],
    ["Second.", "Other thread."],
  ]);
});

test("a reply never joins a run of progress updates, and an update that has one stands on its own with its replies", () => {
  const update = comment("agent_progress", "One.");
  const question = comment("comment", "Why?");
  expect(
    threads([
      question,
      update,
      comment("agent_progress", "Two."),
      comment("agent_progress", "Because.", question),
      comment("comment", "About one.", update),
      comment("agent_progress", "Three."),
      comment("agent_progress", "More on one.", update),
    ]),
  ).toEqual([
    ["Why?", "Because."],
    ["One.", "About one.", "More on one."],
    "progress",
  ]);
});

test("a reply whose first comment is not in the list starts a row of its own that takes its replies", () => {
  const missing = "0190f6a0-0000-7000-8000-00000000ffff";
  const reply = comment("comment", "Alone.", missing);
  expect(threads([reply, comment("comment", "Joined.", reply)])).toEqual([
    ["Alone.", "Joined."],
  ]);
});

function manyRows(count: number) {
  return rowsOf(
    Array.from({ length: count }, (_, i) =>
      comment("comment", `Entry ${i + 1}`),
    ),
    actors,
  );
}

test("sliceActivity leaves up to 40 entries unfolded and folds middle entries above 40", () => {
  const atLimit = manyRows(ACTIVITY_FOLD_LIMIT);
  expect(
    sliceActivity(atLimit, {
      expanded: false,
      targetCommentIds: [],
      drafts: {},
    }),
  ).toEqual({ folded: false, rows: atLimit });

  const over = manyRows(ACTIVITY_FOLD_LIMIT + 5);
  const sliced = sliceActivity(over, {
    expanded: false,
    targetCommentIds: [],
    drafts: {},
  });
  expect(sliced.folded).toBe(true);
  if (!sliced.folded) return;
  expect(sliced.head).toHaveLength(ACTIVITY_HEAD_COUNT);
  expect(sliced.tail).toHaveLength(ACTIVITY_TAIL_COUNT);
  expect(sliced.hidden).toHaveLength(
    over.length - ACTIVITY_HEAD_COUNT - ACTIVITY_TAIL_COUNT,
  );
  expect([...sliced.head, ...sliced.hidden, ...sliced.tail]).toEqual(over);
});

test("sliceActivity unfolds when a target comment or draft lives in the hidden range", () => {
  const items = Array.from({ length: 45 }, (_, i) =>
    comment("comment", `Entry ${i + 1}`),
  );
  const middle = items[10];
  if (middle?.kind !== "comment") throw new Error("expected comment");
  const reply = comment("comment", "Middle reply", middle);
  const rows = rowsOf([...items, reply], actors);
  const replyId = reply.kind === "comment" ? reply.comment.id : "";

  expect(
    sliceActivity(rows, {
      expanded: false,
      targetCommentIds: [replyId],
      drafts: {},
    }).folded,
  ).toBe(false);

  expect(
    sliceActivity(rows, {
      expanded: false,
      targetCommentIds: [],
      drafts: { [`${taskId}/${middle.comment.id}`]: "unsent reply" },
    }).folded,
  ).toBe(false);

  expect(
    sliceActivity(rows, {
      expanded: false,
      targetCommentIds: [],
      drafts: { [`${taskId}/${replyId}/edit`]: "unsent edit" },
    }).folded,
  ).toBe(false);

  expect(
    sliceActivity(rows, {
      expanded: false,
      targetCommentIds: [],
      drafts: { [taskId]: "new comment draft" },
    }).folded,
  ).toBe(true);
});
