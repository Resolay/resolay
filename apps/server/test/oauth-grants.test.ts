import { OAuthGrant } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  applyRefresh,
  endGrant,
  type IssuedPair,
  type LockedRefresh,
  lockGrantOfToken,
  lockRefresh,
} from "../src/auth/oauth/grants.ts";
import {
  appFor,
  type Credentials,
  publicUrl,
  send,
  type TestApp,
} from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgentCreatedBy,
  agentToken,
  createProject,
  oauthRefused,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { trustLoopbackCertificate } from "./loopback-tls.ts";
import { postMcp, toolCall, whoamiOver } from "./mcp-client.ts";
import {
  approvedCode,
  exchange,
  issued,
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

async function auditLog(workspace: Pick<Workspace, "pool">) {
  const { rows } = await workspace.pool.query(
    "SELECT * FROM auth_audit ORDER BY id",
  );
  return rows;
}

async function oauthRevokes(workspace: Pick<Workspace, "pool">) {
  const { rows } = await workspace.pool.query(
    "SELECT actor_id, user_id, detail FROM auth_audit WHERE action = 'oauthRevoke'",
  );
  return rows;
}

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
        await endGrant(tx, held, { ip: null, userAgent: null });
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

  test("lists each grant newest first in exactly id, client, resource, scopes, createdAt, and lastUsedAt: a public metadata document client by its host, a confidential registered client with host null, and lastUsedAt once a token was used", async () => {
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

  test("an agent gets 403 humans-only and a personal access token 403 session-required from listing and revoking, and an OAuth token gets 401", async () => {
    const { workspace, app, mia, coder } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const [grant] = await grantsOf(app, mia.credentials);
    if (grant === undefined) throw new Error("The approval is listed");
    const callers = [
      [await agentToken(workspace, coder), "humans-only"],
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
