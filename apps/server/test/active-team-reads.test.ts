import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpError } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "@resolay/mcp";
import {
  Favorite,
  getTeamDeletionPreviewRoute,
  OAuthConsent,
  SavedView,
  TeamDeletionPreview,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { expect, onTestFinished, test } from "vitest";
import { z } from "zod";
import { database } from "../src/db/client.ts";
import { publicTeamIds, viewerOf } from "../src/events/viewer.ts";
import { stubAccessDns, validBodies } from "./access-contract.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { appFor, type Credentials, listen, send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  changeVisibility,
  createProject,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { consentRequest, registered } from "./oauth-flow.ts";
import { listed, outcomes, result } from "./outcome-fixtures.ts";
import { act, newTask, refused, statusIdOf } from "./task-fixtures.ts";

const decisions = {
  getProject: "read",
  getTeam: "read",
  getTeamDeletionPreview: "read",
  deleteTeam: "write",
  reorderTask: "write",
  listProjectMembers: "read",
  listTeamMembers: "read",
  listStatuses: "read",
  listTeamStatuses: "read",
  listProjectChatIntegrations: "read",
  listTeamChatIntegrations: "read",
  joinProject: "join",
  joinTeam: "join",
  updateProject: "step 4",
  updateTeam: "step 4",
  setProjectMember: "step 4",
  setTeamMember: "step 4",
  removeProjectMember: "step 4",
  removeTeamMember: "step 4",
  createStatus: "step 4",
  createTeamStatus: "step 4",
  createProjectChatIntegration: "step 4",
  createTeamChatIntegration: "step 4",
} as const;
type Operation = keyof typeof decisions;

function teamRoutes() {
  const { paths } = JSON.parse(
    readFileSync(
      new URL("../../../packages/schema/openapi.json", import.meta.url),
      "utf8",
    ),
  ) as { paths: Record<string, Record<string, { operationId: Operation }>> };
  const routes = Object.entries(paths)
    .filter(([path]) => /\{(?:key|projectId|teamId)\}/.test(path))
    .flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, { operationId }]) => ({
        path,
        method: method.toUpperCase(),
        operationId,
      })),
    );
  expect(
    routes.map(({ operationId }) => operationId).sort(),
    "Decide whether each team route reads active teams, joins them, or belongs to a later step.",
  ).toEqual(Object.keys(decisions).sort());
  return routes;
}

function hidden(workspace: Workspace, ids: string[], hide: boolean) {
  return workspace.pool.query(
    `UPDATE project SET deleted_at = CASE WHEN $2 THEN now() END,
      deletion_deadline = CASE WHEN $2 THEN now() + interval '720 hours' END
      WHERE id = ANY($1::uuid[])`,
    [ids, hide],
  );
}

test("team reads match an unknown team during deletion and match the original responses after restore", async () => {
  const w = await setUpWorkspace();
  const lead = await addUser(w, "lead");
  const member = await addUser(w, "member");
  const joined = await adminWhoIsNotAnOwner(w, "joined");
  const outsider = await adminWhoIsNotAnOwner(w, "outsider");
  const visitor = await addUser(w, "visitor");
  const bot = await addAgent(w, "agent");
  const team = await createProject(w, lead.credentials, "HID");
  const open = await createProject(w, lead.credentials, "OPEN");
  await changeVisibility(w, lead.credentials, open.key, "public");
  await joinAsOwner(w, team.key);
  for (const id of [member.id, joined.id, bot.id]) {
    await setMember(w, team.key, id);
  }
  const asAgent = await agentToken(w, bot);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMcpServer(
    createClient({ baseUrl: await listen(w.app), token: asAgent.secret }),
  );
  const mcp = new Client({ name: "test", version: "0.0.0" });
  onTestFinished(async () => {
    await mcp.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  const toolReads = (query: string) =>
    Promise.all(
      ["get_project", "get_team"].map((name) =>
        mcp.callTool({ name, arguments: { query } }),
      ),
    );
  const resourceRead = (key: string) =>
    mcp.readResource({ uri: `resolay://teams/${key}` }).then(
      ({ contents }) => contents,
      ({ code, message }: McpError) => ({ code, message }),
    );
  const resourceList = async () => {
    const { resources } = await mcp.listResources({ cursor: "teams." });
    return resources.map(({ uri }) => uri);
  };
  const paths = teamRoutes();
  const routes = paths.filter(
    ({ operationId }) => decisions[operationId] === "read",
  );
  const joins = paths.filter(
    ({ operationId }) => decisions[operationId] === "join",
  );
  const get = (as: Credentials, path: string) =>
    send(w.app, "GET", path, { as });
  const lostView = randomUUID();
  const createdView = await send(w.app, "POST", "/api/v1/views", {
    as: lead.credentials,
    body: { teamId: team.id, name: "Shared view", shared: true },
  });
  expect(createdView.status, createdView.text).toBe(201);
  const view = SavedView.parse(createdView.body);
  const task = await newTask(w, lead.credentials, {
    projectId: team.id,
    title: "Work",
    assigneeId: bot.id,
  });
  await act(w, lead.credentials, "POST", "/api/v1/view-preferences", {
    type: "user",
    viewType: "allTasks",
    project: team.key,
    preferences: { layout: "board" },
  });
  for (const [type, id] of [
    ["team", team.id],
    ["view", view.id],
    ["task", task.id],
  ]) {
    await act(w, lead.credentials, "POST", "/api/v1/favorites", { type, id });
  }
  expect(
    z
      .object({ data: z.array(Favorite) })
      .parse((await get(lead.credentials, "/api/v1/favorites")).body).data,
  ).toHaveLength(3);
  stubAccessDns();
  const createdWebhook = await send(w.app, "POST", "/api/v1/webhooks", {
    as: w.admin,
    body: {
      resource: "team",
      teamId: team.id,
      url: validBodies.setAgentWebhook.url,
    },
  });
  expect(createdWebhook.status, createdWebhook.text).toBe(201);
  const webhook = z.object({ id: z.uuid() }).parse(createdWebhook.body);
  const webhookPath = `/api/v1/webhooks/${webhook.id}`;
  const webhookBefore = await get(w.admin, webhookPath);

  const readers = [
    ["team owner", lead.credentials, team, true],
    ["member", member.credentials, team, true],
    ["workspace owner", w.admin, team, true],
    ["joined admin", joined.credentials, team, true],
    ["admin outside the team", outsider.credentials, team, false],
    ["visitor", visitor.credentials, open, true],
    ["agent", asAgent, team, true],
  ] as const;
  const toolsBefore = await toolReads(team.key);
  expect(toolsBefore.every((answer) => !answer.isError)).toBe(true);
  const toolsUnknown = await toolReads("GONE");
  expect(toolsUnknown.every((answer) => answer.isError)).toBe(true);
  const teamPath = `/api/v1/teams/${team.key}`;
  const resourceBefore = await resourceRead(team.key);
  expect(resourceBefore).toMatchObject([
    { text: (await get(asAgent, teamPath)).text },
  ]);
  const resourceUnknown = await resourceRead("GONE");
  expect(resourceUnknown).toMatchObject({ code: -32002 });
  const listedBefore = await resourceList();
  expect(listedBefore).toEqual([`resolay://teams/${team.key}`]);
  const readFor = async (as: Credentials, key: string, viewId: string) => {
    const previewPath = getTeamDeletionPreviewRoute.path.replace("{key}", key);
    const scoped = [
      ...routes.map(({ path }) => path.replace("{key}", key)),
      `/api/v1/labels?project=${key}`,
      `/api/v1/labels?team=${key}`,
      `/api/v1/label-groups?project=${key}`,
      `/api/v1/label-groups?team=${key}`,
      `/api/v1/templates?team=${key}`,
      `/api/v1/views?team=${key}`,
      `/api/v1/views/${viewId}`,
      `/api/v1/view-preferences?viewType=allTasks&project=${key}`,
      `/api/v1/view-preferences?viewType=allTasks&team=${key}`,
      `/api/v1/outcomes?team=${key}`,
    ];
    const entries = [];
    for (const path of scoped) {
      const { status, text, body } = await get(as, path);
      const answer =
        path === previewPath && status === 200
          ? JSON.stringify({ ...TeamDeletionPreview.parse(body), token: "" })
          : text;
      entries.push([status, answer]);
    }
    return entries;
  };
  const summaries = [
    "/api/v1/projects",
    "/api/v1/teams",
    "/api/v1/me",
    "/api/v1/views",
    "/api/v1/favorites",
    "/api/v1/agent-task-counts",
    "/api/v1/webhooks",
  ];
  const states = [];
  for (const [reader, as, target, sees] of readers) {
    const actualView = target === team ? view.id : lostView;
    const before = await readFor(as, target.key, actualView);
    expect(before.map(([status]) => status).slice(0, 2), reader).toEqual([
      sees ? 200 : 404,
      sees ? 200 : 404,
    ]);
    states.push({
      before,
      unknown: await readFor(as, "GONE", lostView),
      summaries: await Promise.all(
        summaries.map(async (path) => (await get(as, path)).text),
      ),
    });
  }
  const joinable = (as: Credentials) => get(as, "/api/v1/joinable-teams");
  const joinableBefore = await joinable(outsider.credentials);
  expect(joinableBefore.text).toContain(team.id);
  const ids = [team.id, open.id];
  await hidden(w, ids, true);
  refused(
    await send(w.app, "PATCH", `/api/v1/teams/${team.key}/task-order`, {
      as: lead.credentials,
      body: { taskId: task.id, before: null },
    }),
    "not-found",
  );
  expect(webhookBefore.status).toBe(200);
  refused(await get(w.admin, webhookPath), "not-found");
  expect((await get(w.admin, "/api/v1/agent-task-counts")).body).toEqual({
    open: 0,
    blocked: 0,
  });
  expect(await toolReads(team.key)).toEqual(toolsUnknown);
  expect(await resourceRead(team.key)).toEqual(resourceUnknown);
  expect(await resourceList()).toEqual([]);
  for (const [index, [reader, as, target]] of readers.entries()) {
    const state = states[index];
    if (!state) throw new Error("Missing original responses");
    expect(
      await readFor(as, target.key, target === team ? view.id : lostView),
      reader,
    ).toEqual(state.unknown);
    for (const path of summaries) {
      const response = await get(as, path);
      for (const id of ids)
        expect(response.text, `${reader} ${path}`).not.toContain(id);
    }
    for (const { method, path } of joins) {
      const unknown = await send(w.app, method, path.replace("{key}", "GONE"), {
        as,
      });
      const gone = await send(
        w.app,
        method,
        path.replace("{key}", target.key),
        { as },
      );
      expect([gone.status, gone.text], `${reader} ${path}`).toEqual([
        unknown.status,
        unknown.text,
      ]);
    }
  }
  expect((await joinable(outsider.credentials)).text).not.toContain(team.id);
  expect((await get(lead.credentials, "/api/v1/favorites")).body).toEqual({
    data: [],
  });
  refused(
    await send(w.app, "POST", "/api/v1/teams", {
      as: w.admin,
      body: { key: team.key, name: "Another team" },
    }),
    "project-key-taken",
  );
  await hidden(w, ids, false);
  expect((await get(w.admin, webhookPath)).text).toBe(webhookBefore.text);
  expect((await get(w.admin, "/api/v1/agent-task-counts")).body).toEqual({
    open: 1,
    blocked: 0,
  });
  expect(await toolReads(team.key)).toEqual(toolsBefore);
  expect(await resourceRead(team.key)).toEqual(resourceBefore);
  expect(await resourceList()).toEqual(listedBefore);
  expect((await joinable(outsider.credentials)).text).toBe(joinableBefore.text);
  for (const [index, [reader, as, target]] of readers.entries()) {
    const state = states[index];
    if (!state) throw new Error("Missing original responses");
    expect(
      await readFor(as, target.key, target === team ? view.id : lostView),
      reader,
    ).toEqual(state.before);
    expect(
      await Promise.all(
        summaries.map(async (path) => (await get(as, path)).text),
      ),
      reader,
    ).toEqual(state.summaries);
  }
}, 60_000);

test("a shared Project omits a deleted lead team and its progress until the team is restored", async () => {
  const w = await setUpWorkspace();
  const lead = await createProject(w, w.admin, "LEAD");
  const other = await createProject(w, w.admin, "OTHER");
  const api = outcomes(w, w.admin);
  const shared = result(
    await api.create({
      name: "Shared",
      leadTeamId: lead.id,
      teamIds: [other.id],
    }),
    201,
  );
  const allHidden = result(
    await api.create({ name: "Single team", leadTeamId: lead.id }),
    201,
  );
  await newTask(w, w.admin, {
    projectId: lead.id,
    outcomeId: shared.id,
    title: "Remaining",
  });
  await newTask(w, w.admin, {
    projectId: other.id,
    outcomeId: shared.id,
    title: "Completed",
    statusId: await statusIdOf(w, other.key, "completed"),
  });
  const before = await api.get(shared.id);
  expect(result(before)).toMatchObject({ leadTeamId: lead.id, progress: 0.5 });
  await hidden(w, [lead.id], true);
  const shown = result(await api.get(shared.id));
  expect(shown).toMatchObject({
    leadTeamId: null,
    progress: 1,
    taskCounts: { backlog: 0, completed: 1 },
  });
  expect(shown.teams.map(({ id }) => id)).toEqual([other.id]);
  expect(listed(await api.list()).data).toEqual([shown]);
  refused(await api.get(allHidden.id), "not-found");
  await hidden(w, [lead.id], false);
  expect((await api.get(shared.id)).text).toBe(before.text);
});

test("a retained private membership still controls agent credentials and is absent from consent", async () => {
  const w = await setUpWorkspace();
  const team = await createProject(w, w.admin, "PRIVATE");
  const joined = await adminWhoIsNotAnOwner(w, "joined");
  const outsider = await adminWhoIsNotAnOwner(w, "outsider");
  const bot = await addAgent(w, "agent");
  await setMember(w, team.key, bot.id);
  await setMember(w, team.key, joined.id);
  stubAccessDns();
  const path = `/api/v1/agents/${bot.id}/webhook`;
  await act(w, w.admin, "PUT", path, { url: validBodies.setAgentWebhook.url });
  const app = appFor(w, { oauthClientRegistration: true });
  const client = await registered(app);
  const offered = async (as: Credentials) => {
    const { request } = await consentRequest(app, as, client.client_id);
    const sent = await send(
      app,
      "GET",
      `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
      { as },
    );
    expect(sent.status).toBe(200);
    return OAuthConsent.parse(sent.body).agents;
  };
  const before = await offered(joined.credentials);
  expect(
    before?.find(({ id }) => id === bot.id)?.teams.map(({ id }) => id),
  ).toEqual([team.id]);
  await hidden(w, [team.id], true);
  refused(
    await send(w.app, "GET", path, { as: outsider.credentials }),
    "workspace-owner-required",
  );
  refused(
    await send(w.app, "POST", `/api/v1/agents/${bot.id}/rotate-secret`, {
      as: outsider.credentials,
    }),
    "workspace-owner-required",
  );
  expect(
    (await send(w.app, "GET", path, { as: joined.credentials })).status,
  ).toBe(200);
  expect(
    (await offered(joined.credentials))?.find(({ id }) => id === bot.id)?.teams,
  ).toEqual([]);
  expect(
    (await offered(outsider.credentials))?.some(({ id }) => id === bot.id),
  ).toBe(false);
  await hidden(w, [team.id], false);
  expect(await offered(joined.credentials)).toEqual(before);
});

test("event viewers omit deleted teams from their joined and public sets", async () => {
  const w = await setUpWorkspace();
  const publicTeam = await createProject(w, w.admin, "OPEN");
  const privateTeam = await createProject(w, w.admin, "PRIVATE");
  const member = await addUser(w, "member");
  await changeVisibility(w, w.admin, publicTeam.key, "public");
  await setMember(w, privateTeam.key, member.id);
  const db = database(w.pool);
  const sets = async () => viewerOf(db, member.id, await publicTeamIds(db));
  const before = await sets();
  expect(before.projectIds).toEqual(new Set([privateTeam.id]));
  expect(before.publicProjectIds).toEqual(new Set([publicTeam.id]));
  await hidden(w, [publicTeam.id, privateTeam.id], true);
  expect(await sets()).toMatchObject({
    projectIds: new Set(),
    publicProjectIds: new Set(),
  });
  await hidden(w, [publicTeam.id, privateTeam.id], false);
  expect(await sets()).toEqual(before);
});
