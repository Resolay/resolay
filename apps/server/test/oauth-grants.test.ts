import { OAuthConsent, OAuthGrant } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { describe, expect, test, vi } from "vitest";
import { openConsent } from "../src/auth/oauth/authorization.ts";
import {
  applyRefresh,
  endGrant,
  type IssuedPair,
  issueCode,
  type LockedRefresh,
  lockCodeGrant,
  lockGrant,
  lockGrantOfToken,
  lockRefresh,
  pruneOAuthSignIn,
  spendCode,
} from "../src/auth/oauth/grants.ts";
import { sha256 } from "../src/auth/secrets.ts";
import { database, one, type Transaction } from "../src/db/client.ts";
import { deactivateActor } from "../src/db/deactivation.ts";
import { runAdminCommand } from "./admin-run.ts";
import {
  appFor,
  type Credentials,
  publicUrl,
  secretKey,
  send,
  sendForm,
  type TestApp,
} from "./client.ts";
import { requestDuringChange, waitersOnLocks } from "./during-lock.ts";
import {
  addAgentCreatedBy,
  adminId,
  agentToken,
  basicAuthorization,
  createProject,
  oauthRefused,
  oauthToken,
  personalToken,
  requestToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { trustLoopbackCertificate } from "./loopback-tls.ts";
import { postMcp, toolCall, whoamiOver } from "./mcp-client.ts";
import {
  approvedCode,
  consentRequest,
  decide,
  exchange,
  issued,
  locationOf,
  redirectUri,
  refresh,
  registered,
  signedIn,
} from "./oauth-flow.ts";
import { startReceiver } from "./receiver.ts";
import { person, refused } from "./task-fixtures.ts";

const grantsPath = "/api/v1/me/oauth-grants";

async function team() {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  const app = appFor(workspace, { oauthClientRegistration: true });
  return { workspace, app, mia, coder };
}

async function rawGrantsOf(app: TestApp, as: Credentials): Promise<unknown> {
  const sent = await send(app, "GET", grantsPath, { as });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return sent.body;
}

async function grantsOf(app: TestApp, as: Credentials): Promise<OAuthGrant[]> {
  const listed = (await rawGrantsOf(app, as)) as { data: unknown };
  return OAuthGrant.array().parse(listed.data);
}

function bearerOf({ access_token }: { access_token: string }): Credentials {
  return { kind: "token", secret: access_token };
}

function revoke(
  app: TestApp,
  as: Credentials,
  id: string,
  origin: string | null = publicUrl.origin,
) {
  return send(app, "DELETE", `${grantsPath}/${id}`, { as, origin });
}

function revokeOfAgent(
  app: TestApp,
  as: Credentials,
  agentId: string,
  grantId: string,
) {
  return send(
    app,
    "DELETE",
    `/api/v1/agents/${agentId}/oauth-grants/${grantId}`,
    {
      as,
      peer: adminClient.ip,
      headers: { "user-agent": adminClient.user_agent },
    },
  );
}

async function auditLog(workspace: Pick<Workspace, "pool">) {
  const { rows } = await workspace.pool.query(
    "SELECT * FROM auth_audit ORDER BY id",
  );
  return rows;
}

async function oauthRevokes(workspace: Pick<Workspace, "pool">) {
  const { rows } = await workspace.pool.query(
    "SELECT actor_id, user_id, detail FROM auth_audit WHERE action = 'oauthRevoke' ORDER BY id",
  );
  return rows;
}

const adminClient = { ip: "192.0.2.7", user_agent: "admin-browser/1.0" };

async function change(workspace: Workspace, path: string, body: object) {
  const sent = await send(workspace.app, "PATCH", `/api/v1/${path}`, {
    as: workspace.admin,
    body,
    peer: adminClient.ip,
    headers: { "user-agent": adminClient.user_agent },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
}

async function agentTeam() {
  const { workspace, app, mia, coder } = await team();
  await change(workspace, `users/${mia.id}`, { role: "admin" });
  const client = await registered(app);
  const approvedFor = async (as: Credentials) => {
    const approved = await approvedCode(
      app,
      as,
      client.client_id,
      {},
      "full",
      coder.id,
    );
    const { rows } = await workspace.pool.query<{ id: string }>(
      "SELECT grant_id AS id FROM oauth_code WHERE code_hash = $1",
      [sha256(approved.code)],
    );
    return { ...approved, grantId: one(rows).id };
  };
  const connect = async (as: Credentials) => {
    const { code, verifier, grantId } = await approvedFor(as);
    const pair = issued(await exchange(app, client.client_id, code, verifier));
    return { ...pair, grantId };
  };
  return { workspace, app, mia, coder, client, approvedFor, connect };
}

type AgentTeam = Awaited<ReturnType<typeof agentTeam>>;
type Connected = Awaited<ReturnType<AgentTeam["connect"]>>;

async function grantRows({ pool }: Pick<Workspace, "pool">) {
  const { rows } = await pool.query(
    "SELECT (SELECT count(*) FROM oauth_grant)::int AS grants, (SELECT count(*) FROM api_token WHERE grant_id IS NOT NULL)::int AS tokens",
  );
  return rows[0];
}

const changes = [
  {
    change: "a deactivation of the agent",
    reason: "agent-deactivated",
    status: 403,
    apply: ({ workspace, coder }: AgentTeam) =>
      change(workspace, `agents/${coder.id}`, { deactivated: true }),
  },
  {
    change: "a deactivation of the approver",
    reason: "approver-deactivated",
    status: 401,
    apply: ({ workspace, mia }: AgentTeam) =>
      change(workspace, `users/${mia.id}`, { deactivated: true }),
  },
  {
    change: "the approver's loss of the admin role",
    reason: "approver-lost-admin",
    status: 403,
    apply: ({ workspace, mia }: AgentTeam) =>
      change(workspace, `users/${mia.id}`, { role: "member" }),
  },
];

describe("a person's authorized applications", () => {
  test("Revoke access ends the grant: its access and refresh tokens stop working, it leaves the list, and oauthRevoke records the client ID and the scopes", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const [grant] = await grantsOf(app, mia.credentials);
    if (grant === undefined) throw new Error("The approval is listed");

    expect((await revoke(app, mia.credentials, grant.id)).status).toBe(204);

    expect((await whoamiOver(app, "/mcp", bearerOf(tokens))).status).toBe(401);
    oauthRefused(
      await refresh(app, client.client_id, tokens.refresh_token),
      400,
      "invalid_grant",
    );
    expect(await grantsOf(app, mia.credentials)).toEqual([]);
    expect(await oauthRevokes(workspace)).toEqual([
      {
        actor_id: mia.id,
        user_id: mia.id,
        detail: { clientId: client.client_id, scopes: ["read", "write"] },
      },
    ]);
    refused(await revoke(app, mia.credentials, grant.id), "not-found");
  });

  test("revoking one grant with Revoke access disables both of its tokens and leaves the same client's grant from another device working", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const laptop = await signedIn(app, mia.credentials, client.client_id);
    const [laptopGrant] = await grantsOf(app, mia.credentials);
    if (laptopGrant === undefined) throw new Error("The approval is listed");
    const phone = await signedIn(app, mia.credentials, client.client_id);
    const phoneGrant = (await grantsOf(app, mia.credentials)).find(
      (grant) => grant.id !== laptopGrant.id,
    );
    if (phoneGrant === undefined) throw new Error("Each approval is listed");

    expect((await revoke(app, mia.credentials, laptopGrant.id)).status).toBe(
      204,
    );

    expect((await whoamiOver(app, "/mcp", bearerOf(laptop))).status).toBe(401);
    oauthRefused(
      await refresh(app, client.client_id, laptop.refresh_token),
      400,
      "invalid_grant",
    );
    expect(await whoamiOver(app, "/mcp", bearerOf(phone))).toMatchObject({
      status: 200,
      id: mia.id,
    });
    const refreshed = issued(
      await refresh(app, client.client_id, phone.refresh_token),
    );
    expect(await whoamiOver(app, "/mcp", bearerOf(refreshed))).toMatchObject({
      status: 200,
      id: mia.id,
    });
    expect(
      (await grantsOf(app, mia.credentials)).map((grant) => grant.id),
    ).toEqual([phoneGrant.id]);
    expect(await oauthRevokes(workspace)).toHaveLength(1);
  });

  test("Revoke access that arrives while a refresh holds the grant waits for the refresh to commit, then answers 204 and ends the grant with the pair that refresh issued", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const [grant] = await grantsOf(app, mia.credentials);
    if (grant === undefined) throw new Error("The approval is listed");
    let locked: LockedRefresh | null = null;
    let pair: IssuedPair | undefined;

    const revoked = await requestDuringChange(workspace, {
      lock: async (tx) => {
        locked = await lockRefresh(tx, tokens.refresh_token);
      },
      request: () => revoke(app, mia.credentials, grant.id),
      beforeCommit: async (tx) => {
        if (!locked) throw new Error("The refresh token is gone");
        pair = await applyRefresh(tx, locked, { kind: "rotate" }, "full");
      },
    });

    if (!pair) throw new Error("The refresh issued no pair");
    expect(revoked.status).toBe(204);
    const refreshed = { kind: "token", secret: pair.accessToken } as const;
    expect((await whoamiOver(app, "/mcp", refreshed)).status).toBe(401);
    oauthRefused(
      await refresh(app, client.client_id, pair.refreshToken),
      400,
      "invalid_grant",
    );
    expect(await grantsOf(app, mia.credentials)).toEqual([]);
    expect(await oauthRevokes(workspace)).toHaveLength(1);
  });

  test("Revoke access that arrives while the client's revoke holds the grant answers 404 once that revoke ends the grant, and oauthRevoke is recorded once", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const [grant] = await grantsOf(app, mia.credentials);
    if (grant === undefined) throw new Error("The approval is listed");

    const revoked = await requestDuringChange(workspace, {
      lock: async (tx) => {
        const held = await lockGrantOfToken(tx, tokens.refresh_token);
        if (!held) throw new Error("The grant is gone");
        await endGrant(tx, held, { by: null });
      },
      request: () => revoke(app, mia.credentials, grant.id),
    });

    refused(revoked, "not-found");
    expect(await grantsOf(app, mia.credentials)).toEqual([]);
    expect(await oauthRevokes(workspace)).toHaveLength(1);
  });

  test("Revoke access sent with the session cookie and a foreign Origin, or with no Origin, answers 403 origin-mismatch, and the grant keeps working with the audit log unchanged", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const [grant] = await grantsOf(app, mia.credentials);
    if (grant === undefined) throw new Error("The approval is listed");
    const logged = await auditLog(workspace);

    for (const origin of ["https://other.example.test", null]) {
      refused(
        await revoke(app, mia.credentials, grant.id, origin),
        "origin-mismatch",
      );
    }

    expect(await auditLog(workspace)).toEqual(logged);
    expect(await grantsOf(app, mia.credentials)).toEqual([grant]);
    expect(await whoamiOver(app, "/mcp", bearerOf(tokens))).toMatchObject({
      status: 200,
      id: mia.id,
    });
    issued(await refresh(app, client.client_id, tokens.refresh_token));
  });

  test("Revoke access before the client exchanges its code ends the grant: the exchange gets invalid_grant and the grant stays gone", async () => {
    const { app, mia } = await team();
    const client = await registered(app);
    const { code, verifier } = await approvedCode(
      app,
      mia.credentials,
      client.client_id,
    );
    const [grant] = await grantsOf(app, mia.credentials);
    if (grant === undefined) throw new Error("The approval is listed");

    expect((await revoke(app, mia.credentials, grant.id)).status).toBe(204);

    oauthRefused(
      await exchange(app, client.client_id, code, verifier),
      400,
      "invalid_grant",
    );
    expect(await grantsOf(app, mia.credentials)).toEqual([]);
  });

  test("lists each grant newest first in exactly id, client, actingAs, resource, scopes, createdAt, and lastUsedAt: a public metadata document client by its host, a confidential registered client with host null, and lastUsedAt once a token was used", async () => {
    const { app, mia } = await team();
    const confidential = await registered(app, "client_secret_post");
    const { code, verifier } = await approvedCode(
      app,
      mia.credentials,
      confidential.client_id,
    );
    const confidentialTokens = issued(
      await exchange(app, confidential.client_id, code, verifier, {
        client_secret: confidential.client_secret ?? "",
      }),
    );
    const document = await startReceiver(trustLoopbackCertificate());
    document.respondWith([
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "max-age=3600",
        },
        body: JSON.stringify({
          client_id: document.url,
          client_name: "Test client",
          redirect_uris: [redirectUri],
        }),
      },
    ]);
    await signedIn(
      app,
      mia.credentials,
      document.url,
      { resource: `${publicUrl.origin}/mcp/readonly` },
      "read",
    );

    const listed = (confidentialLastUsedAt: unknown) => ({
      data: [
        {
          id: expect.any(String),
          client: {
            id: document.url,
            name: "Test client",
            host: new URL(document.url).host,
            registeredByAdmin: false,
          },
          resource: "/mcp/readonly",
          clientAllowed: true,
          actingAs: null,
          scopes: ["read"],
          createdAt: expect.any(String),
          lastUsedAt: null,
        },
        {
          id: expect.any(String),
          client: {
            id: confidential.client_id,
            name: "Test client",
            host: null,
            registeredByAdmin: false,
          },
          resource: "/mcp",
          clientAllowed: true,
          actingAs: null,
          scopes: ["read", "write"],
          createdAt: expect.any(String),
          lastUsedAt: confidentialLastUsedAt,
        },
      ],
    });
    expect(await rawGrantsOf(app, mia.credentials)).toStrictEqual(listed(null));

    const before = Date.now() - 60_000;
    expect(
      (await whoamiOver(app, "/mcp", bearerOf(confidentialTokens))).status,
    ).toBe(200);
    expect(await rawGrantsOf(app, mia.credentials)).toStrictEqual(
      listed(expect.any(String)),
    );
    const [, confidentialGrant] = await grantsOf(app, mia.credentials);
    expect(
      Date.parse(confidentialGrant?.lastUsedAt ?? ""),
    ).toBeGreaterThanOrEqual(before);
  });

  test("a refresh that narrows a grant to read deletes the grant's earlier access tokens that can write: the earlier full access token gets 401 on /mcp, the list shows read only, and the new read token works", async () => {
    const { app, mia } = await team();
    const client = await registered(app);
    const full = await signedIn(app, mia.credentials, client.client_id);
    expect((await whoamiOver(app, "/mcp", bearerOf(full))).status).toBe(200);

    const narrowed = issued(
      await refresh(app, client.client_id, full.refresh_token, {
        scope: "read",
      }),
    );

    expect(narrowed.scope).toBe("read");
    expect((await whoamiOver(app, "/mcp", bearerOf(full))).status).toBe(401);
    expect(
      (await grantsOf(app, mia.credentials)).map((grant) => grant.scopes),
    ).toEqual([["read"]]);
    expect(await whoamiOver(app, "/mcp", bearerOf(narrowed))).toMatchObject({
      status: 200,
      id: mia.id,
    });
  });

  test("an OAuth access token acts only with the scopes its grant still holds: a write-capable token left live on a grant already narrowed to read reads over /mcp, and a write tool gets 403 insufficient_scope and creates nothing", async () => {
    const { workspace, app, mia } = await team();
    const project = await createProject(workspace, workspace.admin, "ENG");
    const client = await registered(app);
    const full = await signedIn(app, mia.credentials, client.client_id);
    await workspace.pool.query("UPDATE oauth_grant SET scopes = '{read}'");

    expect(await whoamiOver(app, "/mcp", bearerOf(full))).toMatchObject({
      status: 200,
      id: mia.id,
    });
    const write = await postMcp(
      app,
      "/mcp",
      bearerOf(full),
      toolCall("save_task", { projectId: project.id, title: "Parse" }),
    );
    expect(write.status).toBe(403);
    expect(write.headers.get("www-authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="read write", resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource/mcp"`,
    );
    const tasks = await send(app, "GET", "/api/v1/tasks", {
      as: workspace.admin,
    });
    expect((tasks.body as { data: unknown[] }).data).toEqual([]);
  });

  test("lastUsedAt never moves backward: a refresh repeated within 30 minutes deletes the successor pair whose access token was used, and the grant keeps that use as its lastUsedAt", async () => {
    const { app, mia } = await team();
    const client = await registered(app);
    const first = await signedIn(app, mia.credentials, client.client_id);
    const successor = issued(
      await refresh(app, client.client_id, first.refresh_token),
    );
    expect((await whoamiOver(app, "/mcp", bearerOf(successor))).status).toBe(
      200,
    );
    const [used] = await grantsOf(app, mia.credentials);
    expect(used?.lastUsedAt).toEqual(expect.any(String));

    issued(await refresh(app, client.client_id, first.refresh_token));

    expect((await whoamiOver(app, "/mcp", bearerOf(successor))).status).toBe(
      401,
    );
    expect(
      (await grantsOf(app, mia.credentials)).map((grant) => grant.lastUsedAt),
    ).toEqual([used?.lastUsedAt]);
  });

  test("a grant with no unexpired code or refresh token, which pruning deletes, is not listed, and DELETE answers 404 for it", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    await signedIn(app, mia.credentials, client.client_id);
    const [grant] = await grantsOf(app, mia.credentials);
    if (grant === undefined) throw new Error("The approval is listed");
    await workspace.pool.query(
      "UPDATE oauth_refresh_token SET expires_at = now() - interval '1 second'",
    );
    expect(await grantsOf(app, mia.credentials)).toEqual([]);
    refused(await revoke(app, mia.credentials, grant.id), "not-found");
  });

  test("a refresh that starts just before its refresh and access tokens expire succeeds while the cleanup of expired rows runs after that expiry, and the cleanup deletes another grant that expired at the same time", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    await signedIn(app, mia.credentials, client.client_id);
    const [idle, refreshed] = await grantsOf(app, mia.credentials);
    if (idle === undefined || refreshed === undefined) {
      throw new Error("Both approvals are listed");
    }
    await workspace.pool.query(
      `WITH soon AS (SELECT clock_timestamp() + interval '3 seconds' AS at),
        access AS (UPDATE api_token SET expires_at = soon.at FROM soon WHERE grant_id IS NOT NULL)
        UPDATE oauth_refresh_token SET expires_at = soon.at FROM soon`,
    );

    await workspace.pool.query(
      `CREATE FUNCTION wait_to_issue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(1); RETURN NEW; END $$;
        CREATE TRIGGER wait_to_issue BEFORE INSERT ON api_token FOR EACH ROW EXECUTE FUNCTION wait_to_issue()`,
    );

    const answer = await requestDuringChange(workspace, {
      lock: (tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(1)`),
      request: () => refresh(app, client.client_id, tokens.refresh_token),
      beforeCommit: async () => {
        await vi.waitFor(
          async () => {
            const { rows } = await workspace.pool.query(
              "SELECT bool_and(expires_at <= clock_timestamp()) AS expired FROM oauth_refresh_token",
            );
            expect(rows[0].expired).toBe(true);
          },
          { timeout: 10_000 },
        );
        await pruneOAuthSignIn(database(workspace.pool));
      },
    });

    const next = issued(answer);
    expect((await whoamiOver(app, "/mcp", bearerOf(next))).status).toBe(200);
    expect((await whoamiOver(app, "/mcp", bearerOf(tokens))).status).toBe(401);
    expect(
      (await grantsOf(app, mia.credentials)).map((grant) => grant.id),
    ).toEqual([refreshed.id]);
    expect(await grantRows(workspace)).toEqual({ grants: 1, tokens: 2 });
  }, 15_000);

  test("an admin cannot see or revoke another person's grants: the admin's list holds only the admin's own, and DELETE answers 404 and leaves the grant working", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    await signedIn(app, workspace.admin, client.client_id);
    const [miasGrant] = await grantsOf(app, mia.credentials);
    const adminsGrants = await grantsOf(app, workspace.admin);
    if (miasGrant === undefined) throw new Error("The approval is listed");

    expect(adminsGrants).toHaveLength(1);
    expect(adminsGrants.map((grant) => grant.id)).not.toContain(miasGrant.id);
    refused(await revoke(app, workspace.admin, miasGrant.id), "not-found");
    expect(await grantsOf(app, mia.credentials)).toEqual([miasGrant]);
    expect((await whoamiOver(app, "/mcp", bearerOf(tokens))).status).toBe(200);
    expect(await oauthRevokes(workspace)).toEqual([]);
  });

  test("with a public URL that offers no OAuth sign-in, a person still lists a grant made earlier and revokes it with Revoke access, and its access token stops working", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const plainHttp = new URL("http://resolay.example.test");
    const plain = appFor(workspace, { publicUrl: plainHttp });
    const [grant] = await grantsOf(plain, mia.credentials);
    if (grant === undefined) throw new Error("The earlier approval is listed");

    const revoked = await send(plain, "DELETE", `${grantsPath}/${grant.id}`, {
      as: mia.credentials,
      origin: plainHttp.origin,
    });

    expect(revoked.status).toBe(204);
    expect((await whoamiOver(plain, "/mcp", bearerOf(tokens))).status).toBe(
      401,
    );
    expect(await grantsOf(plain, mia.credentials)).toEqual([]);
    expect(await oauthRevokes(workspace)).toHaveLength(1);
  });

  test("session-only grant routes require a session for agents and personal keys, while a direct OAuth token is unauthenticated", async () => {
    const { workspace, app, mia, coder } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const [grant] = await grantsOf(app, mia.credentials);
    if (grant === undefined) throw new Error("The approval is listed");
    const callers = [
      [await agentToken(workspace, coder), "session-required"],
      [
        await personalToken(workspace, mia.credentials, ["read"]),
        "session-required",
      ],
      [bearerOf(tokens), "unauthenticated"],
    ] as const;
    for (const [as, problem] of callers) {
      refused(await send(app, "GET", grantsPath, { as }), problem);
      refused(await revoke(app, as, grant.id), problem);
    }
    expect(await grantsOf(app, mia.credentials)).toEqual([grant]);
  });
});

describe("approving a client for an agent", () => {
  test("the consent API offers a workspace admin every active agent by handle, with its description and the Teams it belongs to, and offers a member none", async () => {
    const { workspace, app, mia, coder } = await team();
    const writer = await addAgentCreatedBy(workspace, mia, "writer");
    const retired = await addAgentCreatedBy(workspace, mia, "archivist");
    await change(workspace, `agents/${retired.id}`, { deactivated: true });
    const teams = [];
    for (const key of ["OPS", "ENG"]) {
      const { id, name } = await createProject(workspace, workspace.admin, key);
      await setMember(workspace, key, coder.id);
      teams.unshift({ id, key, name });
    }
    const client = await registered(app);
    const offered = async (as: Credentials) => {
      const { request } = await consentRequest(app, as, client.client_id);
      const { body } = await send(
        app,
        "GET",
        `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
        { as },
      );
      OAuthConsent.parse(body);
      return (body as { agents?: unknown }).agents;
    };

    const shown = ({ id, handle, displayName, description }: typeof coder) => ({
      id,
      handle,
      displayName,
      description,
    });
    expect(await offered(workspace.admin)).toEqual([
      { ...shown(coder), teams },
      { ...shown(writer), teams: [] },
    ]);
    expect(await offered(mia.credentials)).toBeUndefined();
  });

  test("the client acts as the agent the admin chose, approve without an agent still connects it as the admin, and oauthAuthorize names the agent and the approver", async () => {
    const { workspace, app, mia, coder, client, connect } = await agentTeam();

    const asCoder = await connect(mia.credentials);
    const asMia = await signedIn(app, mia.credentials, client.client_id);

    expect(await whoamiOver(app, "/mcp", bearerOf(asCoder))).toMatchObject({
      status: 200,
      id: coder.id,
    });
    expect(await whoamiOver(app, "/mcp", bearerOf(asMia))).toMatchObject({
      status: 200,
      id: mia.id,
    });
    const { rows } = await workspace.pool.query(
      "SELECT actor_id, user_id, detail FROM auth_audit WHERE action = 'oauthAuthorize' ORDER BY id",
    );
    const granted = { clientId: client.client_id, scopes: ["read", "write"] };
    expect(rows).toEqual([
      {
        actor_id: mia.id,
        user_id: coder.id,
        detail: {
          ...granted,
          grantId: asCoder.grantId,
          approvedBy: mia.id,
          agentId: coder.id,
          agentHandle: "coder",
        },
      },
      { actor_id: mia.id, user_id: mia.id, detail: granted },
    ]);
  });

  test("approve with an empty agent, as the form sends it for Yourself, connects the client as the admin", async () => {
    const { app, mia, client } = await agentTeam();
    const { request, verifier } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
    );

    const back = locationOf(
      await decide(app, mia.credentials, {
        request,
        decision: "approve",
        agent: "",
      }),
    );

    const tokens = issued(
      await exchange(
        app,
        client.client_id,
        back.searchParams.get("code") ?? "",
        verifier,
      ),
    );
    expect(await whoamiOver(app, "/mcp", bearerOf(tokens))).toMatchObject({
      status: 200,
      id: mia.id,
    });
  });

  test("cancel with an agent chosen sends access_denied to the client and connects nothing", async () => {
    const { workspace, app, mia, coder, client } = await agentTeam();
    const { request } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
    );

    const back = locationOf(
      await decide(app, mia.credentials, {
        request,
        decision: "cancel",
        agent: coder.id,
      }),
    );

    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
    expect(await grantRows(workspace)).toEqual({ grants: 0, tokens: 0 });
  });

  type Answer = Record<string, string>;
  const refusals: {
    answer: string;
    status: 400 | 403;
    fields: (team: AgentTeam) => Answer | Promise<Answer>;
  }[] = [
    {
      answer: "approve-as-agent from a person who is no workspace admin",
      status: 403,
      fields: async ({ workspace, mia, coder }) => {
        await change(workspace, `users/${mia.id}`, { role: "member" });
        return { decision: "approve-as-agent", agent: coder.id };
      },
    },
    {
      answer: "approve-as-agent for a deactivated agent",
      status: 403,
      fields: async ({ workspace, coder }) => {
        await change(workspace, `agents/${coder.id}`, { deactivated: true });
        return { decision: "approve-as-agent", agent: coder.id };
      },
    },
    {
      answer: "approve-as-agent for an ID that is a person's",
      status: 403,
      fields: ({ mia }) => ({ decision: "approve-as-agent", agent: mia.id }),
    },
    {
      answer: "approve-as-agent for an unknown ID",
      status: 403,
      fields: () => ({
        decision: "approve-as-agent",
        agent: crypto.randomUUID(),
      }),
    },
    {
      answer: "approve-as-agent without an agent",
      status: 400,
      fields: () => ({ decision: "approve-as-agent" }),
    },
    {
      answer: "approve-as-agent with a handle in place of the ID",
      status: 400,
      fields: () => ({ decision: "approve-as-agent", agent: "coder" }),
    },
    {
      answer: "approve with an agent",
      status: 400,
      fields: ({ coder }) => ({ decision: "approve", agent: coder.id }),
    },
  ];

  test.each(refusals)(
    "$answer answers $status and connects nothing, neither as the agent nor as the person",
    async ({ status, fields }) => {
      const team = await agentTeam();
      const { workspace, app, mia, client } = team;
      const { request } = await consentRequest(
        app,
        mia.credentials,
        client.client_id,
      );

      const answer = await decide(app, mia.credentials, {
        request,
        access: "full",
        ...(await fields(team)),
      });

      expect(answer.status).toBe(status);
      expect(answer.headers.get("location")).toBeNull();
      expect(await grantRows(workspace)).toEqual({ grants: 0, tokens: 0 });
    },
  );

  test.each(changes)(
    "$change that is under way when the approval arrives wins: the approval answers $status and leaves no grant",
    async ({ apply, status }) => {
      const team = await agentTeam();
      const { workspace, app, mia, coder, client, connect } = team;
      const { grantId } = await connect(mia.credentials);
      const { request } = await consentRequest(
        app,
        mia.credentials,
        client.client_id,
      );
      let approval: Promise<Response> | undefined;

      await requestDuringChange(workspace, {
        lock: (tx) => lockGrant(tx, grantId),
        request: () => apply(team),
        beforeCommit: async () => {
          approval = Promise.resolve(
            decide(app, mia.credentials, {
              request,
              decision: "approve-as-agent",
              agent: coder.id,
            }),
          );
          await waitersOnLocks(workspace.pool, 2);
        },
      });

      expect((await approval)?.status).toBe(status);
      expect(await grantRows(workspace)).toEqual({ grants: 0, tokens: 0 });
    },
  );

  test.each(changes)(
    "$change that arrives while an approval is under way waits for it, then ends the grant it made",
    async ({ apply, reason }) => {
      const team = await agentTeam();
      const { workspace, app, mia, coder, client } = team;
      const { request } = await consentRequest(
        app,
        mia.credentials,
        client.client_id,
      );
      const pending = openConsent(secretKey, request, new Date());
      if (!pending) throw new Error("The request is still valid");

      await requestDuringChange(workspace, {
        lock: async (tx) =>
          expect(
            await issueCode(
              tx,
              pending,
              { access: "full", agentId: coder.id },
              { ip: null, userAgent: null },
            ),
          ).toMatchObject({ outcome: "issued" }),
        request: () => apply(team),
      });

      expect(await grantRows(workspace)).toEqual({ grants: 0, tokens: 0 });
      expect(await oauthRevokes(workspace)).toMatchObject([
        { user_id: coder.id, detail: { approvedBy: mia.id, reason } },
      ]);
    },
  );
});

describe("a grant approved for an agent", () => {
  test("its tokens act as the agent on the endpoint of the grant, also after a refresh, and are refused on the other MCP endpoint and on /api/v1", async () => {
    const { app, mia, coder, client, connect } = await agentTeam();
    const tokens = await connect(mia.credentials);
    const refreshed = issued(
      await refresh(app, client.client_id, tokens.refresh_token),
    );
    for (const pair of [tokens, refreshed]) {
      const as = bearerOf(pair);
      expect(await whoamiOver(app, "/mcp", as)).toMatchObject({
        status: 200,
        id: coder.id,
      });
      expect((await whoamiOver(app, "/mcp/readonly", as)).status).toBe(401);
      expect((await send(app, "GET", "/api/v1/me", { as })).status).toBe(401);
    }
  });

  test("the approver's list names the agent it acts as, and an admin reads every live connection of the agent page by page, newest first, whoever approved it, and no person's own connection or connection of another agent, none of which the admin can end through the agent", async () => {
    const { workspace, app, mia, coder, client, connect } = await agentTeam();
    const writer = await addAgentCreatedBy(workspace, mia, "writer");
    const viaMia = await connect(mia.credentials);
    const viaAdmin = await connect(workspace.admin);
    const own = await signedIn(app, mia.credentials, client.client_id);
    const others = await oauthToken(workspace, mia.id, { agentId: writer.id });
    await whoamiOver(app, "/mcp", bearerOf(viaMia));
    const list = (agentId: string, query = "") =>
      send(app, "GET", `/api/v1/agents/${agentId}/oauth-grants${query}`, {
        as: workspace.admin,
      });

    const grants = await grantsOf(app, mia.credentials);
    const acting = ({ id, handle }: typeof coder) =>
      expect.objectContaining({ id, handle });
    expect(grants.map(({ id, actingAs }) => ({ id, actingAs }))).toEqual([
      { id: others.grantId, actingAs: acting(writer) },
      { id: expect.any(String), actingAs: null },
      { id: viaMia.grantId, actingAs: acting(coder) },
    ]);

    const shown = {
      client: {
        id: client.client_id,
        name: "Test client",
        host: null,
        registeredByAdmin: false,
      },
      clientAllowed: true,
      resource: "/mcp",
      scopes: ["read", "write"],
      createdAt: expect.any(String),
    };
    const first = await list(coder.id, "?limit=1");
    expect(first.body).toStrictEqual({
      data: [
        {
          ...shown,
          id: viaAdmin.grantId,
          approvedBy: await adminId(workspace),
          lastUsedAt: null,
        },
      ],
      nextCursor: expect.any(String),
    });
    const { nextCursor } = first.body as { nextCursor: string };
    expect(
      (await list(coder.id, `?limit=1&cursor=${nextCursor}`)).body,
    ).toStrictEqual({
      data: [
        {
          ...shown,
          id: viaMia.grantId,
          approvedBy: mia.id,
          lastUsedAt: expect.any(String),
        },
      ],
      nextCursor: null,
    });

    refused(await list(mia.id), "not-found");
    const ownId = grants[1]?.id ?? "";
    for (const [agentId, grantId] of [
      [coder.id, ownId],
      [mia.id, ownId],
      [coder.id, others.grantId],
    ] as const) {
      refused(
        await revokeOfAgent(app, workspace.admin, agentId, grantId),
        "not-found",
      );
    }
    for (const [as, id] of [
      [bearerOf(own), mia.id],
      [others, writer.id],
    ] as const) {
      expect(await whoamiOver(app, "/mcp", as)).toMatchObject({ id });
    }
    expect(await oauthRevokes(workspace)).toEqual([]);
  });
  test("the agent's client credentials leave it working: a token request with other scopes, the agent's revoke of the grant's access token, and a rotated secret", async () => {
    const { workspace, app, mia, coder, connect } = await agentTeam();
    const tokens = await connect(mia.credentials);
    const steps = [
      () =>
        requestToken(workspace, coder, {
          grant_type: "client_credentials",
          scope: "read",
        }),
      () =>
        sendForm(
          app,
          "/oauth/revoke",
          { token: tokens.access_token },
          { authorization: basicAuthorization(coder) },
        ),
      () =>
        send(app, "POST", `/api/v1/agents/${coder.id}/rotate-secret`, {
          as: workspace.admin,
        }),
    ];
    for (const step of steps) {
      expect((await step()).status).toBe(200);
      expect(await whoamiOver(app, "/mcp", bearerOf(tokens))).toMatchObject({
        status: 200,
        id: coder.id,
      });
    }
  });

  type Held = "viaMia" | "viaAdmin" | "own";
  const endings: {
    ending: string;
    ends: Held[];
    by: "admin" | "approver" | null;
    reason?: string;
    end: (team: AgentTeam, viaMia: Connected) => Promise<unknown>;
    undo?: (team: AgentTeam) => Promise<unknown>;
  }[] = [
    {
      ending: "deactivating the agent",
      ends: ["viaMia", "viaAdmin"],
      by: "admin",
      reason: "agent-deactivated",
      end: ({ workspace, coder }) =>
        change(workspace, `agents/${coder.id}`, { deactivated: true }),
      undo: ({ workspace, coder }) =>
        change(workspace, `agents/${coder.id}`, { deactivated: false }),
    },
    {
      ending: "taking the admin role from the approver",
      ends: ["viaMia"],
      by: "admin",
      reason: "approver-lost-admin",
      end: ({ workspace, mia }) =>
        change(workspace, `users/${mia.id}`, { role: "member" }),
      undo: ({ workspace, mia }) =>
        change(workspace, `users/${mia.id}`, { role: "admin" }),
    },
    {
      ending: "making the approver, who was an owner, an admin",
      ends: ["viaMia"],
      by: "admin",
      reason: "approver-lost-admin",
      end: async ({ workspace, mia }) => {
        const role = `users/${mia.id}`;
        await change(workspace, role, { workspaceRole: "owner" });
        await change(workspace, role, { workspaceRole: "admin" });
      },
    },
    {
      ending:
        "deactivating the approver and taking the admin role in one request",
      ends: ["viaMia", "own"],
      by: "admin",
      reason: "approver-deactivated",
      end: ({ workspace, mia }) =>
        change(workspace, `users/${mia.id}`, {
          role: "member",
          deactivated: true,
        }),
      undo: ({ workspace, mia }) =>
        change(workspace, `users/${mia.id}`, {
          role: "admin",
          deactivated: false,
        }),
    },
    ...[
      { command: "deactivate", reason: "approver-deactivated" },
      { command: "reset-password", reason: "password-reset" },
    ].map(({ command, reason }) => ({
      ending: `the shell command ${command} for the approver`,
      ends: ["viaMia", "own"] satisfies Held[],
      by: null,
      reason,
      end: ({ workspace }: AgentTeam) =>
        runAdminCommand(workspace.url, [
          command,
          "--email",
          "mia@example.test",
        ]),
      undo: ({ workspace, mia }: AgentTeam) =>
        change(workspace, `users/${mia.id}`, { deactivated: false }),
    })),
    {
      ending: "the approver's Revoke access",
      ends: ["viaMia"],
      by: "approver",
      end: async ({ app, mia }, { grantId }) =>
        expect((await revoke(app, mia.credentials, grantId)).status).toBe(204),
    },
    {
      ending: "an admin's revoke on the agent's page",
      ends: ["viaMia"],
      by: "admin",
      end: async ({ app, workspace, coder }, { grantId }) =>
        expect(
          (await revokeOfAgent(app, workspace.admin, coder.id, grantId)).status,
        ).toBe(204),
    },
    {
      ending: "the client's revoke of its refresh token",
      ends: ["viaMia"],
      by: null,
      end: ({ app, client }, { refresh_token }) =>
        sendForm(app, "/oauth/revoke", {
          token: refresh_token,
          client_id: client.client_id,
        }),
    },
    {
      ending: "its refresh token presented again after its successor was used",
      ends: ["viaMia"],
      by: null,
      reason: "refresh-reuse",
      end: async ({ app, client }, { refresh_token }) => {
        const next = issued(
          await refresh(app, client.client_id, refresh_token),
        );
        issued(await refresh(app, client.client_id, next.refresh_token));
        await refresh(app, client.client_id, refresh_token);
      },
    },
  ];

  test.each(endings)(
    "$ending ends it for good, records oauthRevoke with the grant, the approver, the agent, who made the change and from where for each live grant of an agent it ends, and leaves the other grants working",
    async ({ ends, by, reason, end, undo }) => {
      const team = await agentTeam();
      const { workspace, app, mia, coder, client, approvedFor, connect } = team;
      const admin = await adminId(workspace);
      const expired = await approvedFor(mia.credentials);
      await workspace.pool.query(
        "UPDATE oauth_code SET expires_at = now() WHERE grant_id = $1",
        [expired.grantId],
      );
      const held = {
        viaMia: await connect(mia.credentials),
        viaAdmin: await connect(workspace.admin),
        own: await signedIn(app, mia.credentials, client.client_id),
      };
      const actsAs = { viaMia: coder.id, viaAdmin: coder.id, own: mia.id };
      const approvedBy = { viaMia: mia.id, viaAdmin: admin };

      await end(team, held.viaMia);
      await undo?.(team);

      for (const name of ["viaMia", "viaAdmin", "own"] as const) {
        const pair = held[name];
        const answer = await whoamiOver(app, "/mcp", bearerOf(pair));
        if (!ends.includes(name)) {
          expect(answer, name).toMatchObject({ status: 200, id: actsAs[name] });
          continue;
        }
        expect(answer.status, name).toBe(401);
        oauthRefused(
          await refresh(app, client.client_id, pair.refresh_token),
          400,
          "invalid_grant",
        );
      }
      expect(await oauthRevokes(workspace)).toEqual(
        (["viaMia", "viaAdmin"] as const)
          .filter((name) => ends.includes(name))
          .map((name) => ({
            actor_id: by && { admin, approver: mia.id }[by],
            user_id: coder.id,
            detail: {
              grantId: held[name].grantId,
              approvedBy: approvedBy[name],
              agentId: coder.id,
              agentHandle: "coder",
              clientId: client.client_id,
              scopes: ["read", "write"],
              ...(reason && { reason }),
            },
          })),
      );
      const { rows } = await workspace.pool.query(
        "SELECT DISTINCT host(ip) AS ip, user_agent FROM auth_audit WHERE action = 'oauthRevoke'",
      );
      expect(rows).toEqual([
        by === "admin" ? adminClient : { ip: null, user_agent: null },
      ]);
    },
  );

  const holders = [
    {
      request: "a refresh",
      held: "a refresh that rotates the pair",
      entries: 1,
      prepare: async ({ app, mia, client, connect }: AgentTeam) => {
        const tokens = await connect(mia.credentials);
        return {
          refused: async () =>
            oauthRefused(
              await refresh(app, client.client_id, tokens.refresh_token),
              400,
              "invalid_grant",
            ),
          hold: async (tx: Transaction) => {
            const locked = await lockRefresh(tx, tokens.refresh_token);
            if (!locked) throw new Error("The refresh token is gone");
            return () => applyRefresh(tx, locked, { kind: "rotate" }, "full");
          },
        };
      },
    },
    {
      request: "a code exchange",
      held: "a code exchange that spends the code and issues nothing",
      entries: 0,
      prepare: async ({ app, mia, client, approvedFor }: AgentTeam) => {
        const { code, verifier } = await approvedFor(mia.credentials);
        return {
          refused: async () =>
            oauthRefused(
              await exchange(app, client.client_id, code, verifier),
              400,
              "invalid_grant",
            ),
          hold: async (tx: Transaction) => {
            const held = await lockCodeGrant(tx, code);
            return () => spendCode(tx, code, held);
          },
        };
      },
    },
  ];

  const use = {
    request: "a use of the access token",
    prepare: async ({ app, mia, connect }: AgentTeam) => {
      const tokens = await connect(mia.credentials);
      return {
        refused: async () =>
          expect((await whoamiOver(app, "/mcp", bearerOf(tokens))).status).toBe(
            401,
          ),
      };
    },
  };

  test.each([...holders, use])(
    "a deactivation of the agent that holds the grant when $request arrives wins: the request is refused and no token of the grant remains",
    async ({ prepare }) => {
      const team = await agentTeam();
      const { refused } = await prepare(team);
      await requestDuringChange(team.workspace, {
        lock: (tx) => deactivateActor(tx, team.coder, { by: null }),
        request: refused,
      });
      expect(await grantRows(team.workspace)).toEqual({ grants: 0, tokens: 0 });
    },
  );

  test("an admin's revoke that waits for a code exchange that spends the code and issues nothing answers 404 and records nothing", async () => {
    const { workspace, app, mia, coder, approvedFor } = await agentTeam();
    const { code, grantId } = await approvedFor(mia.credentials);
    let held: Awaited<ReturnType<typeof lockCodeGrant>> = null;
    const revoked = await requestDuringChange(workspace, {
      lock: async (tx) => {
        held = await lockCodeGrant(tx, code);
      },
      request: () => revokeOfAgent(app, workspace.admin, coder.id, grantId),
      beforeCommit: (tx) => spendCode(tx, code, held),
    });
    refused(revoked, "not-found");
    expect(await oauthRevokes(workspace)).toEqual([]);
  });
  test.each(
    changes.flatMap((ending) =>
      holders.map((holder) => ({ ...ending, ...holder })),
    ),
  )(
    "$held and holds the grant when $change arrives completes, then the change ends the grant with every token of it and records it only when the request left it live",
    async ({ apply, prepare, entries }) => {
      const team = await agentTeam();
      const { hold } = await prepare(team);
      let finish: (() => Promise<unknown>) | undefined;
      await requestDuringChange(team.workspace, {
        lock: async (tx) => {
          finish = await hold(tx);
        },
        request: () => apply(team),
        beforeCommit: () => finish?.(),
      });
      expect(await grantRows(team.workspace)).toEqual({ grants: 0, tokens: 0 });
      expect(await oauthRevokes(team.workspace)).toHaveLength(entries);
    },
  );
});
