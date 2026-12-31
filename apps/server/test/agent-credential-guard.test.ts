import {
  Agent,
  AgentOAuthGrant,
  AgentToken,
  OAuthConsent,
  page,
  problemType,
  WebhookSubscription,
  WebhookWithSecret,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import pg from "pg";
import { expect, test } from "vitest";
import { stubAccessDns, validBodies } from "./access-contract.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { appFor, type Credentials, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  agentToken,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import {
  approvedCode,
  consentRequest,
  decide,
  registered,
} from "./oauth-flow.ts";

const moved = { url: "https://services.example.test/moved" };

function expectProblem(
  sent: Sent,
  status: number,
  type: Parameters<typeof problemType>[0],
) {
  expect([sent.status, sent.body]).toMatchObject([
    status,
    { type: problemType(type) },
  ]);
}

async function agentInAPrivateAndAPublicTeam() {
  const workspace = await setUpWorkspace();
  const { admin: owner, pool } = workspace;
  const app = appFor(workspace, { oauthClientRegistration: true });
  const olga = await addUser(workspace, "olga", "admin");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const coder = await addAgent(workspace, "coder");
  for (const key of ["ENG", "OPS"]) {
    await createProject(workspace, owner, key);
    await setMember(workspace, key, coder.id);
  }
  const setVisibility = (key: string, visibility: "private" | "public") =>
    pool.query("UPDATE project SET visibility = $2 WHERE key = $1", [
      key,
      visibility,
    ]);
  await setVisibility("OPS", "public");
  stubAccessDns();
  const onAgent = (
    as: Credentials,
    method: string,
    suffix: string,
    body?: unknown,
  ) => send(app, method, `/api/v1/agents/${coder.id}${suffix}`, { as, body });
  const set = await onAgent(owner, "PUT", "/webhook", {
    url: validBodies.setAgentWebhook.url,
  });
  expect(set.status).toBe(201);
  const grants = async () =>
    (await pool.query("SELECT count(*)::int AS count FROM oauth_grant")).rows[0]
      .count;
  return {
    workspace,
    app,
    owner,
    olga: olga.credentials,
    ada,
    coder,
    webhook: WebhookWithSecret.parse(set.body),
    onAgent,
    setVisibility,
    grants,
    join: (key: string) => setMember(workspace, key, ada.id),
  };
}

test("an admin who is not an owner reads and changes no secret and no webhook of an agent on /agents/{id} and restores no suspended agent while the agent is in a private team they have not joined, and still renames it, suspends it and ends its access", async () => {
  const { workspace, app, owner, olga, ada, coder, onAgent, ...team } =
    await agentInAPrivateAndAPublicTeam();
  const adaKey = await personalToken(workspace, ada.credentials, ["admin"]);
  await agentToken(workspace, coder);
  const client = await registered(app);
  await approvedCode(app, owner, client.client_id, {}, "full", coder.id);
  const secretCreatedAt = async () =>
    Agent.parse((await onAgent(owner, "GET", "")).body).clientSecretCreatedAt;
  const before = await secretCreatedAt();
  const refusedOnAll = async () => {
    for (const refused of [
      await onAgent(ada.credentials, "POST", "/rotate-secret"),
      await onAgent(ada.credentials, "GET", "/webhook"),
      await onAgent(ada.credentials, "PUT", "/webhook", moved),
      await onAgent(ada.credentials, "DELETE", "/webhook"),
      await onAgent(adaKey, "GET", "/webhook"),
      await onAgent(adaKey, "PUT", "/webhook", moved),
      await onAgent(adaKey, "DELETE", "/webhook"),
    ]) {
      expectProblem(refused, 403, "workspace-owner-required");
    }
    expect(await secretCreatedAt()).toBe(before);
    expect((await onAgent(owner, "GET", "/webhook")).body).toMatchObject({
      id: team.webhook.id,
      url: team.webhook.url,
    });
  };
  await refusedOnAll();

  const ownerKey = await personalToken(workspace, olga, ["admin"]);
  for (const as of [olga, ownerKey]) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      expectProblem(
        await onAgent(
          as,
          method,
          "/webhook",
          method === "PUT" ? moved : undefined,
        ),
        403,
        "forbidden",
      );
    }
  }
  expectProblem(
    await onAgent(olga, "POST", "/rotate-secret"),
    403,
    "forbidden",
  );
  const [token] = page(AgentToken).parse(
    (await onAgent(ada.credentials, "GET", "/tokens")).body,
  ).data;
  const [grant] = page(AgentOAuthGrant).parse(
    (await onAgent(ada.credentials, "GET", "/oauth-grants")).body,
  ).data;
  for (const [method, suffix, body, status] of [
    ["DELETE", `/tokens/${token?.id}`, undefined, 204],
    ["DELETE", `/oauth-grants/${grant?.id}`, undefined, 204],
    ["PATCH", "", { displayName: "Coder", deactivated: false }, 200],
    ["PATCH", "", { deactivated: true }, 200],
  ] as const) {
    const sent = await onAgent(ada.credentials, method, suffix, body);
    expect(sent.status, `${method} ${suffix}`).toBe(status);
  }

  const setSuspended = (as: Credentials, deactivated: boolean) =>
    onAgent(as, "PATCH", "", { deactivated });
  const suspended = async () =>
    Agent.parse((await onAgent(owner, "GET", "")).body).deactivatedAt !== null;
  const restoresNothing = async () => {
    for (const as of [ada.credentials, adaKey]) {
      expectProblem(
        await setSuspended(as, false),
        403,
        "workspace-owner-required",
      );
    }
    expect(await suspended()).toBe(true);
  };
  await restoresNothing();
  expectProblem(await setSuspended(olga, false), 403, "forbidden");
  expect(
    (await send(app, "POST", "/api/v1/teams/ENG/join", { as: olga })).status,
  ).toBe(204);
  expect((await setSuspended(olga, false)).status).toBe(200);
  expect((await setSuspended(owner, true)).status).toBe(200);
  await restoresNothing();

  await team.join("ENG");
  expect((await setSuspended(ada.credentials, false)).status).toBe(200);
  expect(await suspended()).toBe(false);
  for (const [as, method, suffix, body, status] of [
    [ada.credentials, "GET", "/webhook", undefined, 200],
    [adaKey, "PUT", "/webhook", moved, 200],
    [ada.credentials, "POST", "/rotate-secret", undefined, 200],
    [ada.credentials, "DELETE", "/webhook", undefined, 204],
    [adaKey, "PUT", "/webhook", moved, 201],
  ] as const) {
    const sent = await onAgent(as, method, suffix, body);
    expect(sent.status, `${method} ${suffix}`).toBe(status);
  }
  expect(await secretCreatedAt()).not.toBe(before);

  await team.setVisibility("OPS", "private");
  for (const refused of [
    await onAgent(ada.credentials, "POST", "/rotate-secret"),
    await onAgent(ada.credentials, "GET", "/webhook"),
    await onAgent(adaKey, "PUT", "/webhook", moved),
    await onAgent(adaKey, "DELETE", "/webhook"),
  ]) {
    expectProblem(refused, 403, "workspace-owner-required");
  }
  expect((await setSuspended(ada.credentials, true)).status).toBe(200);
  await restoresNothing();
  expectProblem(
    await onAgent(olga, "POST", "/rotate-secret"),
    403,
    "forbidden",
  );
  expect(
    (await send(app, "POST", "/api/v1/teams/OPS/join", { as: olga })).status,
  ).toBe(204);
  expect((await onAgent(olga, "POST", "/rotate-secret")).status).toBe(200);
}, 30_000);

test("owners and admins can connect apps as agents only after joining their private teams", async () => {
  const { workspace, app, olga, ada, coder, grants, ...team } =
    await agentInAPrivateAndAPublicTeam();
  await addAgent(workspace, "writer");
  await setMember(workspace, "OPS", (await addAgent(workspace, "tester")).id);
  const client = await registered(app);
  const offered = async (as: Credentials) => {
    const { request } = await consentRequest(app, as, client.client_id);
    const sent = await send(
      app,
      "GET",
      `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
      { as },
    );
    return OAuthConsent.parse(sent.body).agents?.map(({ handle }) => handle);
  };
  const answer = async () => {
    const { request } = await consentRequest(
      app,
      ada.credentials,
      client.client_id,
    );
    return decide(app, ada.credentials, {
      request,
      access: "full",
      decision: "approve-as-agent",
      agent: coder.id,
    });
  };

  expect(await offered(ada.credentials)).toEqual(["tester", "writer"]);
  expect(await offered(olga)).toEqual(["tester", "writer"]);
  const refused = await answer();
  expect(refused.status).toBe(403);
  expect(refused.headers.get("location")).toBeNull();
  const reason = await refused.text();
  expect(reason).toContain("a private team that you have not joined");
  expect(reason).not.toContain("ENG");
  expect(await grants()).toBe(0);

  expect(
    (await send(app, "POST", "/api/v1/teams/ENG/join", { as: olga })).status,
  ).toBe(204);
  expect(await offered(olga)).toEqual(["coder", "tester", "writer"]);
  await approvedCode(app, olga, client.client_id, {}, "full", coder.id);
  expect(await grants()).toBe(1);

  await team.join("ENG");
  expect(await offered(ada.credentials)).toEqual(["coder", "tester", "writer"]);
  expect((await answer()).status).toBe(302);
  expect(await grants()).toBe(2);

  await team.setVisibility("OPS", "private");
  expect(await offered(ada.credentials)).toEqual(["writer"]);
  expect((await answer()).status).toBe(403);
  expect(await grants()).toBe(2);
}, 30_000);

test("an admin who is not an owner manages an agent's webhook on /webhooks/{id} and sees it in the list only after joining every private team of the agent, and never with a key without admin", async () => {
  const { workspace, app, owner, ada, webhook, ...team } =
    await agentInAPrivateAndAPublicTeam();
  const scopes = ["read", "webhooks:manage"];
  const withoutAdmin = await personalToken(workspace, ada.credentials, scopes);
  const withAdmin = await personalToken(workspace, ada.credentials, [
    ...scopes,
    "admin",
  ]);
  const ownerWithoutAdmin = await personalToken(workspace, owner, scopes);
  const onWebhook = (
    as: Credentials,
    method: string,
    suffix = "",
    body?: unknown,
  ) =>
    send(app, method, `/api/v1/webhooks/${webhook.id}${suffix}`, { as, body });
  const listed = async (as: Credentials) => {
    const sent = await send(app, "GET", "/api/v1/webhooks", { as });
    expect(sent.status).toBe(200);
    return page(WebhookSubscription)
      .parse(sent.body)
      .data.map(({ id }) => id);
  };
  const hiddenFrom = async (as: Credentials) => {
    for (const refused of [
      await onWebhook(as, "GET"),
      await onWebhook(as, "PATCH", "", moved),
      await onWebhook(as, "PATCH", "", { disabledReason: "paused" }),
      await onWebhook(as, "POST", "/rotate-secret"),
      await onWebhook(as, "GET", "/deliveries"),
      await onWebhook(as, "POST", "/replay", { fromSeq: 1 }),
      await onWebhook(as, "POST", "/ping"),
      await onWebhook(as, "DELETE"),
    ]) {
      expectProblem(refused, 404, "not-found");
    }
    expect(await listed(as)).toEqual([]);
    expect((await onWebhook(owner, "GET")).body).toMatchObject({
      url: webhook.url,
      disabledReason: null,
    });
  };

  for (const as of [ada.credentials, withAdmin]) {
    await hiddenFrom(as);
  }
  await hiddenFrom(ownerWithoutAdmin);

  await team.join("ENG");
  for (const as of [ada.credentials, withAdmin]) {
    expect(await listed(as)).toEqual([webhook.id]);
    for (const [method, suffix, body, status] of [
      ["GET", "", undefined, 200],
      ["PATCH", "", { description: "Renamed" }, 200],
      ["GET", "/deliveries", undefined, 200],
      ["POST", "/replay", { fromSeq: 1 }, 202],
      ["POST", "/ping", undefined, 202],
    ] as const) {
      const sent = await onWebhook(as, method, suffix, body);
      expect(sent.status, `${method} ${suffix}`).toBe(status);
    }
  }

  await hiddenFrom(withoutAdmin);

  await team.setVisibility("OPS", "private");
  for (const as of [ada.credentials, withAdmin]) {
    await hiddenFrom(as);
  }

  await team.join("OPS");
  for (const [method, suffix, body, status] of [
    ["PATCH", "", moved, 200],
    ["POST", "/rotate-secret", undefined, 200],
    ["DELETE", "", undefined, 204],
  ] as const) {
    const sent = await onWebhook(withAdmin, method, suffix, body);
    expect(sent.status, `${method} ${suffix}`).toBe(status);
  }
}, 30_000);

test.each([
  [
    "a team of the agent that is becoming private",
    sql`UPDATE project SET visibility = 'private' WHERE id IN (SELECT id FROM project WHERE key = 'OPS' FOR UPDATE)`,
  ],
  [
    "the removal of the caller from a private team of the agent",
    sql`DELETE FROM project_member USING actor, project WHERE actor.id = actor_id AND actor.handle = 'ada' AND project.id = project_id AND project.key = 'ENG'`,
  ],
])(
  "a change to an agent's secret, webhook or app connections and the restoring of the agent wait for %s, and are then refused",
  async (_name, change) => {
    const { workspace, app, owner, ada, coder, webhook, onAgent, ...team } =
      await agentInAPrivateAndAPublicTeam();
    await team.join("ENG");
    const client = await registered(app);
    const duringChange = <Result>(request: () => Promise<Result>) =>
      requestDuringChange(workspace, {
        lock: (tx) => tx.execute(change),
        request,
      }).finally(async () => {
        await team.setVisibility("OPS", "public");
        await team.join("ENG");
      });
    for (const [method, suffix, body] of [
      ["POST", "/rotate-secret", undefined],
      ["PUT", "/webhook", moved],
      ["DELETE", "/webhook", undefined],
    ] as const) {
      const sent = await duringChange(() =>
        onAgent(ada.credentials, method, suffix, body),
      );
      expect([sent.status, sent.body], `${method} ${suffix}`).toMatchObject([
        403,
        { type: problemType("workspace-owner-required") },
      ]);
    }
    for (const [method, suffix, body] of [
      ["PATCH", "", moved],
      ["POST", "/rotate-secret", undefined],
      ["POST", "/replay", { fromSeq: 1 }],
      ["POST", "/ping", undefined],
      ["DELETE", "", undefined],
    ] as const) {
      const sent = await duringChange(() =>
        send(app, method, `/api/v1/webhooks/${webhook.id}${suffix}`, {
          as: ada.credentials,
          body,
        }),
      );
      expect([sent.status, sent.body], `${method} ${suffix}`).toMatchObject([
        404,
        { type: problemType("not-found") },
      ]);
    }
    const { request } = await consentRequest(
      app,
      ada.credentials,
      client.client_id,
    );
    const answer = await duringChange(async () =>
      decide(app, ada.credentials, {
        request,
        access: "full",
        decision: "approve-as-agent",
        agent: coder.id,
      }),
    );
    expect(answer.status).toBe(403);
    expect(await team.grants()).toBe(0);
    const suspend = await onAgent(owner, "PATCH", "", { deactivated: true });
    const restore = await duringChange(() =>
      onAgent(ada.credentials, "PATCH", "", { deactivated: false }),
    );
    expect([suspend.status, restore.status, restore.body]).toMatchObject([
      200,
      403,
      { type: problemType("workspace-owner-required") },
    ]);
    expect((await onAgent(owner, "GET", "")).body).toMatchObject({
      deactivatedAt: expect.any(String),
    });
    expect((await onAgent(owner, "GET", "/webhook")).body).toMatchObject({
      id: webhook.id,
      url: webhook.url,
    });
  },
  30_000,
);

test("becoming a workspace owner while a change waits does not grant access to agent credentials", async () => {
  const { workspace, app, owner, ada, webhook, onAgent } =
    await agentInAPrivateAndAPublicTeam();
  const whileBecomingOwner = (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Sent> =>
    requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET owner = true WHERE actor_id = ${ada.id}`,
        ),
      request: () =>
        send(app, method, `/api/v1/${path}`, { as: ada.credentials, body }),
    }).finally(() =>
      workspace.pool.query(
        "UPDATE app_user SET owner = false WHERE actor_id = $1",
        [ada.id],
      ),
    );
  const byId = `webhooks/${webhook.id}`;
  const ofAgent = `agents/${webhook.ownerId}`;
  for (const [method, path, body, status] of [
    ["PATCH", byId, moved, 404],
    ["POST", `${byId}/rotate-secret`, undefined, 404],
    ["POST", `${byId}/replay`, { fromSeq: 1 }, 404],
    ["POST", `${byId}/ping`, undefined, 404],
    ["DELETE", byId, undefined, 404],
    ["PUT", `${ofAgent}/webhook`, moved, 403],
    ["POST", `${ofAgent}/rotate-secret`, undefined, 403],
    ["DELETE", `${ofAgent}/webhook`, undefined, 403],
  ] as const) {
    const refused = await send(app, method, `/api/v1/${path}`, {
      as: ada.credentials,
      body,
    });
    expect(refused.status, `${method} ${path}`).toBeGreaterThanOrEqual(403);
    const sent = await whileBecomingOwner(method, path, body);
    expect(sent.status, `${method} ${path}`).toBe(status);
  }
  const suspend = await onAgent(owner, "PATCH", "", { deactivated: true });
  const restore = await whileBecomingOwner("PATCH", ofAgent, {
    deactivated: false,
  });
  expect([suspend.status, restore.status, restore.body]).toMatchObject([
    200,
    403,
    { type: problemType("forbidden") },
  ]);
}, 30_000);

test("a workspace owner's change to an agent's webhook waits for the agent's teams and a member is refused immediately", async () => {
  const { workspace, app, owner, webhook } =
    await agentInAPrivateAndAPublicTeam();
  const mia = await addUser(workspace, "mia", "member");
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM project FOR UPDATE");
  for (const [as, status] of [
    [mia.credentials, 404],
    [owner, "waits for the teams"],
  ] as const) {
    const pending = send(app, "PATCH", `/api/v1/webhooks/${webhook.id}`, {
      as,
      body: { description: "Renamed" },
    });
    settledBeforeTeardown(pending);
    const waiting = untilWaitingOnALock(workspace, {
      waiters: [pending],
      blockedBy: gate.pid,
    }).then(() => ({ status: "waits for the teams" }));
    expect((await Promise.race([pending, waiting])).status).toBe(status);
  }
}, 30_000);

test.each([
  ["a change to its webhook", 200],
  ["the approval of an app connection as the agent", 302],
  ["the deletion of its webhook", 204],
])(
  "adding an agent to a team waits for %s",
  async (_name, status) => {
    const { workspace, app, owner, ada, coder, webhook, onAgent, ...team } =
      await agentInAPrivateAndAPublicTeam();
    await team.join("ENG");
    await createProject(workspace, owner, "LAB");
    const client = await registered(app);
    const { request } = await consentRequest(
      app,
      ada.credentials,
      client.client_id,
    );
    const change = async (): Promise<{ status: number }> => {
      if (status === 204) return onAgent(ada.credentials, "DELETE", "/webhook");
      if (status === 200)
        return send(app, "PATCH", `/api/v1/webhooks/${webhook.id}`, {
          as: ada.credentials,
          body: { description: "Renamed" },
        });
      return decide(app, ada.credentials, {
        request,
        access: "full",
        decision: "approve-as-agent",
        agent: coder.id,
      });
    };
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM project WHERE key = 'ENG' FOR UPDATE");
    const [changed, added] = await runInLockOrder(workspace, gate, change, () =>
      send(app, "PUT", `/api/v1/teams/LAB/members/${coder.id}`, {
        as: owner,
        body: { role: "member" },
      }),
    );
    expect([changed.status, added.status]).toEqual([status, 201]);
  },
  30_000,
);

test("an admin who joins a private team of the agent after their memberships were held gets not-found on its webhook", async () => {
  const { workspace, app, ada, webhook, ...team } =
    await agentInAPrivateAndAPublicTeam();
  const decision = holdQuery(
    workspace,
    (text) => text.endsWith(" as held"),
    pg.Client.prototype,
  );
  const pending = send(app, "PATCH", `/api/v1/webhooks/${webhook.id}`, {
    as: ada.credentials,
    body: { description: "Renamed" },
  });
  settledBeforeTeardown(pending);
  await decision.queried;
  await team.join("ENG");
  decision.resume();
  expectProblem(await pending, 404, "not-found");
}, 30_000);

test("an admin's membership in a public team of the agent does not hold up their request on its webhook", async () => {
  const { workspace, app, ada, webhook, ...team } =
    await agentInAPrivateAndAPublicTeam();
  await team.join("OPS");
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM project_member FOR UPDATE");
  const pending = send(app, "PATCH", `/api/v1/webhooks/${webhook.id}`, {
    as: ada.credentials,
    body: { description: "Renamed" },
  });
  settledBeforeTeardown(pending);
  const waiting = untilWaitingOnALock(workspace, {
    waiters: [pending],
    blockedBy: gate.pid,
  }).then(() => ({ status: "waits for the membership" }));
  expect((await Promise.race([pending, waiting])).status).toBe(404);
}, 30_000);
