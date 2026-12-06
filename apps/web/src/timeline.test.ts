import { TimelineItem } from "@resolay/schema";
import { expect, test } from "vitest";
import { rowsOf } from "./timeline.ts";

const agent = "0190f6a0-0000-7000-8000-00000000000c";
const person = "0190f6a0-0000-7000-8000-00000000000a";
const taskId = "0190f6a0-0000-7000-8000-000000000801";
let next = 0;

function comment(type: "comment" | "agent_progress", body: string) {
  next += 1;
  return TimelineItem.parse({
    kind: "comment",
    comment: {
      id: `0190f6a0-0000-7000-8000-${String(next).padStart(12, "0")}`,
      taskId,
      authorId: type === "agent_progress" ? agent : person,
      parentId: null,
      type,
      changeId: null,
      body,
      createdAt: "2026-12-06T10:00:00.000Z",
      editedAt: null,
      deletedAt: null,
    },
  });
}

const shape = (items: TimelineItem[]) =>
  rowsOf(items).map((row) =>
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
