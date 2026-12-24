import { problemCatalog, problemType } from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { expect, test } from "vitest";
import { problemMessage } from "./problem-message.ts";

test("team problem codes use team wording even when a detail is present", () => {
  for (const [slug, message] of [
    ["project-key-taken", "Team key already in use"],
    [
      "last-status-of-type",
      "A team keeps at least one status of each type but triage",
    ],
    [
      "invalid-move-target",
      "Tasks can only move to another status of the same team",
    ],
    ["label-scope-mismatch", "A label belongs to the same team as its group"],
    [
      "actor-not-member",
      "An assignee, delegate, or subscriber must be an active member of the team",
    ],
    ["status-not-in-project", "A task's status belongs to the task's team"],
    [
      "label-not-in-project",
      "A task's labels are workspace-wide or of the task's team",
    ],
  ] as const) {
    expect(
      problemMessage(
        new ProblemError({
          type: problemType(slug),
          ...problemCatalog[slug],
          detail: "server detail",
        }),
      ),
    ).toBe(message);
  }
});

test("a refused chat test message says that there were too many requests", () => {
  expect(
    problemMessage(
      new ProblemError({
        type: problemType("rate-limited"),
        ...problemCatalog["rate-limited"],
      }),
    ),
  ).toBe("Too many requests");
});

test("other errors keep their original message", () => {
  expect(problemMessage(new Error("Offline"))).toBe("Offline");
  expect(
    problemMessage(
      new ProblemError({
        type: problemType("not-found"),
        ...problemCatalog["not-found"],
        detail: "Missing",
      }),
    ),
  ).toBe("Missing");
});
