import type { ProblemSlug } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";

const teamMessages: Partial<Record<ProblemSlug, string>> = {
  "project-key-taken": "Team key already in use",
  "last-status-of-type":
    "A team keeps at least one status of each type but triage",
  "invalid-move-target":
    "Tasks can only move to another status of the same team",
  "label-scope-mismatch": "A label belongs to the same team as its group",
  "actor-not-member":
    "An assignee, delegate, or subscriber must be an active member of the team",
  "status-not-in-project": "A task's status belongs to the task's team",
  "label-not-in-project":
    "A task's labels are workspace-wide or of the task's team",
  "task-tree-cycle": "These tasks would contain each other.",
  "dependency-cycle": "These tasks would wait for each other.",
};

export function problemMessage(error: Error): string {
  if (!isProblem(error) || error.slug === null) return error.message;
  if (
    error.slug === "name-taken" &&
    error.message.includes("replaceProjectLabels")
  ) {
    return "A team already uses this label name.";
  }
  return teamMessages[error.slug] ?? error.message;
}
