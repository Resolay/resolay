import {
  type ProblemSlug,
  page,
  problemType,
  WebhookSubscription,
  WebhookWithSecret,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { stubAccessDns, validBodies } from "./access-contract.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, dispatcherFor, type Sent, send } from "./client.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  createProject,
  oauthRefused,
  personalToken,
  requestToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { startReceiver } from "./receiver.ts";
import { act, lastSeq, newTask } from "./task-fixtures.ts";

const { url } = validBodies.createWebhook;

function addOlder(workspace: Workspace, as: Credentials) {
  return addOlderWebhook(workspace, as, { url });
}

function create(
  { app }: Workspace,
  as: Credentials,
  body: Record<string, unknown>,
) {
  return send(app, "POST", "/api/v1/webhooks", { as, body: { url, ...body } });
}

async function created(
  workspace: Workspace,
  as: Credentials,
  body: Record<string, unknown>,
) {
  const sent = await create(workspace, as, body);
  expect(sent.status, sent.text).toBe(201);
  return WebhookWithSecret.parse(sent.body);
}

async function listed({ app }: Workspace, as: Credentials) {
  const sent = await send(app, "GET", "/api/v1/webhooks", { as });
  expect(sent.status, sent.text).toBe(200);
  return page(WebhookSubscription)
    .parse(sent.body)
    .data.map((webhook) => webhook.id);
}

const routesOfOne = [
  ["GET", "", undefined],
  ["PATCH", "", { description: "Renamed" }],
  ["POST", "/rotate-secret", undefined],
  ["GET", "/deliveries", undefined],
  ["POST", "/replay", { fromSeq: 1 }],
  ["POST", "/ping", undefined],
] as const;

async function answersOn({ app }: Workspace, as: Credentials, id: string) {
  const statuses: number[] = [];
  for (const [method, suffix, body] of routesOfOne) {
    const sent = await send(app, method, `/api/v1/webhooks/${id}${suffix}`, {
      as,
      ...(body && { body }),
    });
    statuses.push(sent.status);
  }
  return statuses;
}

const teamRefusal = "The team is gone, or you may not manage its webhooks.";
const managed = [200, 200, 200, 200, 202, 202];
const unknown = routesOfOne.map(() => 404);
const refused = routesOfOne.map(() => 403);

function expectProblem(sent: Sent, status: number, type: ProblemSlug) {
  expect([sent.status, sent.body], sent.text).toMatchObject([
    status,
    { type: problemType(type) },
  ]);
}

function expectInvalid(sent: Sent, pointer: string) {
  expect([sent.status, sent.body], sent.text).toMatchObject([
    400,
    { errors: [{ in: "body", pointer }] },
  ]);
}

async function answered(
  { app }: Workspace,
  as: Credentials,
  method: string,
  path: string,
  body?: unknown,
) {
  const sent = await send(app, method, path, { as, ...(body ? { body } : {}) });
  expect(sent.status, sent.text).toBe(200);
  return sent.body;
}

async function remove({ app }: Workspace, as: Credentials, id: string) {
  return (await send(app, "DELETE", `/api/v1/webhooks/${id}`, { as })).status;
}

async function publish({ pool }: Workspace, teamId: string) {
  await pool.query("UPDATE project SET visibility = 'public' WHERE id = $1", [
    teamId,
  ]);
}

test("a workspace owner creates a team webhook only after joining and manages it on every route, by a session and by a key with read, webhooks:manage and admin", async () => {
  const workspace = await setUpWorkspace();
  const { admin: owner } = workspace;
  const mia = await addUser(workspace, "mia");
  const ops = await createProject(workspace, mia.credentials, "OPS");
  const key = await personalToken(workspace, owner, [
    "read",
    "webhooks:manage",
    "admin",
  ]);
  stubAccessDns();

  for (const as of [owner, key])
    expectProblem(
      await create(workspace, as, { resource: "team", teamId: ops.id }),
      404,
      "not-found",
    );
  await act(workspace, owner, "POST", "/api/v1/teams/OPS/join");
  for (const as of [owner, key]) {
    const webhook = await created(workspace, as, {
      resource: "team",
      teamId: ops.id,
      filter: { types: ["task.*"] },
    });
    expect(webhook).toMatchObject({
      resource: "team",
      teamId: ops.id,
      ownerId: await adminId(workspace),
      filter: { types: ["task.*"], projectIds: [ops.id], involvesOwner: false },
    });
    expect(await listed(workspace, as)).toContain(webhook.id);
    expect(await answersOn(workspace, as, webhook.id)).toEqual(managed);
    expect(await remove(workspace, as, webhook.id)).toBe(204);
  }
});

test("an admin who is not an owner creates and manages the webhooks of a team only after joining it, also while the team is public and whoever created the webhook", async () => {
  const workspace = await setUpWorkspace();
  const { admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const eng = await createProject(workspace, owner, "ENG");
  const ofTeam = { resource: "team", teamId: eng.id };
  stubAccessDns();
  const byOwner = await created(workspace, owner, ofTeam);

  for (const [visibility, status, problem] of [
    ["private", 404, "not-found"],
    ["public", 403, "forbidden"],
  ] as const) {
    expectProblem(
      await create(workspace, ada.credentials, ofTeam),
      status,
      problem,
    );
    expect(await listed(workspace, ada.credentials), visibility).toEqual([]);
    expect(
      await answersOn(workspace, ada.credentials, byOwner.id),
      visibility,
    ).toEqual(unknown);
    expect(await remove(workspace, ada.credentials, byOwner.id)).toBe(404);
    await publish(workspace, eng.id);
  }

  await setMember(workspace, "ENG", ada.id);
  const byAda = await created(workspace, ada.credentials, ofTeam);
  expect(byAda).toMatchObject({ resource: "team", ownerId: ada.id });
  expect(await listed(workspace, ada.credentials)).toEqual(
    [byOwner.id, byAda.id].sort(),
  );
  expect(await answersOn(workspace, ada.credentials, byOwner.id)).toEqual(
    managed,
  );
  expect(await answersOn(workspace, owner, byAda.id)).toEqual(managed);
  expect(await remove(workspace, ada.credentials, byOwner.id)).toBe(204);
});

test("an admin's key without admin manages the webhooks of the teams where the admin is a team owner and no other webhook, and a key without read is refused on every webhook route", async () => {
  const workspace = await setUpWorkspace();
  const { admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const eng = await createProject(workspace, owner, "ENG");
  const ops = await createProject(workspace, owner, "OPS");
  await setMember(workspace, "ENG", ada.id);
  await setMember(workspace, "OPS", ada.id, "admin");
  stubAccessDns();
  const ofEng = await created(workspace, owner, {
    resource: "team",
    teamId: eng.id,
  });
  const ofOps = await created(workspace, owner, {
    resource: "team",
    teamId: ops.id,
  });
  const ofWorkspace = await created(workspace, owner, {
    resource: "workspace",
  });
  const older = await addOlder(workspace, ada.credentials);

  const withoutAdmin = await personalToken(workspace, ada.credentials, [
    "read",
    "webhooks:manage",
  ]);
  expect(await listed(workspace, withoutAdmin)).toEqual([ofOps.id]);
  expect(await answersOn(workspace, withoutAdmin, ofOps.id)).toEqual(managed);
  for (const other of [ofEng, ofWorkspace, older]) {
    expect(await answersOn(workspace, withoutAdmin, other.id)).toEqual(unknown);
    expect(await remove(workspace, withoutAdmin, other.id)).toBe(404);
  }
  expect(
    await created(workspace, withoutAdmin, {
      resource: "team",
      teamId: ops.id,
    }),
  ).toMatchObject({ resource: "team", teamId: ops.id });
  const ofUnownedTeam = await create(workspace, withoutAdmin, {
    resource: "team",
    teamId: eng.id,
  });
  expectProblem(ofUnownedTeam, 403, "forbidden");
  expect(ofUnownedTeam.body).toMatchObject({ detail: teamRefusal });
  expectProblem(
    await create(workspace, withoutAdmin, { resource: "workspace" }),
    403,
    "forbidden",
  );

  const withoutRead = await personalToken(workspace, ada.credentials, [
    "webhooks:manage",
    "admin",
  ]);
  expectProblem(
    await send(workspace.app, "GET", "/api/v1/webhooks", { as: withoutRead }),
    403,
    "forbidden",
  );
  for (const other of [ofEng, ofOps, ofWorkspace, older]) {
    expect(await answersOn(workspace, withoutRead, other.id)).toEqual(refused);
    expect(await remove(workspace, withoutRead, other.id)).toBe(403);
  }
  for (const body of [
    { resource: "team", teamId: ops.id },
    { resource: "workspace" },
  ]) {
    expectProblem(await create(workspace, withoutRead, body), 403, "forbidden");
  }
});

test("owners and admins who are not owners create workspace webhooks and manage each other's, by a session and by a key with read, webhooks:manage and admin", async () => {
  const workspace = await setUpWorkspace();
  const { admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const scopes = ["read", "webhooks:manage", "admin"];
  const callers = [
    owner,
    ada.credentials,
    await personalToken(workspace, owner, scopes),
    await personalToken(workspace, ada.credentials, scopes),
  ];
  stubAccessDns();

  const webhooks = [];
  for (const as of callers) {
    const webhook = await created(workspace, as, { resource: "workspace" });
    expect(webhook).toMatchObject({
      resource: "workspace",
      teamId: null,
      filter: { types: [], projectIds: [], involvesOwner: false },
    });
    webhooks.push(webhook);
  }
  for (const as of callers) {
    expect(await listed(workspace, as)).toEqual(
      webhooks.map((webhook) => webhook.id).sort(),
    );
    for (const webhook of webhooks) {
      expect(await answersOn(workspace, as, webhook.id)).toEqual(managed);
    }
  }
  expect(await remove(workspace, ada.credentials, webhooks[0]?.id ?? "")).toBe(
    204,
  );
});

test("an older webhook keeps its team filter, takes another and is deleted, and an agent's webhook answers its kind", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin: owner } = workspace;
  const eng = await createProject(workspace, owner, "ENG");
  const ops = await createProject(workspace, owner, "OPS");
  const coder = await addAgent(workspace, "coder");
  stubAccessDns();

  const { id } = await addOlderWebhook(workspace, owner, {
    url,
    filter: { projectIds: [eng.id] },
  });
  const path = `/api/v1/webhooks/${id}`;
  expect(await answered(workspace, owner, "GET", path)).toMatchObject({
    resource: "legacy",
    teamId: null,
    filter: { types: [], projectIds: [eng.id], involvesOwner: false },
  });
  const narrowed = await answered(workspace, owner, "PATCH", path, {
    filter: { projectIds: [ops.id] },
  });
  expect(narrowed).toMatchObject({
    resource: "legacy",
    filter: { projectIds: [ops.id] },
  });
  expect(await remove(workspace, owner, id)).toBe(204);

  const ofAgent = await send(app, "PUT", `/api/v1/agents/${coder.id}/webhook`, {
    as: owner,
    body: validBodies.setAgentWebhook,
  });
  expect([ofAgent.status, ofAgent.body]).toMatchObject([
    201,
    { resource: "agent", teamId: null, filter: { involvesOwner: true } },
  ]);
});

test("an older webhook whose stored team filter is in upper case shows the team, sends its events and replays them", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin: owner } = workspace;
  const eng = await createProject(workspace, owner, "ENG");
  const ops = await createProject(workspace, owner, "OPS");
  const receiver = await startReceiver();
  const { id } = await addOlderWebhook(workspace, owner, {
    url: receiver.url,
    filter: { types: ["task.created"], projectIds: [eng.id] },
  });
  await workspace.pool.query(
    "UPDATE webhook_subscription SET event_filter = jsonb_set(event_filter, '{projectIds}', jsonb_build_array($2::text)) WHERE id = $1",
    [id, eng.id.toUpperCase()],
  );
  const path = `/api/v1/webhooks/${id}`;
  expect(await answered(workspace, owner, "GET", path)).toMatchObject({
    filter: { projectIds: [eng.id] },
  });
  const from = await lastSeq(workspace);
  await newTask(workspace, owner, { projectId: ops.id, title: "Other" });
  await newTask(workspace, owner, { projectId: eng.id, title: "Sent" });
  const titles = async () => {
    await dispatchOnce(dispatcherFor(workspace));
    return receiver.received
      .map(({ body }) => JSON.parse(body))
      .filter((event) => event.seq > from)
      .map((event) => event.data.object.title);
  };
  expect.soft(await titles()).toEqual(["Sent"]);
  const replay = await send(app, "POST", `${path}/replay`, {
    as: owner,
    body: { fromSeq: from + 1 },
  });
  expect([replay.status, replay.body]).toEqual([202, { queued: 1 }]);
  expect(await titles()).toEqual(["Sent", "Sent"]);
});

test("a create names a team only together with resource team and takes no team filter beside resource, and an update changes neither the kind nor the team", async () => {
  const workspace = await setUpWorkspace();
  const { admin: owner } = workspace;
  const eng = await createProject(workspace, owner, "ENG");
  const ops = await createProject(workspace, owner, "OPS");
  stubAccessDns();

  for (const [body, pointer] of [
    [{ resource: "team" }, "/teamId"],
    [{ resource: "workspace", teamId: eng.id }, "/teamId"],
    [{}, "/resource"],
    [{ teamId: eng.id }, "/resource"],
    [{ resource: "agent" }, "/resource"],
    [
      { resource: "team", teamId: eng.id, filter: { projectIds: [eng.id] } },
      "/filter/projectIds",
    ],
    [
      { resource: "workspace", filter: { teamIds: [eng.id] } },
      "/filter/teamIds",
    ],
  ] as const) {
    expectInvalid(await create(workspace, owner, body), pointer);
  }
  expect(await listed(workspace, owner)).toEqual([]);

  const ofTeam = await created(workspace, owner, {
    resource: "team",
    teamId: eng.id,
  });
  const ofWorkspace = await created(workspace, owner, {
    resource: "workspace",
  });
  for (const webhook of [ofTeam, ofWorkspace]) {
    const path = `/api/v1/webhooks/${webhook.id}`;
    const { resource, teamId, filter } = webhook;
    const kept = {
      resource,
      teamId,
      filter: { projectIds: filter.projectIds },
    };
    expectInvalid(
      await send(workspace.app, "PATCH", path, {
        as: owner,
        body: { filter: { projectIds: [ops.id] } },
      }),
      "/filter/projectIds",
    );
    expect(
      await answered(workspace, owner, "PATCH", path, {
        resource: "legacy",
        teamId: ops.id,
        filter: { types: ["task.*"], projectIds: filter.projectIds },
      }),
    ).toMatchObject({ ...kept, filter: { ...kept.filter, types: ["task.*"] } });
    expect(await answered(workspace, owner, "GET", path)).toMatchObject(kept);
  }
});

test("an update that a team or workspace webhook refuses names the team filter by the field that was sent, a team webhook takes its own team in capital letters and goes on sending, and a create that the team refuses says so", async () => {
  const workspace = await setUpWorkspace();
  const { admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const eng = await createProject(workspace, owner, "ENG");
  const ops = await createProject(workspace, owner, "OPS");
  const receiver = await startReceiver();
  const ofTeam = await created(workspace, owner, {
    url: receiver.url,
    resource: "team",
    teamId: eng.id,
  });
  const ofWorkspace = await created(workspace, owner, {
    url: receiver.url,
    resource: "workspace",
  });

  for (const webhook of [ofTeam, ofWorkspace]) {
    for (const field of ["teamIds", "projectIds"]) {
      expectInvalid(
        await send(workspace.app, "PATCH", `/api/v1/webhooks/${webhook.id}`, {
          as: owner,
          body: { filter: { [field]: [ops.id] } },
        }),
        `/filter/${field}`,
      );
    }
  }
  expect(
    await answered(workspace, owner, "PATCH", `/api/v1/webhooks/${ofTeam.id}`, {
      filter: { types: ["task.created"], teamIds: [eng.id.toUpperCase()] },
    }),
  ).toMatchObject({
    filter: { types: ["task.created"], projectIds: [eng.id] },
  });
  const from = await lastSeq(workspace);
  await newTask(workspace, owner, { projectId: eng.id, title: "Sent" });
  await dispatchOnce(dispatcherFor(workspace));
  expect(
    receiver.received
      .map(({ body }) => JSON.parse(body))
      .filter((event) => event.seq > from)
      .map((event) => event.data.object.title),
  ).toEqual(["Sent"]);

  const refused = await create(workspace, ada.credentials, {
    url: receiver.url,
    resource: "team",
    teamId: eng.id,
  });
  expectProblem(refused, 404, "not-found");
  expect(refused.body).toMatchObject({ detail: teamRefusal });
});

test("team and workspace webhooks that an admin created through the API go on delivering after the admin left the team and was deactivated", async () => {
  const workspace = await setUpWorkspace();
  const { admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const eng = await createProject(workspace, owner, "ENG");
  const open = await createProject(workspace, owner, "OPEN");
  await publish(workspace, open.id);
  await setMember(workspace, "ENG", ada.id);
  const receivers = {
    team: await startReceiver(),
    workspace: await startReceiver(),
  };
  await created(workspace, ada.credentials, {
    url: receivers.team.url,
    resource: "team",
    teamId: eng.id,
    filter: { types: ["task.created"] },
  });
  await created(workspace, ada.credentials, {
    url: receivers.workspace.url,
    resource: "workspace",
    filter: { types: ["task.created"] },
  });
  await act(
    workspace,
    owner,
    "DELETE",
    `/api/v1/projects/ENG/members/${ada.id}`,
  );
  await act(workspace, owner, "PATCH", `/api/v1/users/${ada.id}`, {
    deactivated: true,
  });
  const from = await lastSeq(workspace);
  await newTask(workspace, owner, { projectId: eng.id, title: "Private" });
  await newTask(workspace, owner, { projectId: open.id, title: "Public" });
  await dispatchOnce(dispatcherFor(workspace));

  const titles = (receiver: typeof receivers.team) =>
    receiver.received
      .map(({ body }) => JSON.parse(body))
      .filter((event) => event.seq > from)
      .map((event) => event.data.object.title);
  expect(titles(receivers.team)).toEqual(["Private"]);
  expect(titles(receivers.workspace)).toEqual(["Public"]);
});

test("a team owner manages their own team's webhooks on every route by session and key, sees no other kind or team, and a member who owns no team gets an empty list", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin: owner } = workspace;
  const mia = await addUser(workspace, "mia");
  const leo = await addUser(workspace, "leo");
  const noah = await addUser(workspace, "noah");
  const eng = await createProject(workspace, mia.credentials, "ENG");
  const ops = await createProject(workspace, leo.credentials, "OPS");
  await setMember(workspace, "OPS", mia.id, "member", leo.credentials);
  await setMember(workspace, "ENG", noah.id, "member", mia.credentials);
  const coder = await addAgent(workspace, "coder");
  await setMember(workspace, "ENG", coder.id, "admin", mia.credentials);
  stubAccessDns();

  await act(workspace, owner, "POST", "/api/v1/teams/ENG/join");
  const ofEngByOwner = await created(workspace, owner, {
    resource: "team",
    teamId: eng.id,
  });
  const ofOps = await created(workspace, leo.credentials, {
    resource: "team",
    teamId: ops.id,
  });
  const ofWorkspace = await created(workspace, owner, {
    resource: "workspace",
  });
  const older = await addOlder(workspace, owner);
  const agentHookRes = await send(
    app,
    "PUT",
    `/api/v1/agents/${coder.id}/webhook`,
    { as: owner, body: validBodies.setAgentWebhook },
  );
  expect(agentHookRes.status).toBe(201);
  const agentHook = WebhookWithSecret.parse(agentHookRes.body);

  const miaKey = await personalToken(workspace, mia.credentials, [
    "read",
    "webhooks:manage",
  ]);
  for (const as of [mia.credentials, miaKey]) {
    const byMia = await created(workspace, as, {
      resource: "team",
      teamId: eng.id,
      filter: { types: ["task.*"] },
    });
    expect(byMia).toMatchObject({
      resource: "team",
      teamId: eng.id,
      ownerId: mia.id,
      filter: { types: ["task.*"], projectIds: [eng.id], involvesOwner: false },
    });
    expect(await listed(workspace, as)).toEqual(
      [ofEngByOwner.id, byMia.id].sort(),
    );
    expect(await answersOn(workspace, as, ofEngByOwner.id)).toEqual(managed);
    expect(await answersOn(workspace, as, byMia.id)).toEqual(managed);
    for (const other of [ofOps, ofWorkspace, older, agentHook]) {
      expect(await answersOn(workspace, as, other.id)).toEqual(unknown);
      expect(await remove(workspace, as, other.id)).toBe(404);
    }
    expectProblem(
      await create(workspace, as, { resource: "workspace" }),
      403,
      "forbidden",
    );
    expectProblem(
      await create(workspace, as, { resource: "team", teamId: ops.id }),
      403,
      "forbidden",
    );
    expect(await remove(workspace, as, byMia.id)).toBe(204);
  }

  const miaOnlyManage = await personalToken(workspace, mia.credentials, [
    "webhooks:manage",
  ]);
  expectProblem(
    await send(app, "GET", "/api/v1/webhooks", { as: miaOnlyManage }),
    403,
    "forbidden",
  );
  expect(await answersOn(workspace, miaOnlyManage, ofEngByOwner.id)).toEqual(
    refused,
  );
  expect(await remove(workspace, miaOnlyManage, ofEngByOwner.id)).toBe(403);
  for (const body of [
    { resource: "team", teamId: eng.id },
    { resource: "workspace" },
  ]) {
    expectProblem(
      await create(workspace, miaOnlyManage, body),
      403,
      "forbidden",
    );
  }

  const noahKey = await personalToken(workspace, noah.credentials, [
    "read",
    "webhooks:manage",
  ]);
  for (const as of [noah.credentials, noahKey]) {
    expect(await listed(workspace, as)).toEqual([]);
    for (const hook of [ofEngByOwner, ofOps, ofWorkspace, older, agentHook]) {
      expect(await answersOn(workspace, as, hook.id)).toEqual(unknown);
      expect(await remove(workspace, as, hook.id)).toBe(404);
    }
    expectProblem(
      await create(workspace, as, { resource: "team", teamId: eng.id }),
      403,
      "forbidden",
    );
    expectProblem(
      await create(workspace, as, { resource: "team", teamId: ops.id }),
      404,
      "not-found",
    );
    expectProblem(
      await create(workspace, as, { resource: "workspace" }),
      403,
      "forbidden",
    );
  }

  expect(await listed(workspace, leo.credentials)).toEqual([ofOps.id]);
  expect(await answersOn(workspace, leo.credentials, ofEngByOwner.id)).toEqual(
    unknown,
  );
  expect(await remove(workspace, leo.credentials, ofEngByOwner.id)).toBe(404);
  expectProblem(
    await create(workspace, leo.credentials, {
      resource: "team",
      teamId: eng.id,
    }),
    404,
    "not-found",
  );

  oauthRefused(
    await requestToken(workspace, coder, {
      grant_type: "client_credentials",
      scope: "read webhooks:manage",
    }),
    400,
    "invalid_scope",
  );
  const coderToken = await agentToken(workspace, coder);
  expectProblem(
    await send(app, "GET", "/api/v1/webhooks", { as: coderToken }),
    403,
    "forbidden",
  );
  expectProblem(
    await create(workspace, coderToken, { resource: "team", teamId: eng.id }),
    403,
    "forbidden",
  );
  expect(await answersOn(workspace, coderToken, ofEngByOwner.id)).toEqual(
    refused,
  );
  expect(await remove(workspace, coderToken, ofEngByOwner.id)).toBe(403);

  const mcpHeaders = { "Resolay-Client": "mcp" };
  expectProblem(
    await send(app, "GET", "/api/v1/webhooks", {
      as: miaKey,
      headers: mcpHeaders,
    }),
    403,
    "forbidden",
  );
  expectProblem(
    await send(app, "POST", "/api/v1/webhooks", {
      as: miaKey,
      headers: mcpHeaders,
      body: { url, resource: "team", teamId: eng.id },
    }),
    403,
    "forbidden",
  );
  expectProblem(
    await send(app, "GET", `/api/v1/webhooks/${ofEngByOwner.id}`, {
      as: miaKey,
      headers: mcpHeaders,
    }),
    403,
    "forbidden",
  );
}, 30_000);

test("a session that reads a public team without joining it is refused a webhook as forbidden, and for a private team as not found", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  const leo = await addUser(workspace, "leo");
  const open = await createProject(workspace, leo.credentials, "PUB");
  const closed = await createProject(workspace, leo.credentials, "SEC");
  await publish(workspace, open.id);
  stubAccessDns();

  for (const [team, status, problem] of [
    [open, 403, "forbidden"],
    [closed, 404, "not-found"],
  ] as const) {
    expectProblem(
      await create(workspace, mia.credentials, {
        resource: "team",
        teamId: team.id,
      }),
      status,
      problem,
    );
  }
});

test("a demoted admin's older webhook is hidden from them as a member, while their team webhook stays manageable if they own the team", async () => {
  const workspace = await setUpWorkspace();
  const { admin: owner } = workspace;
  const ada = await addUser(workspace, "ada", "admin");
  const eng = await createProject(workspace, ada.credentials, "ENG");
  stubAccessDns();
  const older = await addOlder(workspace, ada.credentials);
  const ofTeam = await created(workspace, ada.credentials, {
    resource: "team",
    teamId: eng.id,
  });
  const ofWorkspace = await created(workspace, ada.credentials, {
    resource: "workspace",
  });
  const adaKey = await personalToken(workspace, ada.credentials, [
    "read",
    "webhooks:manage",
    "admin",
  ]);
  await act(workspace, owner, "PATCH", `/api/v1/users/${ada.id}`, {
    workspaceRole: "member",
  });

  for (const as of [ada.credentials, adaKey]) {
    expect(await listed(workspace, as)).toEqual([ofTeam.id]);
    expect(await answersOn(workspace, as, ofTeam.id)).toEqual(managed);
    for (const hidden of [older, ofWorkspace]) {
      expect(await answersOn(workspace, as, hidden.id)).toEqual(unknown);
      expect(await remove(workspace, as, hidden.id)).toBe(404);
    }
    expectProblem(
      await create(workspace, as, { resource: "workspace" }),
      403,
      "forbidden",
    );
  }
});
