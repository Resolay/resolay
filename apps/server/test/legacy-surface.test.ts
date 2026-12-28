import { readFileSync } from "node:fs";
import { ChatTarget, type EventType } from "@resolay/schema";
import { expect, test } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { type Credentials, dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  commentOn,
  link,
  newTask,
  patchTask,
  person,
  statusIdOf,
  unlink,
  written,
} from "./task-fixtures.ts";

function shape(value: unknown): unknown {
  if (Array.isArray(value)) {
    return [
      ...new Map(
        value.map((item) => {
          const itemShape = shape(item);
          return [JSON.stringify(itemShape), itemShape] as const;
        }),
      ).values(),
    ];
  }
  if (value === null) return null;
  if (typeof value !== "object") return typeof value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, shape(child)]),
  );
}

function legacySubset(legacy: unknown): unknown {
  if (Array.isArray(legacy)) {
    return legacy.length === 0
      ? expect.any(Array)
      : expect.arrayContaining(legacy.map(legacySubset));
  }
  if (legacy !== null && typeof legacy === "object") {
    return expect.objectContaining(
      Object.fromEntries(
        Object.entries(legacy).map(([key, child]) => [
          key,
          legacySubset(child),
        ]),
      ),
    );
  }
  return legacy;
}

function checkGolden(name: string, records: unknown) {
  const file = new URL(`./legacy/${name}.json`, import.meta.url);
  expect(shape(records)).toEqual(
    legacySubset(JSON.parse(readFileSync(file, "utf8"))),
  );
}

test("legacy project routes keep their response shapes and access for members, non-members, agents and workspace admins", async () => {
  const workspace = await setUpWorkspace();
  const project = await createProject(workspace, workspace.admin, "PIN");
  const member = await person(workspace, "member");
  const outsider = await person(workspace, "outsider");
  const target = await person(workspace, "target");
  const agent = await addAgent(workspace, "agent");
  await setMember(workspace, project.key, member.id);
  await setMember(workspace, project.key, agent.id);
  await setMember(workspace, project.key, target.id);
  const receiver = await startReceiver();
  const channel = { target: ChatTarget.options[0], url: receiver.url };
  const base = `/api/v1/projects/${project.key}`;
  await act(
    workspace,
    workspace.admin,
    "POST",
    `${base}/chat-integrations`,
    channel,
  );
  const routes = [
    ["GET", "/api/v1/projects", undefined, [200, 200, 200, 200]],
    ["GET", base, undefined, [200, 404, 200, 200]],
    ["GET", `${base}/members`, undefined, [200, 404, 200, 200]],
    ["GET", `${base}/statuses`, undefined, [200, 404, 200, 200]],
    ["GET", `${base}/chat-integrations`, undefined, [403, 404, 403, 200]],
    [
      "POST",
      "/api/v1/projects",
      { name: "Owned project" },
      [201, 201, 403, 201],
    ],
    ["PATCH", base, { name: "New name" }, [403, 404, 403, 200]],
    [
      "PUT",
      `${base}/members/${target.id}`,
      { role: "admin" },
      [403, 404, 403, 200],
    ],
    ["DELETE", `${base}/members/${target.id}`, undefined, [403, 404, 403, 204]],
    [
      "POST",
      `${base}/statuses`,
      { name: "Review", color: "#6699cc", type: "started" },
      [403, 404, 403, 201],
    ],
    ["POST", `${base}/chat-integrations`, channel, [403, 404, 403, 201]],
  ] as const;
  const callers: [string, Credentials][] = [
    ["member", member.credentials],
    ["outsider", outsider.credentials],
    ["agent", await agentToken(workspace, agent)],
    ["admin", workspace.admin],
  ];
  const results: Record<string, Record<string, unknown>> = {};
  for (const [method, path, body, statuses] of routes) {
    for (const [index, [role, as]] of callers.entries()) {
      const payload =
        method === "POST" && path === "/api/v1/projects"
          ? { ...body, key: `P${index}` }
          : body;
      const response = await send(workspace.app, method, path, {
        as,
        body: payload,
      });
      expect(
        response.status,
        `${role} ${method} ${path}: ${JSON.stringify(response.body)}`,
      ).toBe(statuses[index]);
      const address = `${method} ${path.replace(base, "/api/v1/projects/{key}").replace(target.id, "{actorId}")}`;
      const records = results[role] ?? {};
      records[address] = response.body;
      results[role] = records;
    }
  }
  checkGolden("project-routes", results);
}, 30_000);

test("every legacy event type keeps the shape it emits", async () => {
  const workspace = await setUpWorkspace();
  const { admin, app } = workspace;
  const project = await createProject(workspace, admin, "PIN");
  const base = `/api/v1/projects/${project.key}`;
  const member = await person(workspace, "member");
  const agent = await addAgent(workspace, "agent");
  await setMember(workspace, project.key, member.id);
  await setMember(workspace, project.key, agent.id);
  await setMember(workspace, project.key, member.id, "admin");
  await act(workspace, admin, "PATCH", base, { name: "Changed" });

  async function create(path: string, body: unknown): Promise<string> {
    const result = await send(app, "POST", path, { as: admin, body });
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return (result.body as { id: string }).id;
  }

  const status = await create(`${base}/statuses`, {
    name: "Review",
    color: "#6699cc",
    type: "started",
  });
  await act(workspace, admin, "PATCH", `/api/v1/statuses/${status}`, {
    name: "Reviewed",
  });
  const started = await statusIdOf(workspace, project.key, "started");
  await act(
    workspace,
    admin,
    "DELETE",
    `/api/v1/statuses/${status}?moveTo=${started}`,
  );
  const groupId = await create("/api/v1/label-groups", {
    name: "Group",
    projectId: project.id,
  });
  await act(workspace, admin, "PATCH", `/api/v1/label-groups/${groupId}`, {
    name: "Changed",
  });
  const labelId = await create("/api/v1/labels", {
    name: "Label",
    color: "#6699cc",
    groupId,
    projectId: project.id,
  });
  await act(workspace, admin, "PATCH", `/api/v1/labels/${labelId}`, {
    name: "Changed",
  });
  await act(workspace, admin, "DELETE", `/api/v1/labels/${labelId}`);

  const task = await newTask(workspace, admin, {
    title: "Parent",
    projectId: project.id,
    assigneeId: member.id,
    delegateId: agent.id,
    description: "See @agent",
  });
  const child = await newTask(workspace, admin, {
    title: "Child",
    projectId: project.id,
    parentId: task.id,
  });
  const blocked = await newTask(workspace, admin, {
    title: "Blocked",
    projectId: project.id,
  });
  expect((await link(workspace, admin, blocked.id, child.id)).status).toBe(201);
  const done = await statusIdOf(workspace, project.key, "completed");
  written(await patchTask(workspace, admin, child.id, { statusId: done }));
  expect((await unlink(workspace, admin, blocked.id, child.id)).status).toBe(
    204,
  );
  const comment = await commentOn(
    workspace,
    admin,
    task.id,
    "Please check @agent",
  );
  await act(workspace, admin, "PATCH", `/api/v1/comments/${comment.id}`, {
    body: "Reviewed @member",
  });
  await act(workspace, admin, "DELETE", `/api/v1/comments/${comment.id}`);
  await act(workspace, admin, "POST", `/api/v1/tasks/${task.id}/archive`);
  await act(workspace, admin, "POST", `/api/v1/tasks/${task.id}/restore`);
  await act(workspace, admin, "DELETE", `${base}/members/${member.id}`);

  const receiver = await startReceiver();
  const webhook = await create("/api/v1/webhooks", {
    resource: "workspace",
    url: receiver.url,
    filter: { projectIds: [] },
  });
  await act(workspace, admin, "POST", `/api/v1/webhooks/${webhook}/ping`);
  receiver.respondWith([{ status: 410 }]);
  await act(workspace, admin, "PATCH", `/api/v1/users/${member.id}`, {
    deactivated: true,
  });
  await dispatchOnce(dispatcherFor(workspace));

  const events = await send(app, "GET", "/api/v1/events", { as: admin });
  expect(events.status).toBe(200);
  const byType: Partial<Record<EventType, unknown>> = {};
  for (const event of (events.body as { data: { type: EventType }[] }).data) {
    byType[event.type] ??= event;
  }
  const coverage: Record<
    Exclude<
      EventType,
      | "pull_request.updated"
      | "comment.resolution_changed"
      | "project.deleted"
      | "project.restored"
      | "project.purged"
    >,
    true
  > = {
    "actor.created": true,
    "actor.updated": true,
    "actor.deactivated": true,
    "agent.project_access_changed": true,
    "webhook.ping": true,
    "webhook.disabled": true,
    "project.created": true,
    "project.updated": true,
    "project.member_added": true,
    "project.member_updated": true,
    "project.member_removed": true,
    "status.created": true,
    "status.updated": true,
    "status.deleted": true,
    "label_group.created": true,
    "label_group.updated": true,
    "label.created": true,
    "label.updated": true,
    "label.deleted": true,
    "task.created": true,
    "task.updated": true,
    "task.archived": true,
    "task.restored": true,
    "task.unblocked": true,
    "task.children_resolved": true,
    "dependency.created": true,
    "dependency.deleted": true,
    "task.assigned": true,
    "task.delegated": true,
    "comment.created": true,
    "comment.updated": true,
    "comment.deleted": true,
  };
  expect(Object.keys(byType).sort()).toEqual(Object.keys(coverage).sort());
  checkGolden("events", byType);

  await act(workspace, admin, "POST", "/api/v1/view-preferences", {
    type: "user",
    viewType: "allTasks",
    project: project.key,
    preferences: { layout: "board" },
  });
  const bodies = Object.fromEntries(
    await Promise.all(
      [
        "/me",
        `/tasks?project=${project.key}`,
        `/tasks/${task.id}`,
        `/tasks/${task.id}/graph`,
        `/label-groups?project=${project.key}`,
        `/labels?project=${project.key}`,
        `/view-preferences?viewType=allTasks&project=${project.key}`,
        `/webhooks/${webhook}`,
      ].map(async (suffix) => {
        const result = await send(app, "GET", `/api/v1${suffix}`, {
          as: admin,
        });
        expect(result.status, suffix).toBe(200);
        return [
          suffix
            .split("?")[0]
            ?.replace(task.id, "{ref}")
            .replace(webhook, "{id}"),
          result.body,
        ];
      }),
    ),
  );
  checkGolden("project-fields", bodies);
}, 30_000);
