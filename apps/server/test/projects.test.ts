import {
  ActorSummary,
  EventsPage,
  Project,
  ProjectMember,
  Status,
  User,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgentCreatedBy,
  addUser,
  agentToken,
  createProject,
  joinAsOwner,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

async function me(workspace: Workspace, as: Credentials) {
  const sent = await send(workspace.app, "GET", "/api/v1/me", { as });
  return User.parse(sent.body);
}

async function members(
  workspace: Workspace,
  key: string,
  as: Credentials = workspace.admin,
) {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/projects/${key}/members`,
    { as },
  );
  expect(sent.status).toBe(200);
  return (sent.body as { data: unknown[] }).data.map((row) =>
    ProjectMember.parse(row),
  );
}

async function events(
  workspace: Workspace,
  types: string,
  as: Credentials = workspace.admin,
) {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/events?types=${types}`,
    { as },
  );
  return EventsPage.parse(sent.body).data;
}

describe("projects", () => {
  test("team descriptions accept one trimmed paragraph and clear with blank text or null", async () => {
    const { app, admin: as } = await setUpWorkspace();
    const create = (description: unknown) =>
      send(app, "POST", "/api/v1/teams", {
        as,
        body: { key: "PURPOSE", name: "Purpose", description },
      });
    const update = (body: object) =>
      send(app, "PATCH", "/api/v1/teams/PURPOSE", { as, body });
    const limit = "a".repeat(255);
    for (const description of [`${limit}a`, "First\nSecond", 123]) {
      const refused = await create(description);
      expect([refused.status, refused.body]).toMatchObject([
        400,
        { errors: [{ pointer: "/description" }] },
      ]);
    }
    const created = await create(`  ${limit}  `);
    expect([created.status, created.body]).toMatchObject([
      201,
      { description: limit },
    ]);
    for (const description of [
      `${limit}a`,
      "First\r\nSecond",
      "One\u2029Two",
    ]) {
      expect((await update({ description })).status).toBe(400);
    }
    expect((await update({ name: "Team purpose" })).body).toMatchObject({
      description: limit,
    });
    for (const description of [" \t ", null]) {
      expect(
        (await update({ description: " <b>Plain text</b> " })).body,
      ).toMatchObject({ description: "<b>Plain text</b>" });
      expect((await update({ description })).body).toMatchObject({
        description: null,
      });
    }
  });

  test("a member leaves a team, and creates a task in one, with IDs in upper case", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const eng = await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", mia.id);
    const created = await send(workspace.app, "POST", "/api/v1/tasks", {
      as: mia.credentials,
      body: { projectId: eng.id.toUpperCase(), title: "Export" },
    });
    expect(created.status, created.text).toBe(201);
    expect(created.body).toMatchObject({ task: { projectId: eng.id } });
    const left = await send(
      workspace.app,
      "DELETE",
      `/api/v1/teams/ENG/members/${mia.id.toUpperCase()}`,
      { as: mia.credentials },
    );
    expect(left.status, left.text).toBe(204);
    expect(
      (await members(workspace, "ENG")).map(({ actor }) => actor.id),
    ).not.toContain(mia.id);
  });

  test("a NUL character in a project name or a task search gets 400 validation that names the body or the query", async () => {
    const workspace = await setUpWorkspace();
    const as = workspace.admin;
    const created = await send(workspace.app, "POST", "/api/v1/projects", {
      as,
      body: { key: "ENG", name: "a\0b" },
    });
    const searched = await send(workspace.app, "GET", "/api/v1/tasks?q=a%00b", {
      as,
    });
    for (const [sent, part] of [
      [created, "body"],
      [searched, "query"],
    ] as const) {
      expect(sent.status).toBe(400);
      expect(sent.body).toMatchObject({
        type: "urn:resolay:problem:validation",
        errors: [{ in: part, detail: "Text cannot hold a NUL character." }],
      });
    }
  });

  test("any user creates a project, becomes its admin, and gets the default statuses", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await send(workspace.app, "POST", "/api/v1/projects", {
      as: mia.credentials,
      body: { key: "ENG", name: "Engineering", agentGuidance: "Run tests." },
    });
    expect(sent.status).toBe(201);
    expect(Project.parse(sent.body)).toMatchObject({
      key: "ENG",
      name: "Engineering",
      agentGuidance: "Run tests.",
      myRole: "admin",
    });
    expect(
      (await members(workspace, "ENG", mia.credentials)).map((m) => [
        m.actor.id,
        m.role,
      ]),
    ).toEqual([[mia.id, "admin"]]);
    const statuses = await send(
      workspace.app,
      "GET",
      "/api/v1/projects/ENG/statuses",
      { as: mia.credentials },
    );
    expect(
      (statuses.body as { data: unknown[] }).data
        .map((row) => Status.parse(row))
        .map(({ name, type, color, position }) => ({
          name,
          type,
          color,
          position,
        })),
    ).toEqual([
      { name: "Backlog", type: "backlog", color: "#82868e", position: 0 },
      { name: "Todo", type: "unstarted", color: "#82868e", position: 1 },
      { name: "In Progress", type: "started", color: "#ad8100", position: 2 },
      { name: "Done", type: "completed", color: "#2e9e52", position: 3 },
      { name: "Canceled", type: "canceled", color: "#82868e", position: 4 },
    ]);
  });

  test("creating a project appends its creation, its first admin, and its statuses", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const created = await createProject(workspace, mia.credentials, "ENG");
    const appended = (
      await events(workspace, "project.*,status.*", mia.credentials)
    ).filter((event) => event.projectId === created.id);
    expect(appended.map((event) => [event.type, event.actor.id])).toEqual([
      ["project.created", mia.id],
      ["project.member_added", mia.id],
      ...Array(5).fill(["status.created", mia.id]),
    ]);
    expect(appended[0]?.data).toEqual({
      object: {
        id: created.id,
        key: "ENG",
        name: "ENG project",
        description: null,
        mergedDefaultOnly: false,
        agentGuidance: null,
        createdAt: created.createdAt,
        visibility: "private",
      },
    });
  });

  test("a taken key answers 409 and a malformed key 400", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const taken = await send(workspace.app, "POST", "/api/v1/projects", {
      as: workspace.admin,
      body: { key: "ENG", name: "Again" },
    });
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({
      type: "urn:resolay:problem:project-key-taken",
    });
    const malformed = await send(workspace.app, "POST", "/api/v1/projects", {
      as: workspace.admin,
      body: { key: "eng", name: "Lowercase" },
    });
    expect(malformed.status).toBe(400);
  });

  test("members and workspace owners list only the private teams they joined", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    await createProject(workspace, mia.credentials, "ENG");
    await createProject(workspace, noah.credentials, "OPS");
    const list = async (as: Credentials) => {
      const sent = await send(workspace.app, "GET", "/api/v1/projects", {
        as,
      });
      return (sent.body as { data: unknown[] }).data
        .map((row) => Project.parse(row))
        .map((project) => [project.key, project.myRole]);
    };
    expect(await list(mia.credentials)).toEqual([["ENG", "admin"]]);
    expect(await list(workspace.admin)).toEqual([["ACM", "admin"]]);
  });

  test("the project list pages with a cursor", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const first = await send(workspace.app, "GET", "/api/v1/projects?limit=1", {
      as: workspace.admin,
    });
    const { data, nextCursor } = first.body as {
      data: Project[];
      nextCursor: string;
    };
    expect(data.map((project) => project.key)).toEqual(["ACM"]);
    const second = await send(
      workspace.app,
      "GET",
      `/api/v1/projects?limit=1&cursor=${nextCursor}`,
      { as: workspace.admin },
    );
    expect(second.body).toMatchObject({
      data: [{ key: "ENG" }],
      nextCursor: null,
    });
  });

  test("a project the caller has not joined answers 404 on every route", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    await createProject(workspace, mia.credentials, "ENG");
    const as = noah.credentials;
    const requests: [string, string, unknown?][] = [
      ["GET", "/api/v1/projects/ENG"],
      ["PATCH", "/api/v1/projects/ENG", { name: "Mine" }],
      ["GET", "/api/v1/projects/ENG/members"],
      ["PUT", `/api/v1/projects/ENG/members/${noah.id}`, { role: "admin" }],
      ["DELETE", `/api/v1/projects/ENG/members/${mia.id}`],
      ["GET", "/api/v1/projects/ENG/statuses"],
      [
        "POST",
        "/api/v1/projects/ENG/statuses",
        { name: "Review", type: "started", color: "#f2c94c" },
      ],
      ["GET", "/api/v1/projects/NOPE"],
    ];
    for (const [method, path, body] of requests) {
      const sent = await send(workspace.app, method, path, { as, body });
      expect([method, path, sent.status]).toEqual([method, path, 404]);
    }
  });

  test("a member who is not a project admin reads the project and gets 403 on its settings", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    await createProject(workspace, mia.credentials, "ENG");
    await setMember(workspace, "ENG", noah.id, "member", mia.credentials);
    const as = noah.credentials;
    const project = await send(workspace.app, "GET", "/api/v1/projects/ENG", {
      as,
    });
    expect(project.body).toMatchObject({ key: "ENG", myRole: "member" });
    const refused: [string, string, unknown?][] = [
      ["PATCH", "/api/v1/projects/ENG", { name: "Mine" }],
      ["PUT", `/api/v1/projects/ENG/members/${noah.id}`, { role: "admin" }],
      ["DELETE", `/api/v1/projects/ENG/members/${mia.id}`],
      [
        "POST",
        "/api/v1/projects/ENG/statuses",
        { name: "Review", type: "started", color: "#f2c94c" },
      ],
    ];
    for (const [method, path, body] of refused) {
      const sent = await send(workspace.app, method, path, { as, body });
      expect([method, path, sent.status]).toEqual([method, path, 403]);
      expect(sent.body).toMatchObject({
        type: "urn:resolay:problem:forbidden",
      });
    }
  });

  test("a workspace owner manages a team after joining it", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    await createProject(workspace, mia.credentials, "ENG");
    const as = workspace.admin;
    await joinAsOwner(workspace, "ENG");
    const patched = await send(workspace.app, "PATCH", "/api/v1/projects/ENG", {
      as,
      body: { name: "Engineering" },
    });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({
      name: "Engineering",
      myRole: "member",
    });
    const added = await send(
      workspace.app,
      "PUT",
      `/api/v1/projects/ENG/members/${noah.id}`,
      { as, body: { role: "admin" } },
    );
    expect(added.status).toBe(201);
    const status = await send(
      workspace.app,
      "POST",
      "/api/v1/projects/ENG/statuses",
      { as, body: { name: "Review", type: "started", color: "#f2c94c" } },
    );
    expect(status.status).toBe(201);
    const root = await me(workspace, as);
    expect((await members(workspace, "ENG")).map((m) => m.actor.id)).toContain(
      root.id,
    );
  });

  test("PATCH changes the name and agent guidance, and appends project.updated with the previous values", async () => {
    const workspace = await setUpWorkspace();
    const created = await createProject(workspace, workspace.admin, "ENG");
    const patch = (body: unknown) =>
      send(workspace.app, "PATCH", "/api/v1/projects/ENG", {
        as: workspace.admin,
        body,
      });
    const changed = await patch({ name: "Engineering", agentGuidance: "Hi." });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      key: "ENG",
      name: "Engineering",
      agentGuidance: "Hi.",
    });
    expect((await patch({ agentGuidance: null })).body).toMatchObject({
      agentGuidance: null,
    });
    expect((await patch({ name: "Engineering" })).status).toBe(200);
    const updates = await events(workspace, "project.updated");
    expect(
      updates.map((event) => [
        event.projectId,
        event.type === "project.updated" && event.data.previous,
      ]),
    ).toEqual([
      [created.id, { name: "ENG project", agentGuidance: null }],
      [created.id, { agentGuidance: "Hi." }],
    ]);
  });

  test("a token reads projects with read and changes them only with tasks:write", async () => {
    const workspace = await setUpWorkspace();
    const reader = await personalToken(workspace, workspace.admin, ["read"]);
    const read = await send(workspace.app, "GET", "/api/v1/projects/ACM", {
      as: reader,
    });
    expect(read.status).toBe(200);
    const created = await send(workspace.app, "POST", "/api/v1/projects", {
      as: reader,
      body: { key: "ENG", name: "Engineering" },
    });
    expect(created.status).toBe(403);
    const writer = await personalToken(workspace, workspace.admin, [
      "tasks:write",
    ]);
    const listed = await send(workspace.app, "GET", "/api/v1/projects", {
      as: writer,
    });
    expect(listed.status).toBe(403);
  });
});

describe("project members", () => {
  test("a workspace owner's token changes a team role only after joining and with the admin scope", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    await createProject(workspace, mia.credentials, "OPS");
    await setMember(workspace, "OPS", noah.id, "member", mia.credentials);
    const path = `/api/v1/projects/OPS/members/${noah.id}`;
    const request = async (
      method: string,
      as: Credentials,
      body?: { role: string },
    ) => (await send(workspace.app, method, path, { as, body })).status;
    const roleOfNoah = async () =>
      (await members(workspace, "OPS")).find(
        ({ actor }) => actor.id === noah.id,
      )?.role;
    const limited = await personalToken(workspace, workspace.admin, [
      "read",
      "tasks:write",
    ]);
    const full = await personalToken(workspace, workspace.admin, [
      "tasks:write",
      "admin",
    ]);
    expect(await request("PUT", limited, { role: "admin" })).toBe(404);
    expect(await request("DELETE", limited)).toBe(404);
    expect(await request("PUT", full, { role: "admin" })).toBe(404);
    await joinAsOwner(workspace, "OPS");
    expect(await request("PUT", limited, { role: "admin" })).toBe(403);
    expect(await roleOfNoah()).toBe("member");
    expect(await request("PUT", full, { role: "admin" })).toBe(200);
    expect(await roleOfNoah()).toBe("admin");
    expect(await request("PUT", workspace.admin, { role: "member" })).toBe(200);
    expect(await request("DELETE", full)).toBe(204);
  });

  test("PUT adds a member, changes the role, and a repeat changes nothing", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const project = await createProject(workspace, workspace.admin, "ENG");
    const put = (role: string) =>
      send(workspace.app, "PUT", `/api/v1/projects/ENG/members/${mia.id}`, {
        as: workspace.admin,
        body: { role },
      });
    const added = await put("member");
    expect(added.status).toBe(201);
    expect(ProjectMember.parse(added.body)).toEqual({
      actor: {
        id: mia.id,
        kind: "human",
        handle: "mia",
        displayName: "mia",
        ownerId: null,
        deactivatedAt: null,
      },
      role: "member",
    });
    expect((await put("admin")).status).toBe(200);
    const repeated = await put("admin");
    expect(repeated.status).toBe(200);
    expect(repeated.body).toMatchObject({ role: "admin" });
    const memberEvents = (
      await events(
        workspace,
        "project.member_added,project.member_updated,project.member_removed",
      )
    ).filter((event) => event.projectId === project.id);
    expect(
      memberEvents.map((event) => [
        event.type,
        event.subject,
        "object" in event.data ? event.data.object : null,
        "previous" in event.data ? event.data.previous : null,
      ]),
    ).toEqual([
      [
        "project.member_added",
        { type: "project", id: project.id },
        expect.objectContaining({ role: "admin" }),
        null,
      ],
      [
        "project.member_added",
        { type: "project", id: project.id },
        expect.objectContaining({ role: "member" }),
        null,
      ],
      [
        "project.member_updated",
        { type: "project", id: project.id },
        expect.objectContaining({ role: "admin" }),
        { role: "member" },
      ],
    ]);
  });

  test("only an active human or agent can join a project", async () => {
    const workspace = await setUpWorkspace();
    const noah = await addUser(workspace, "noah");
    await createProject(workspace, workspace.admin, "ENG");
    await send(workspace.app, "PATCH", `/api/v1/users/${noah.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    const { rows } = await workspace.pool.query(
      "SELECT id FROM actor WHERE kind = 'system'",
    );
    for (const actorId of [
      rows[0].id,
      noah.id,
      "01938f7e-5d2a-7c4e-9f1a-2b3c4d5e6f70",
    ]) {
      const sent = await send(
        workspace.app,
        "PUT",
        `/api/v1/projects/ENG/members/${actorId}`,
        { as: workspace.admin, body: { role: "member" } },
      );
      expect(sent.status).toBe(422);
      expect(sent.body).toMatchObject({
        type: "urn:resolay:problem:actor-not-eligible",
      });
    }
  });

  test("a member removes themself and loses sight of the project", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    const project = await createProject(workspace, mia.credentials, "ENG");
    await setMember(workspace, "ENG", noah.id, "member", mia.credentials);
    const left = await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${noah.id}`,
      { as: noah.credentials },
    );
    expect(left.status).toBe(204);
    const after = await send(workspace.app, "GET", "/api/v1/projects/ENG", {
      as: noah.credentials,
    });
    expect(after.status).toBe(404);
    const [removed] = (
      await events(workspace, "project.member_removed", mia.credentials)
    ).filter((event) => event.projectId === project.id);
    expect(removed).toMatchObject({
      actor: { id: noah.id },
      data: { object: { actor: { id: noah.id }, role: "member" } },
    });
  });

  test("removing an actor who is not a member answers 404", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    await createProject(workspace, workspace.admin, "ENG");
    const sent = await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${mia.id}`,
      { as: workspace.admin },
    );
    expect(sent.status).toBe(404);
  });
});

describe("the actor directory", () => {
  test("lists active humans and agents, each agent with its owner, and never the system actor or a deactivated actor", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    const coder = await addAgentCreatedBy(workspace, mia, "coder");
    const retired = await addAgentCreatedBy(workspace, mia, "retired");
    await send(workspace.app, "PATCH", `/api/v1/users/${noah.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    await send(workspace.app, "PATCH", `/api/v1/agents/${retired.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    const sent = await send(workspace.app, "GET", "/api/v1/actors", {
      as: mia.credentials,
    });
    expect(sent.status).toBe(200);
    const listed = (sent.body as { data: unknown[] }).data.map((row) =>
      ActorSummary.parse(row),
    );
    expect(
      listed.map((actor) => [actor.handle, actor.kind, actor.ownerId]),
    ).toEqual([
      ["root", "human", null],
      ["mia", "human", null],
      ["coder", "agent", mia.id],
    ]);
    expect(coder.ownerId).toBe(mia.id);
  });

  test("includeDeactivated adds deactivated humans and agents, with the same answer as the read by ID, for a member, an admin, an agent and an app connection, and changes nothing when it is absent or false", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    const coder = await addAgentCreatedBy(workspace, mia, "coder");
    const retired = await addAgentCreatedBy(workspace, mia, "retired");
    for (const path of [`users/${noah.id}`, `agents/${retired.id}`]) {
      const sent = await send(workspace.app, "PATCH", `/api/v1/${path}`, {
        as: workspace.admin,
        body: { deactivated: true },
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    }
    type Caller = NonNullable<Parameters<typeof send>[3]>;
    const list = async (caller: Caller, query: string) => {
      const sent = await send(
        workspace.app,
        "GET",
        `/api/v1/actors${query}`,
        caller,
      );
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      return (sent.body as { data: unknown[] }).data.map((row) =>
        ActorSummary.parse(row),
      );
    };
    const connection = await oauthToken(workspace, mia.id);
    const callers: Caller[] = [
      { as: mia.credentials },
      { as: workspace.admin },
      { as: await agentToken(workspace, coder) },
      { as: connection, mcpEndpoint: "/mcp" },
    ];
    for (const caller of callers) {
      const everyone = await list(caller, "?includeDeactivated=true");
      expect(
        everyone.map((actor) => [actor.handle, actor.deactivatedAt === null]),
      ).toEqual([
        ["root", true],
        ["mia", true],
        ["noah", false],
        ["coder", true],
        ["retired", false],
      ]);
      for (const actor of everyone) {
        const one = await send(
          workspace.app,
          "GET",
          `/api/v1/actors/${actor.id}`,
          caller,
        );
        expect(one.body).toEqual(actor);
      }
      const active = everyone.filter((actor) => actor.deactivatedAt === null);
      expect(await list(caller, "")).toEqual(active);
      expect(await list(caller, "?includeDeactivated=false")).toEqual(active);
    }
    const unscoped = await personalToken(workspace, workspace.admin, [
      "webhooks:manage",
    ]);
    for (const path of [
      "actors",
      "actors?includeDeactivated=true",
      `actors/${noah.id}`,
    ]) {
      for (const [as, status] of [
        [unscoped, 403],
        [connection, 401],
      ] as const) {
        const refused = await send(workspace.app, "GET", `/api/v1/${path}`, {
          as,
        });
        expect(refused.status).toBe(status);
      }
    }
  });

  test("reads one human or agent by ID, deactivated or not, for any caller with read", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    const coder = await addAgentCreatedBy(workspace, mia, "coder");
    const asCoder = await agentToken(workspace, coder);
    await send(workspace.app, "PATCH", `/api/v1/users/${noah.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    const read = async (id: string) => {
      const sent = await send(workspace.app, "GET", `/api/v1/actors/${id}`, {
        as: asCoder,
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      return ActorSummary.parse(sent.body);
    };
    expect(await read(coder.id)).toEqual({
      id: coder.id,
      kind: "agent",
      handle: "coder",
      displayName: "coder",
      ownerId: mia.id,
      deactivatedAt: null,
    });
    expect(await read(mia.id)).toMatchObject({ kind: "human", ownerId: null });
    expect((await read(noah.id)).deactivatedAt).not.toBeNull();
  });

  test("answers 404 for an unknown ID and for the system actor", async () => {
    const workspace = await setUpWorkspace();
    const { rows } = await workspace.pool.query<{ id: string }>(
      "SELECT id FROM actor WHERE kind = 'system'",
    );
    for (const id of [rows[0]?.id, "0190f6a0-0000-7000-8000-000000000001"]) {
      const sent = await send(workspace.app, "GET", `/api/v1/actors/${id}`, {
        as: workspace.admin,
      });
      expect(sent.status).toBe(404);
    }
  });

  test("pages with a cursor", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "mia");
    const first = await send(workspace.app, "GET", "/api/v1/actors?limit=1", {
      as: workspace.admin,
    });
    const { nextCursor } = first.body as { nextCursor: string };
    expect(first.body).toMatchObject({ data: [{ handle: "root" }] });
    const second = await send(
      workspace.app,
      "GET",
      `/api/v1/actors?limit=1&cursor=${nextCursor}`,
      { as: workspace.admin },
    );
    expect(second.body).toMatchObject({
      data: [{ handle: "mia" }],
      nextCursor: null,
    });
  });
});
