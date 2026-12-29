import { SavedView } from "@resolay/schema";
import { expect, test } from "vitest";
import { send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  listTasks,
  newTask,
  patchTask,
  person,
  refused,
  taskAction,
  written,
} from "./task-fixtures.ts";

test("edits and restore preserve positions and a team transfer resets the whole task tree", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const eng = await createProject(workspace, admin, "ENG");
  const ops = await createProject(workspace, admin, "OPS");
  const parent = await newTask(workspace, admin, {
    projectId: eng.id,
    title: "Parent",
  });
  const child = await newTask(workspace, admin, {
    projectId: eng.id,
    title: "Child",
    parentId: parent.id,
  });
  await newTask(workspace, admin, { projectId: ops.id, title: "Existing" });
  await pool.query("UPDATE task SET manual_key = number + 100");
  const positions = async () =>
    (
      await pool.query(
        "SELECT project_id, manual_key FROM task WHERE id IN ($1, $2) ORDER BY number",
        [parent.id, child.id],
      )
    ).rows;
  written(await patchTask(workspace, admin, parent.id, { title: "Edited" }));
  for (const action of ["archive", "restore"] as const)
    expect((await taskAction(workspace, admin, child.id, action)).status).toBe(
      200,
    );
  expect(await positions()).toEqual([
    { project_id: eng.id, manual_key: "101" },
    { project_id: eng.id, manual_key: "102" },
  ]);
  written(await patchTask(workspace, admin, parent.id, { projectId: ops.id }));
  expect(await positions()).toEqual([
    { project_id: ops.id, manual_key: null },
    { project_id: ops.id, manual_key: null },
  ]);
});

test("manual pages keep adjacent decimal keys exact across filters and changes", async () => {
  const workspace = await setUpWorkspace();
  const { id: projectId } = await createProject(
    workspace,
    workspace.admin,
    "ENG",
  );
  const create = (title: string, priority = 1) =>
    newTask(workspace, workspace.admin, { projectId, title, priority });
  const first = await create("First");
  await create("Hidden", 2);
  const last = await create("Last");
  const middle = await create("Middle");
  const setKey = (id: string, value: string) =>
    workspace.pool.query("UPDATE task SET manual_key = $2 WHERE id = $1", [
      id,
      value,
    ]);
  await expect(setKey(last.id, "1000000000000000000")).rejects.toMatchObject({
    code: "23505",
  });
  await setKey(last.id, "1000000000000000002");
  await setKey(middle.id, "1000000000000000001");
  const query = "project=ENG&sort=manual&priority=1&limit=2";
  const page = (cursor = "") =>
    listTasks(workspace, workspace.admin, query + cursor);
  const start = await page();
  expect(start.data.map((t) => t.id)).toEqual([first.id, middle.id]);
  const cursor = start.nextCursor ?? "";
  expect(JSON.parse(Buffer.from(cursor, "base64url").toString())).toMatchObject(
    { key: "1000000000000000001" },
  );
  const next = () => page(`&cursor=${cursor}`);
  expect((await next()).data.map((t) => t.id)).toEqual([last.id]);
  await setKey(first.id, "3000000000000000000");
  await setKey(last.id, "999999999999999999");
  expect((await next()).data.map((t) => t.id)).toEqual([first.id]);
  expect((await page()).data.map((t) => t.id)).toEqual([last.id, middle.id]);
});

test("manual order requires one readable team from a key or saved view", async () => {
  const workspace = await setUpWorkspace();
  const team = await createProject(workspace, workspace.admin, "ENG");
  await createProject(workspace, workspace.admin, "OPS");
  const task = await newTask(workspace, workspace.admin, {
    projectId: team.id,
    title: "Work",
  });
  const second = await newTask(workspace, workspace.admin, {
    projectId: team.id,
    title: "More",
  });
  const view = await send(workspace.app, "POST", "/api/v1/views", {
    as: workspace.admin,
    body: { teamId: team.id, name: "Work" },
  });
  expect(view.status, view.text).toBe(201);
  const { id } = SavedView.parse(view.body);
  const read = (query: string, as = workspace.admin) =>
    send(workspace.app, "GET", `/api/v1/tasks?${query}`, { as });
  for (const query of [
    "sort=manual",
    "sort=manual&outcome=none",
    `sort=manual&team=OPS&view=${id}`,
    "sort=manual&team=ENG&project=OPS",
    "sort=-manual&team=ENG",
  ]) {
    const answer = await read(query);
    refused(answer, "validation");
    expect(answer.body).toMatchObject({
      errors: [{ detail: expect.stringMatching(/team|manual/i) }],
    });
  }
  for (const key of ["team", "project"])
    refused(await read(`sort=manual&${key}=ENG&${key}=OPS`), "validation");
  const since = encodeURIComponent(new Date().toISOString());
  const spans = await send(
    workspace.app,
    "GET",
    `/api/v1/task-spans?since=${since}&sort=manual`,
    { as: workspace.admin },
  );
  expect(refused(spans, "validation")).toMatchObject({
    errors: [{ pointer: "/sort" }],
  });
  for (const query of [`view=${id}`, `team=ENG&view=${id}`]) {
    const filter = `sort=manual&limit=1&${query}`;
    const page = await listTasks(workspace, workspace.admin, filter);
    expect(page.data.map((t) => t.id)).toEqual([task.id]);
    const next = await listTasks(
      workspace,
      workspace.admin,
      `${filter}&cursor=${page.nextCursor}`,
    );
    expect(next.data.map((t) => t.id)).toEqual([second.id]);
    refused(
      await read(`sort=manual&team=ENG&cursor=${page.nextCursor}`),
      "validation",
    );
  }
  const other = await person(workspace, "other");
  for (const query of [`view=${id}`, "team=ENG"])
    refused(await read(`sort=manual&${query}`, other.credentials), "not-found");
});

test("a manual cursor follows the team across key changes and rejects another team", async () => {
  const workspace = await setUpWorkspace();
  const { admin, app } = workspace;
  const team = await createProject(workspace, admin, "ENG");
  await createProject(workspace, admin, "OPS");
  for (const title of ["First", "Second"])
    await newTask(workspace, admin, { projectId: team.id, title });
  const { nextCursor } = await listTasks(
    workspace,
    admin,
    "team=ENG&sort=manual&limit=1",
  );
  const query = `sort=manual&cursor=${nextCursor}`;
  const other = await send(app, "GET", `/api/v1/tasks?team=OPS&${query}`, {
    as: admin,
  });
  expect(refused(other, "validation")).toMatchObject({
    errors: [{ pointer: "/cursor" }],
  });
  const renamed = await send(app, "PATCH", "/api/v1/teams/ENG", {
    as: admin,
    body: { key: "NEW" },
  });
  expect(renamed.status, renamed.text).toBe(200);
  const page = await listTasks(workspace, admin, `team=NEW&${query}`);
  expect(page.data.map((t) => t.identifier)).toEqual(["NEW-2"]);
});

test("MCP list_tasks returns manual order within the team", async () => {
  const workspace = await setUpWorkspace();
  const team = await createProject(workspace, workspace.admin, "ENG");
  const agent = await addAgent(workspace, "reader");
  await setMember(workspace, "ENG", agent.id);
  for (const title of ["First", "Second"])
    await newTask(workspace, workspace.admin, { projectId: team.id, title });
  await workspace.pool.query(
    "UPDATE task SET manual_key = 1 WHERE project_id = $1 AND number = 2",
    [team.id],
  );
  const response = await postMcp(
    workspace.app,
    "/mcp",
    await agentToken(workspace, agent),
    toolCall("list_tasks", { team: "ENG", sort: "manual" }),
  );
  expect(await response.json()).toMatchObject({
    result: {
      structuredContent: { data: [{ title: "Second" }, { title: "First" }] },
    },
  });
});
