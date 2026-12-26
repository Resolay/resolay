import {
  listTasksRoute,
  page,
  sessionCookieName,
  Task,
  TaskListPage,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  act,
  newTask,
  noChildren,
  patchTask,
  person,
  projectWithStatuses,
  written,
} from "./task-fixtures.ts";

async function list(workspace: Workspace, as: Credentials, query: string) {
  const sent = await send(workspace.app, "GET", `/api/v1/tasks?${query}`, {
    as,
  });
  expect(sent.status, sent.text).toBe(200);
  return sent.body as {
    data: Record<string, unknown>[];
    nextCursor: string | null;
  };
}

test("row context follows the readable parent's identifier across pages, key changes, archiving and moves", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const reader = await person(workspace, "reader");
  const work = await createProject(workspace, admin, "WORK");
  const plans = await createProject(workspace, admin, "PLAN");
  const privateTeam = await createProject(workspace, admin, "PRIVATE");
  await setMember(workspace, work.key, reader.id);
  expect(
    (await changeVisibility(workspace, admin, plans.key, "public")).status,
  ).toBe(200);

  const parent = await newTask(workspace, admin, {
    projectId: plans.id,
    title: "Plan",
  });
  const top = await newTask(workspace, admin, {
    projectId: work.id,
    title: "Top level",
  });
  const child = await newTask(workspace, admin, {
    projectId: work.id,
    title: "Child",
    parentId: parent.id,
  });

  const query = "project=WORK&sort=createdAt&limit=1";
  const legacy = await list(workspace, reader.credentials, query);
  expect(page(Task).parse(legacy).data[0]?.childCounts).toEqual(noChildren);
  expect(legacy.data[0]).not.toHaveProperty("parentIdentifier");
  expect(
    await list(workspace, reader.credentials, `${query}&rowContext=false`),
  ).toEqual(legacy);
  const contextual = await list(
    workspace,
    reader.credentials,
    `${query}&rowContext=true`,
  );
  expect(contextual.nextCursor).toEqual(legacy.nextCursor);
  expect(contextual.nextCursor).toEqual(expect.any(String));
  expect(TaskListPage.parse(contextual).data[0]).toMatchObject({
    id: top.id,
    parentId: null,
    parentIdentifier: null,
    childCounts: noChildren,
  });
  const readChild = async (as = reader.credentials) => {
    const result = await list(
      workspace,
      as,
      `${query}&rowContext=true&cursor=${legacy.nextCursor}`,
    );
    expect(result.nextCursor).toBeNull();
    const [row] = TaskListPage.parse(result).data;
    expect(row).toMatchObject({ id: child.id, parentId: parent.id });
    return row?.parentIdentifier;
  };

  expect(await readChild()).toBe(parent.identifier);
  await act(workspace, admin, "PATCH", "/api/v1/teams/PLAN", { key: "ROAD" });
  expect(await readChild()).toBe("ROAD-1");
  await act(workspace, admin, "POST", `/api/v1/tasks/${parent.id}/archive`);
  expect(await readChild()).toBe("ROAD-1");
  await act(workspace, admin, "POST", `/api/v1/tasks/${parent.id}/restore`);
  const { task: moved } = written(
    await patchTask(workspace, admin, parent.id, { projectId: privateTeam.id }),
  );
  expect(await readChild()).toBeNull();
  expect(await readChild(admin)).toBe(moved.identifier);

  const session = reader.credentials;
  if (session.kind !== "session") throw new Error("Expected a browser session");
  const sdk = createClient({
    baseUrl: "https://resolay.test",
    headers: {
      cookie: `${sessionCookieName}=${session.sessionId}`,
    },
    fetch: (input, init) =>
      Promise.resolve(workspace.app.request(input as string, init)),
  });
  const rows = await sdk.requestAll(listTasksRoute, {
    query: {
      project: work.key,
      limit: 1,
      sort: "createdAt",
      rowContext: "true",
    },
  });
  expect(
    rows.map(({ id, parentIdentifier }) => [id, parentIdentifier]),
  ).toEqual([
    [top.id, null],
    [child.id, null],
  ]);
});

test("readers see their own direct child counts in REST and full MCP rows", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const reader = await person(workspace, "reader");
  const work = await projectWithStatuses(workspace, admin, "WORK");
  const shared = await projectWithStatuses(workspace, admin, "SHARED");
  const privateTeam = await projectWithStatuses(workspace, admin, "PRIVATE");
  await setMember(workspace, work.key, reader.id);
  expect(
    (await changeVisibility(workspace, admin, shared.key, "public")).status,
  ).toBe(200);

  const parent = await newTask(workspace, admin, {
    projectId: work.id,
    title: "Parent",
  });
  const addChild = (
    title: string,
    projectId: string,
    statusId: string,
    parentId = parent.id,
  ) => newTask(workspace, admin, { projectId, title, statusId, parentId });
  const done = await addChild("Done", work.id, work.statuses.done);
  await addChild("Canceled", work.id, work.statuses.canceled);
  const archived = await addChild(
    "Archived",
    shared.id,
    shared.statuses.started,
  );
  await act(workspace, admin, "POST", `/api/v1/tasks/${archived.id}/archive`);
  await addChild("Private", privateTeam.id, privateTeam.statuses.started);
  await addChild("Grandchild", work.id, work.statuses.started, done.id);

  const counts = async (as: Credentials) => {
    const result = await list(
      workspace,
      as,
      "project=WORK&q=Parent&open=true&rowContext=true",
    );
    expect(result.data).toHaveLength(1);
    expect(result.data[0]?.id).toBe(parent.id);
    return TaskListPage.parse(result).data[0]?.childCounts;
  };
  const joined = { ...noChildren, completed: 1, canceled: 1 };
  expect(await counts(reader.credentials)).toEqual({ ...joined, started: 1 });
  const unfiltered = await list(
    workspace,
    reader.credentials,
    "project=WORK&q=Parent&open=true",
  );
  expect(page(Task).parse(unfiltered).data[0]?.childCounts).toEqual({
    ...joined,
    started: 1,
  });
  expect(await counts(admin)).toEqual({ ...joined, started: 2 });
  const key = await personalToken(workspace, reader.credentials, ["read"]);
  expect(await counts(key)).toEqual(joined);
  const agent = await addAgent(workspace, "helper");
  await setMember(workspace, work.key, agent.id);
  const asAgent = await agentToken(workspace, agent, ["read"]);
  expect(await counts(asAgent)).toEqual(joined);

  const mcp = async (args: Record<string, unknown>) => {
    const response = await postMcp(
      workspace.app,
      "/mcp",
      asAgent,
      toolCall("list_tasks", {
        team: work.key,
        q: "Parent",
        ...args,
      }),
    );
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as {
      result: {
        structuredContent: { data: Record<string, unknown>[] };
        isError?: boolean;
      };
    };
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    return result.structuredContent;
  };
  const full = await mcp({ rowContext: true });
  expect(TaskListPage.parse(full).data[0]).toMatchObject({
    parentIdentifier: null,
    childCounts: joined,
  });
  const compact = await mcp({ compact: true, q: "Done" });
  expect(compact.data[0]).not.toHaveProperty("parentIdentifier");
  expect(compact.data[0]).not.toHaveProperty("childCounts");
  expect(await mcp({ compact: true, q: "Done", rowContext: true })).toEqual({
    ...compact,
    data: [{ ...compact.data[0], parentIdentifier: parent.identifier }],
  });
});
