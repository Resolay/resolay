import { expect, test } from "vitest";
import toolList from "../tools.json" with { type: "json" };

const legacyArguments = {
  delete_comment: ["id"],
  get_notifications: ["cursor", "limit", "unreadOnly"],
  get_project: ["query"],
  get_task: ["id", "include"],
  get_task_status: ["project", "id", "name"],
  get_user: ["query"],
  get_workspace: [],
  list_comments: ["taskId", "limit", "cursor", "type"],
  list_projects: ["limit", "cursor"],
  list_task_labels: ["limit", "cursor", "project"],
  list_task_statuses: ["project"],
  list_tasks: [
    "limit",
    "cursor",
    "project",
    "status",
    "statusType",
    "open",
    "assignee",
    "delegate",
    "holder",
    "subscriber",
    "creator",
    "activity",
    "label",
    "parent",
    "ancestor",
    "blocks",
    "blockedBy",
    "blocked",
    "priority",
    "updatedAfter",
    "q",
    "archived",
    "sort",
  ],
  list_users: ["limit", "cursor"],
  mark_notification: ["id", "read", "snoozedUntilAt"],
  save_comment: ["id", "taskId", "body", "type", "parentId"],
  save_task: [
    "id",
    "projectId",
    "title",
    "description",
    "statusId",
    "priority",
    "assigneeId",
    "delegateId",
    "parentId",
    "labelIds",
    "dueOn",
    "handoffNote",
    "blocks",
    "blockedBy",
    "removeBlocks",
    "removeBlockedBy",
  ],
  save_task_label: ["id", "name", "color", "groupId", "projectId"],
  whoami: [],
};

const legacyRequiredArguments: Record<string, string[]> = {
  delete_comment: ["id"],
  get_project: ["query"],
  get_task: ["id"],
  get_task_status: ["project"],
  get_user: ["query"],
  list_comments: ["taskId"],
  list_task_statuses: ["project"],
  mark_notification: ["id"],
};

test("the published tool list retains every legacy name and argument", () => {
  const tools = new Map(toolList.tools.map((tool) => [tool.name, tool]));
  for (const [name, fields] of Object.entries(legacyArguments)) {
    const tool = tools.get(name);
    expect(tool, name).toBeDefined();
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(fields),
    );
    const required = tool?.inputSchema.required ?? [];
    expect(legacyRequiredArguments[name] ?? []).toEqual(
      expect.arrayContaining(required),
    );
  }
});
