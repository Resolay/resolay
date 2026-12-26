import type { Comment } from "@resolay/schema";
import { expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  commentOn,
  listTasks,
  newTask,
  patchTask,
  person,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function team() {
  const workspace = await setUpWorkspace();
  const { id: projectId } = await createProject(
    workspace,
    workspace.admin,
    "ENG",
  );
  const ada = await person(workspace, "ada");
  const agent = await addAgent(workspace, "coder");
  const coder = {
    id: agent.id,
    credentials: await agentToken(workspace, agent),
  };
  for (const { id } of [ada, coder]) await setMember(workspace, "ENG", id);
  const task = await newTask(workspace, workspace.admin, {
    projectId,
    title: "Write the guide",
    statusId: await statusIdOf(workspace, "ENG", "started"),
    assigneeId: coder.id,
  });
  const row = async () => {
    const { data } = await listTasks(
      workspace,
      ada.credentials,
      "holderActivity=true",
    );
    return data[0];
  };
  const write = async (as: Credentials, fields: Record<string, unknown>) =>
    written(await patchTask(workspace, as, task.id, fields)).change?.change
      .createdAt;
  const changeComment = async (
    method: "PATCH" | "DELETE",
    { id }: Comment,
    body?: { body: string },
  ) => {
    const sent = await send(workspace.app, method, `/api/v1/comments/${id}`, {
      as: coder.credentials,
      ...(body && { body }),
    });
    expect(sent.status, sent.text).toBeLessThan(300);
    return sent.body as Comment;
  };
  return { workspace, ada, coder, task, row, write, changeComment };
}

test("holderActedAt is the latest change, comment or edit by the agent that holds the task", async () => {
  const { workspace, ada, coder, task, row, write, changeComment } =
    await team();
  const acted = async () => (await row())?.holderActedAt;
  expect(await acted()).toBeNull();
  await write(ada.credentials, { title: "Write the new guide" });
  await commentOn(workspace, ada.credentials, task.id, "Any news?");
  expect(await acted()).toBeNull();

  const first = await commentOn(workspace, coder.credentials, task.id, "Soon");
  expect(await acted()).toBe(first.createdAt);
  const changed = await write(coder.credentials, { priority: 2 });
  expect(changed).toEqual(expect.any(String));
  expect(await acted()).toBe(changed);
  const edited = await changeComment("PATCH", first, { body: "Tomorrow" });
  expect(edited.editedAt).toEqual(expect.any(String));
  expect(await acted()).toBe(edited.editedAt);
  await changeComment("DELETE", first);
  await commentOn(workspace, ada.credentials, task.id, "Thanks");
  expect(await acted()).toBe(edited.editedAt);
});

test("holderActedAt starts again with each holder and reopening, and only open tasks of agents have it", async () => {
  const { workspace, ada, coder, task, row, write, changeComment } =
    await team();
  const old = await commentOn(workspace, coder.credentials, task.id, "Started");
  await write(workspace.admin, { assigneeId: ada.id });
  expect(await row()).not.toHaveProperty("holderActedAt");
  await write(workspace.admin, { delegateId: coder.id });
  expect(await row()).toHaveProperty("holderActedAt", null);
  const { editedAt } = await changeComment("PATCH", old, { body: "Again" });
  expect(await row()).toHaveProperty("holderActedAt", editedAt);

  const done = await statusIdOf(workspace, "ENG", "completed");
  await write(coder.credentials, { statusId: done });
  expect(await row()).not.toHaveProperty("holderActedAt");
  await write(ada.credentials, { statusId: task.statusId });
  expect(await row()).toHaveProperty("holderActedAt", null);
  const plain = await listTasks(workspace, ada.credentials);
  expect(plain.data[0]).not.toHaveProperty("holderActedAt");
});

test("holderActivity takes pages of up to 50 tasks, over MCP too", async () => {
  const { workspace, ada, coder, task } = await team();
  const list = (query: string) =>
    send(workspace.app, "GET", `/api/v1/tasks?${query}`, {
      as: ada.credentials,
    });
  const refused = await list("holderActivity=true&limit=51");
  expect(refused.status).toBe(400);
  expect(refused.body).toMatchObject({
    errors: [{ in: "query", pointer: "/limit" }],
  });
  for (const query of ["holderActivity=true&limit=50", "limit=51"])
    expect((await list(query)).status).toBe(200);

  const { createdAt } = await commentOn(
    workspace,
    coder.credentials,
    task.id,
    "Started",
  );
  for (const compact of [true, false]) {
    const response = await postMcp(
      workspace.app,
      "/mcp",
      coder.credentials,
      toolCall("list_tasks", { holderActivity: true, compact }),
    );
    expect(await response.json()).toMatchObject({
      result: { structuredContent: { data: [{ holderActedAt: createdAt }] } },
    });
  }
});
