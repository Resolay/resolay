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

test("a workspace label name collision uses plain wording instead of the API field name", () => {
  const message = problemMessage(
    new ProblemError({
      type: problemType("name-taken"),
      ...problemCatalog["name-taken"],
      detail:
        "Project labels use this name. Sending `replaceProjectLabels: true` converts them into this workspace-wide label.",
    }),
  );
  expect(message).toBe("A team already uses this label name.");
  expect(message).not.toContain("replaceProjectLabels");
  expect(
    problemMessage(
      new ProblemError({
        type: problemType("name-taken"),
        ...problemCatalog["name-taken"],
      }),
    ),
  ).toBe("Name already in use here");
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
