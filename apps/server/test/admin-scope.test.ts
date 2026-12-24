import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { dispatcherFor, send } from "./client.ts";
import {
  addUser,
  adminId,
  createProject,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { newTask } from "./task-fixtures.ts";

const memberScopes = ["read", "tasks:write", "comments:write"];

type Access = NonNullable<Parameters<typeof send>[3]>;
type Request = [kind: string, method: string, path: string, body?: unknown];

async function id(sent: ReturnType<typeof send>): Promise<string> {
  const { status, body } = await sent;
  expect(status, JSON.stringify(body)).toBe(201);
  return (body as { id: string }).id;
}

async function hiddenProject() {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia", "member", "mia@example.test");
  const noah = await addUser(workspace, "noah");
  const own = await createProject(workspace, admin, "OWN");
  await setMember(workspace, "OWN", noah.id);
  const ops = await createProject(workspace, mia.credentials, "OPS");
  const task = await newTask(workspace, mia.credentials, {
    projectId: ops.id,
    title: "Rotate the keys",
  });
  const as = mia.credentials;
  const outcome = await id(
    send(app, "POST", "/api/v1/outcomes", {
      as,
      body: { name: "Key rotation", leadTeamId: ops.id },
    }),
  );
  const view = await id(
    send(app, "POST", "/api/v1/view-preferences", {
      as,
      body: {
        type: "workspace",
        viewType: "allTasks",
        project: "OPS",
        preferences: { layout: "board" },
      },
    }),
  );
  const comment = await id(
    send(app, "POST", `/api/v1/tasks/${task.id}/comments`, {
      as: admin,
      body: { body: "Check the staging keys." },
    }),
  );
  const rootId = await adminId(workspace);
  const blocked = await newTask(workspace, admin, {
    projectId: own.id,
    title: "Blocked",
  });
  const linked = await send(
    app,
    "POST",
    `/api/v1/tasks/${blocked.id}/dependencies`,
    { as: admin, body: { blockerId: task.id } },
  );
  expect(linked.status).toBe(201);

  async function requests(): Promise<Request[]> {
    const mine = await newTask(workspace, admin, {
      projectId: own.id,
      title: "Own task",
    });
    const at = `/api/v1/tasks/${task.identifier}`;
    const project = "/api/v1/projects/OPS";
    return [
      ["project", "GET", project],
      ["members", "GET", `${project}/members`],
      ["statuses", "GET", `${project}/statuses`],
      ["labels", "GET", "/api/v1/labels?project=OPS"],
      ["label groups", "GET", "/api/v1/label-groups?project=OPS"],
      [
        "view preferences",
        "GET",
        "/api/v1/view-preferences?viewType=allTasks&project=OPS",
      ],
      [
        "view preferences",
        "POST",
        "/api/v1/view-preferences",
        { type: "user", viewType: "allTasks", project: "OPS", preferences: {} },
      ],
      [
        "view preferences",
        "PATCH",
        `/api/v1/view-preferences/${view}`,
        { preferences: { layout: "list" } },
      ],
      ["tasks", "GET", "/api/v1/tasks?project=OPS"],
      ["tasks", "GET", `/api/v1/tasks?parent=${task.identifier}`],
      ["tasks", "GET", at],
      [
        "tasks",
        "POST",
        "/api/v1/tasks",
        { projectId: ops.id, title: "New task" },
      ],
      ["tasks", "PATCH", at, { priority: 2 }],
      ["tasks", "POST", `${at}/archive`],
      ["tasks", "POST", `${at}/restore`],
      ["timeline", "GET", `${at}/timeline`],
      ["graph", "GET", `${at}/graph`],
      ["comments", "GET", `${at}/comments`],
      ["comments", "POST", `${at}/comments`, { body: "Looks good." }],
      [
        "comments",
        "PATCH",
        `/api/v1/comments/${comment}`,
        { body: "Check every key." },
      ],
      ["subscribers", "GET", `${at}/subscribers`],
      ["subscribers", "PUT", `${at}/subscribers/me`],
      ["subscribers", "DELETE", `${at}/subscribers/me`],
      [
        "dependencies",
        "POST",
        `/api/v1/tasks/${mine.id}/dependencies`,
        { blockerId: task.id },
      ],
      [
        "dependencies",
        "DELETE",
        `/api/v1/tasks/${mine.id}/dependencies/${task.id}`,
      ],
      [
        "parent task",
        "PATCH",
        `/api/v1/tasks/${mine.id}`,
        { parentId: task.id },
      ],
      [
        "move into the project",
        "PATCH",
        `/api/v1/tasks/${mine.id}`,
        { projectId: ops.id },
      ],
      ["outcomes", "GET", "/api/v1/outcomes?team=OPS"],
      ["outcomes", "GET", `/api/v1/outcomes/${outcome}`],
      ["outcomes", "GET", `/api/v1/tasks?outcome=${outcome}`],
      [
        "outcomes",
        "POST",
        "/api/v1/outcomes",
        { name: `Goal ${randomUUID()}`, leadTeamId: ops.id },
      ],
      [
        "outcomes",
        "PATCH",
        `/api/v1/outcomes/${outcome}`,
        { description: "Rotate every key." },
      ],
      ["outcomes", "POST", `/api/v1/outcomes/${outcome}/archive`],
      ["outcomes", "POST", `/api/v1/outcomes/${outcome}/restore`],
    ];
  }

  const token = (scopes: string[]) => personalToken(workspace, admin, scopes);
  const limited = await token(memberScopes);
  const full = await token([...memberScopes, "admin"]);
  const mcp = { "Resolay-Client": "mcp" };
  return {
    workspace,
    app,
    mia,
    own,
    ops,
    task,
    outcome,
    comment,
    blocked,
    rootId,
    requests,
    outsider: { as: noah.credentials } satisfies Access,
    limited: { as: limited } satisfies Access,
    asMember: {
      "token without admin": { as: limited },
      "token with admin through MCP": { as: full, headers: mcp },
      "session through MCP": { as: admin, headers: mcp },
      "OAuth token": {
        as: await oauthToken(workspace, rootId),
        mcpEndpoint: "/mcp",
      },
    } satisfies Record<string, Access>,
    asAdmin: {
      "token with admin": { as: full },
      session: { as: admin },
    } satisfies Record<string, Access>,
  };
}

const accepted = [200, 201, 204];

test("outside joined projects a workspace admin without the admin scope gets a member's answers", async () => {
  const { app, requests, outsider, asMember, asAdmin } = await hiddenProject();
  for (const [name, access] of Object.entries(asMember)) {
    for (const [kind, method, path, body] of await requests()) {
      const context = `${name}: ${kind} ${method} ${path}`;
      const sent = await send(app, method, path, { ...access, body });
      const member = await send(app, method, path, { ...outsider, body });
      expect(sent.status, context).toBe(404);
      expect([sent.status, sent.body], context).toEqual([
        member.status,
        member.body,
      ]);
    }
  }
  for (const [name, access] of Object.entries(asAdmin)) {
    for (const [kind, method, path, body] of await requests()) {
      const sent = await send(app, method, path, { ...access, body });
      const context = `${name}: ${kind} ${method} ${path} ${sent.text}`;
      expect(accepted, context).toContain(sent.status);
    }
  }
}, 60_000);

test("a workspace admin without the admin scope works in a joined project as a member does", async () => {
  const { workspace, app, mia, requests, limited, rootId } =
    await hiddenProject();
  await setMember(workspace, "OPS", rootId, "member", mia.credentials);
  for (const [kind, method, path, body] of await requests()) {
    const sent = await send(app, method, path, { ...limited, body });
    const context = `${kind} ${method} ${path} ${sent.text}`;
    expect(accepted, context).toContain(sent.status);
  }
}, 60_000);

test("lists, totals, related tasks and the inbox leave out projects a workspace admin reaches only with the admin scope", async () => {
  const setup = await hiddenProject();
  const { workspace, app, mia, own, ops, task, blocked, rootId } = setup;
  const root = { as: workspace.admin };
  const shared = await id(
    send(app, "POST", "/api/v1/outcomes", {
      ...root,
      body: { name: "Shared", leadTeamId: ops.id, teamIds: [own.id] },
    }),
  );
  for (const projectId of [own.id, ops.id]) {
    await newTask(workspace, workspace.admin, {
      projectId,
      title: "Counted",
      outcomeId: shared,
    });
  }
  await setMember(workspace, "OPS", rootId, "member", mia.credentials);
  await newTask(workspace, mia.credentials, {
    projectId: ops.id,
    title: "Assigned",
    assigneeId: rootId,
  });
  await dispatchOnce(dispatcherFor(workspace));
  const left = await send(
    app,
    "DELETE",
    `/api/v1/projects/OPS/members/${rootId}`,
    { as: mia.credentials },
  );
  expect(left.status).toBe(204);
  const read = async (path: string, access: Access) => {
    const sent = await send(app, "GET", path, access);
    expect(sent.status, `${path} ${sent.text}`).toBe(200);
    return sent;
  };
  const graph = `/api/v1/tasks/${blocked.id}/graph`;
  const lists = [
    "/api/v1/projects",
    "/api/v1/tasks?limit=100",
    "/api/v1/tasks?q=keys",
    "/api/v1/activity",
    "/api/v1/outcomes",
    "/api/v1/notifications",
    graph,
  ];
  for (const [name, access] of Object.entries(setup.asMember)) {
    for (const path of lists) {
      expect((await read(path, access)).text, `${name}: ${path}`).not.toContain(
        ops.id,
      );
    }
    expect((await read(graph, access)).body, name).toMatchObject({
      nodes: expect.arrayContaining([{ id: task.id, hidden: true }]),
    });
    expect(
      (await read(`/api/v1/outcomes/${shared}`, access)).body,
      name,
    ).toMatchObject({
      leadTeamId: null,
      teams: [{ id: own.id }],
      taskCounts: { backlog: 1 },
    });
  }
  for (const [name, access] of Object.entries(setup.asAdmin)) {
    for (const path of lists) {
      expect((await read(path, access)).text, `${name}: ${path}`).toContain(
        ops.id,
      );
    }
    expect(
      (await read(`/api/v1/outcomes/${shared}`, access)).body,
      name,
    ).toMatchObject({ leadTeamId: ops.id, taskCounts: { backlog: 2 } });
  }
}, 60_000);
