import { createHash, randomUUID } from "node:crypto";
import {
  AuditEntry,
  type AuditEntryType,
  auditEntryTypes,
  page,
  scopesHeldBy,
  sessionCookieName,
  User,
} from "@resolay/schema";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { failureLimits } from "../src/auth/throttle.ts";
import { database } from "../src/db/client.ts";
import { pruneExpired } from "../src/events/dispatcher.ts";
import { actorsOf } from "../src/http/routes/audit.ts";
import { runAdminCommand as run } from "./admin-run.ts";
import {
  appFor,
  type Credentials,
  publicUrl,
  type Sent,
  send,
  session,
  type TestApp,
} from "./client.ts";
import { createDatabase } from "./database.ts";
import {
  type FakeOidcProvider,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import {
  addAgent,
  addIdentityProvider,
  addUser,
  adminId,
  adminPassword,
  agentToken,
  memberPassword,
  personalToken,
  requestToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  clockedWorkspace,
  codeAt,
  enroll,
  passSteps,
  signIn as signInWithCode,
} from "./totp-fixtures.ts";

const slow = { timeout: 120_000 };
const AuditPage = page(AuditEntry);

test("actor lookup uses distinct page actor IDs and skips the look-ahead row and empty lists", async () => {
  const lookup = vi.fn(async (_ids: string[]) => []);
  await actorsOf(
    [{ actorId: "a" }, { actorId: "a" }, { actorId: null }, { actorId: "b" }],
    3,
    lookup,
  );
  expect(lookup).toHaveBeenCalledExactlyOnceWith(["a"]);
  lookup.mockClear();
  await actorsOf([{ actorId: null }, { actorId: "b" }], 1, lookup);
  expect(lookup).not.toHaveBeenCalled();
});

let idp: FakeOidcProvider;
beforeAll(async () => {
  idp = await startFakeOidcProvider("audit");
});
afterAll(() => idp.close());

type Reader = Pick<Workspace, "app" | "admin">;

async function auditPage(
  reader: Reader,
  query = "",
  as: Credentials = reader.admin,
) {
  const sent = await send(reader.app, "GET", `/api/v1/audit-entries${query}`, {
    as,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return AuditPage.parse(sent.body);
}

async function listed(reader: Reader, query: string): Promise<string[]> {
  return (await auditPage(reader, query)).data.map((entry) => entry.id);
}

async function keepAuditLogFor(workspace: Workspace, days: number) {
  const sent = await send(workspace.app, "PATCH", "/api/v1/workspace", {
    as: workspace.admin,
    body: { auditRetentionDays: days },
  });
  expect(sent.status).toBe(200);
}

function summary(entry: AuditEntry) {
  return {
    type: entry.type,
    actor: entry.actor?.id ?? null,
    metadata: entry.metadata,
  };
}

async function recorded<Result>(reader: Reader, action: () => Promise<Result>) {
  const before = new Set(await listed(reader, "?limit=200"));
  const result = await action();
  const entries = (await auditPage(reader, "?limit=200")).data
    .filter((entry) => !before.has(entry.id))
    .map(summary)
    .reverse();
  return { result, entries };
}

function refusedAsInvalid(sent: Sent): void {
  expect([sent.status, sent.body]).toMatchObject([
    400,
    { type: "urn:resolay:problem:validation" },
  ]);
}

function signIn(
  app: TestApp,
  email: string,
  password: string,
  options: { peer?: string; headers?: Record<string, string> } = {},
): Promise<Sent> {
  return send(app, "POST", "/api/v1/auth/login", {
    body: { email, password },
    ...options,
  });
}

function printedPassword(output: string): string {
  return /Password: (\S+)/.exec(output)?.[1] ?? "";
}

async function userIdOf(pool: pg.Pool, email: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT actor_id AS id FROM app_user WHERE email = $1",
    [email],
  );
  return rows[0]?.id ?? "";
}

async function insertPerson(pool: pg.Pool, handle: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', $1, $1) RETURNING id",
    [handle],
  );
  return rows[0]?.id ?? "";
}

type Seed = {
  at: string;
  action: AuditEntryType;
  outcome?: "success" | "failure" | "denied";
  actor_id?: string;
  user_id?: string;
  provider_id?: string;
  ip?: string;
  user_agent?: string;
  detail?: Record<string, unknown>;
};

async function seed(pool: pg.Pool, rows: Seed[]): Promise<string[]> {
  const seeded = rows.map((row) => ({
    id: randomUUID(),
    outcome: "success",
    detail: {},
    ...row,
  }));
  await pool.query(
    "INSERT INTO auth_audit (id, at, action, outcome, actor_id, user_id, provider_id, ip, user_agent, detail) SELECT * FROM jsonb_to_recordset($1) AS row(id uuid, at timestamptz, action text, outcome text, actor_id uuid, user_id uuid, provider_id uuid, ip inet, user_agent text, detail jsonb)",
    [JSON.stringify(seeded)],
  );
  return seeded.map((row) => row.id);
}

const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const yesterdayAt = (minute: number) =>
  new Date(Date.parse(yesterday) + minute * 60_000).toISOString();

function cookieOf(as: Credentials): string[] {
  return as.kind === "session" ? [`${sessionCookieName}=${as.sessionId}`] : [];
}

async function throughProvider(
  app: TestApp,
  start: Response,
  authorizationUrl: string,
  cookies: string[],
): Promise<Response> {
  const authorized = await fetch(authorizationUrl, { redirect: "manual" });
  const callback = new URL(authorized.headers.get("location") ?? "");
  const flow = start.headers
    .getSetCookie()
    .map((header) => header.split(";")[0] ?? "");
  return app.request(`${callback.pathname}${callback.search}`, {
    headers: { cookie: [...cookies, ...flow].join("; ") },
  });
}

async function signInThroughSso(app: TestApp): Promise<Credentials> {
  const start = await app.request("/api/v1/auth/sso/corp/start");
  expect(start.status).toBe(302);
  const callback = await throughProvider(
    app,
    start,
    start.headers.get("location") ?? "",
    [],
  );
  const sessionId = callback.headers
    .getSetCookie()
    .map((header) => new RegExp(`^${sessionCookieName}=([^;]+)`).exec(header))
    .find((match) => match !== null)?.[1];
  expect(sessionId).toBeDefined();
  return { kind: "session", sessionId: sessionId ?? "" };
}

async function linkThroughSso(app: TestApp, as: Credentials): Promise<void> {
  const start = await app.request("/api/v1/me/identities/corp/link", {
    method: "POST",
    headers: { cookie: cookieOf(as).join("; "), origin: publicUrl.origin },
  });
  expect(start.status).toBe(200);
  const { authorizationUrl } = (await start.clone().json()) as {
    authorizationUrl: string;
  };
  const callback = await throughProvider(
    app,
    start,
    authorizationUrl,
    cookieOf(as),
  );
  expect(callback.headers.get("location")).toBe(
    `${publicUrl.origin}/settings/account/security?link=corp&result=linked`,
  );
}

describe("each audit entry type is written by its action", () => {
  test(
    "setup through the setup page, an accepted invite, and password sign-in and sign-out name the person as actor, while a failed or refused sign-in names no actor and records the account as userId",
    slow,
    async () => {
      const workspace = await setUpWorkspace();
      const rootId = await adminId(workspace);
      expect((await auditPage(workspace)).data.map(summary)).toEqual([
        {
          type: "setup",
          actor: rootId,
          metadata: { via: "setup-token", outcome: "success" },
        },
      ]);

      const email = "mia@example.test";
      const joined = await recorded(workspace, () =>
        addUser(workspace, "mia", "member", email),
      );
      const mia = joined.result.id;
      expect(joined.entries).toEqual([
        {
          type: "inviteAccept",
          actor: mia,
          metadata: { inviteId: expect.any(String), outcome: "success" },
        },
      ]);

      const signedIn = await recorded(workspace, () =>
        signIn(workspace.app, email, memberPassword),
      );
      expect(signedIn.entries).toEqual([
        { type: "login", actor: mia, metadata: { email, outcome: "success" } },
      ]);
      expect(
        (
          await recorded(workspace, () =>
            signIn(workspace.app, email, "wrong password"),
          )
        ).entries,
      ).toEqual([
        {
          type: "login",
          actor: null,
          metadata: { email, outcome: "failure", userId: mia },
        },
      ]);
      expect(
        (
          await recorded(workspace, () =>
            signIn(workspace.app, "nobody@example.test", "wrong password"),
          )
        ).entries,
      ).toEqual([
        {
          type: "login",
          actor: null,
          metadata: { email: "nobody@example.test", outcome: "failure" },
        },
      ]);
      expect(
        (
          await recorded(workspace, () =>
            send(workspace.app, "POST", "/api/v1/auth/logout", {
              as: session(signedIn.result),
            }),
          )
        ).entries,
      ).toEqual([
        { type: "logout", actor: mia, metadata: { outcome: "success" } },
      ]);
      expect(
        (
          await recorded(workspace, () =>
            send(workspace.app, "PATCH", `/api/v1/users/${mia}`, {
              as: workspace.admin,
              body: { deactivated: true },
            }),
          )
        ).entries,
      ).toEqual([
        {
          type: "userUpdate",
          actor: rootId,
          metadata: { deactivated: true, outcome: "success", userId: mia },
        },
      ]);
      expect(
        (
          await recorded(workspace, () =>
            signIn(workspace.app, email, memberPassword),
          )
        ).entries,
      ).toEqual([
        {
          type: "login",
          actor: null,
          metadata: {
            email,
            reason: "deactivated",
            outcome: "denied",
            userId: mia,
          },
        },
      ]);
    },
  );

  test(
    "an admin's change to a person's role, to the password sign-in switch, to audit log retention, and to an identity provider names the admin as actor, and saving the same retention or only event retention records nothing",
    slow,
    async () => {
      const workspace = await setUpWorkspace();
      const rootId = await adminId(workspace);
      const ada = await addUser(workspace, "ada", "member", "ada@example.test");
      const changed = (method: string, path: string, body?: unknown) =>
        recorded(workspace, () =>
          send(workspace.app, method, path, { as: workspace.admin, body }),
        );

      expect(
        (await changed("PATCH", `/api/v1/users/${ada.id}`, { role: "admin" }))
          .entries,
      ).toEqual([
        {
          type: "userUpdate",
          actor: rootId,
          metadata: { role: "admin", outcome: "success", userId: ada.id },
        },
      ]);
      expect(
        (
          await changed("PATCH", "/api/v1/admin/auth-policy", {
            passwordSignIn: true,
          })
        ).entries,
      ).toEqual([
        {
          type: "setPolicy",
          actor: rootId,
          metadata: {
            passwordSignIn: true,
            sessionsEnded: 0,
            outcome: "success",
          },
        },
      ]);
      const retentions = await recorded(workspace, async () => {
        for (const body of [
          { auditRetentionDays: 30 },
          { auditRetentionDays: 30 },
          { eventRetentionDays: 8 },
          { auditRetentionDays: 60 },
        ]) {
          const as = workspace.admin;
          const path = "/api/v1/workspace";
          const sent = await send(workspace.app, "PATCH", path, { as, body });
          expect(sent).toMatchObject({ status: 200, body });
        }
      });
      expect(retentions.entries).toEqual(
        [
          { from: 90, to: 30 },
          { from: 30, to: 60 },
        ].map((days) => ({
          type: "auditRetentionChange",
          actor: rootId,
          metadata: { ...days, outcome: "success" },
        })),
      );
      const created = await recorded(workspace, () =>
        addIdentityProvider(workspace, "corp"),
      );
      const providerId = created.result;
      expect(created.entries).toEqual([
        {
          type: "identityProviderChange",
          actor: rootId,
          metadata: {
            change: "create",
            slug: "corp",
            outcome: "success",
            providerId,
          },
        },
      ]);
      const provider = `/api/v1/admin/identity-providers/${providerId}`;
      expect(
        (await changed("PATCH", provider, { displayName: "Corporate" }))
          .entries,
      ).toEqual([
        {
          type: "identityProviderChange",
          actor: rootId,
          metadata: {
            change: "update",
            slug: "corp",
            fields: ["displayName"],
            configFields: [],
            outcome: "success",
            providerId,
          },
        },
      ]);
      expect((await changed("DELETE", provider)).entries).toEqual([
        {
          type: "identityProviderChange",
          actor: rootId,
          metadata: {
            change: "delete",
            slug: "corp",
            outcome: "success",
            providerId,
          },
        },
      ]);
    },
  );

  test(
    "server CLI commands name no actor and keep via shell, the admin who uses a break-glass sign-in link is its actor, and an entry still names its actor after the actor is deactivated",
    slow,
    async () => {
      const testDatabase = await createDatabase();
      const created = await run(testDatabase.url, [
        "create",
        "--email",
        "root@example.test",
        "--handle",
        "root",
      ]);
      const app = appFor(testDatabase);
      const rootSignIn = await signIn(
        app,
        "root@example.test",
        printedPassword(created),
      );
      const reader = { app, admin: session(rootSignIn) };
      const rootId = User.parse(rootSignIn.body).id;
      expect((await auditPage(reader)).data.map(summary)).toEqual([
        {
          type: "login",
          actor: rootId,
          metadata: { email: "root@example.test", outcome: "success" },
        },
        {
          type: "setup",
          actor: null,
          metadata: { via: "shell", outcome: "success", userId: rootId },
        },
      ]);

      const ops = "ops@example.test";
      const shell = (argv: string[]) =>
        recorded(reader, () => run(testDatabase.url, argv));
      const added = await shell(["create", "--email", ops, "--handle", "ops"]);
      const opsId = await userIdOf(testDatabase.pool, ops);
      const byShell = { via: "shell", outcome: "success", userId: opsId };
      expect(added.entries).toEqual([
        { type: "adminCreate", actor: null, metadata: byShell },
      ]);
      expect((await shell(["reset-password", "--email", ops])).entries).toEqual(
        [{ type: "resetPassword", actor: null, metadata: byShell }],
      );
      const issued = await shell(["break-glass", "--email", ops]);
      expect(issued.entries).toEqual([
        { type: "breakGlass", actor: null, metadata: byShell },
      ]);
      const link = new URL(/https?:\/\/\S+/.exec(issued.result)?.[0] ?? "");
      const token = new URLSearchParams(link.hash.slice(1)).get("token");
      expect(
        (
          await recorded(reader, () =>
            send(app, "POST", `/api/v1/sign-in-links/${token}`),
          )
        ).entries,
      ).toEqual([
        {
          type: "login",
          actor: opsId,
          metadata: { via: "sign-in-link", outcome: "success" },
        },
      ]);
      expect(
        (await shell(["transfer-break-glass", "--to", ops])).entries,
      ).toEqual([
        {
          type: "transferBreakGlass",
          actor: null,
          metadata: { ...byShell, from: rootId },
        },
      ]);
      expect((await shell(["deactivate", "--email", ops])).entries).toEqual([
        { type: "deactivate", actor: null, metadata: byShell },
      ]);

      const [opsSignIn] = (await auditPage(reader, `?actorId=${opsId}`)).data;
      expect(opsSignIn?.actor).toEqual({
        id: opsId,
        kind: "human",
        handle: "ops",
        displayName: "ops",
        ownerId: null,
        deactivatedAt: expect.any(String),
      });
    },
  );

  test(
    "single sign-on sign-in, link, and unlink name the person as actor and record the provider",
    slow,
    async () => {
      const workspace = await setUpWorkspace();
      const created = await send(
        workspace.app,
        "POST",
        "/api/v1/admin/identity-providers",
        {
          as: workspace.admin,
          body: {
            preset: "generic-oidc",
            slug: "corp",
            displayName: "Corp",
            fields: {
              issuer: idp.issuer,
              clientId: idp.clientId,
              clientSecret: idp.clientSecret,
            },
            jit: { enabled: true, allowedDomains: [] },
          },
        },
      );
      expect(created.status).toBe(201);
      const providerId = (created.body as { id: string }).id;

      idp.signInAs({
        sub: "idp-nora",
        email: "nora@example.test",
        email_verified: true,
        name: "Nora North",
        preferred_username: "nora",
      });
      const signedIn = await recorded(workspace, () =>
        signInThroughSso(workspace.app),
      );
      const me = await send(workspace.app, "GET", "/api/v1/me", {
        as: signedIn.result,
      });
      expect(signedIn.entries).toEqual([
        {
          type: "ssoLogin",
          actor: User.parse(me.body).id,
          metadata: {
            subject: "idp-nora",
            email: "nora@example.test",
            decision: "provision",
            outcome: "success",
            providerId,
          },
        },
      ]);

      const mia = await addUser(workspace, "mia", "member", "mia@example.test");
      idp.signInAs({
        sub: "idp-mia",
        email: "mia@example.test",
        email_verified: true,
      });
      expect(
        (
          await recorded(workspace, () =>
            linkThroughSso(workspace.app, mia.credentials),
          )
        ).entries,
      ).toEqual([
        {
          type: "ssoLink",
          actor: mia.id,
          metadata: {
            subject: "idp-mia",
            email: "mia@example.test",
            decision: "link-to-caller",
            outcome: "success",
            providerId,
          },
        },
      ]);

      const identities = await send(
        workspace.app,
        "GET",
        "/api/v1/me/identities",
        { as: mia.credentials },
      );
      const [identity] = (identities.body as { data: { id: string }[] }).data;
      const unlinked = await recorded(workspace, () =>
        send(workspace.app, "DELETE", `/api/v1/me/identities/${identity?.id}`, {
          as: mia.credentials,
        }),
      );
      expect(unlinked.result.status).toBe(204);
      expect(unlinked.entries).toEqual([
        {
          type: "ssoUnlink",
          actor: mia.id,
          metadata: {
            identityId: identity?.id,
            outcome: "success",
            providerId,
          },
        },
      ]);
    },
  );

  test("a refused client authentication names no actor and records the agent as userId, and keeps a presented value that is not a client ID only as its SHA-256 digest", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const grant = { grant_type: "client_credentials", scope: "read" };
    expect(
      (
        await recorded(workspace, () =>
          requestToken(
            workspace,
            { clientId: coder.clientId, clientSecret: "rss_wrong" },
            grant,
          ),
        )
      ).entries,
    ).toEqual([
      {
        type: "clientAuth",
        actor: null,
        metadata: {
          clientId: coder.clientId,
          outcome: "failure",
          userId: coder.id,
        },
      },
    ]);
    const pasted = "rss_pasted-into-the-client-id-field";
    const digest = createHash("sha256").update(pasted).digest("hex");
    expect(
      (
        await recorded(workspace, () =>
          requestToken(
            workspace,
            { clientId: pasted, clientSecret: "rss_wrong" },
            grant,
          ),
        )
      ).entries,
    ).toEqual([
      {
        type: "clientAuth",
        actor: null,
        metadata: { clientId: `sha256:${digest}`, outcome: "failure" },
      },
    ]);
  });

  test("the audit log lists two-factor changes and the second factor used to sign in", async () => {
    const workspace = await clockedWorkspace();
    const rootId = await adminId(workspace);
    const mia = await addUser(workspace, "mia");
    const { app, clock } = workspace;
    const {
      secret,
      recoveryCodes: [recoveryCode = ""],
    } = await enroll(workspace, mia.credentials, memberPassword);
    const credentials = { email: "mia@example.com", password: memberPassword };
    passSteps(clock, 1);
    const authenticatorSignIn = await signInWithCode(app, {
      ...credentials,
      code: codeAt(secret, clock.now),
    });
    expect(authenticatorSignIn.status).toBe(200);
    const recoverySignIn = await signInWithCode(app, {
      ...credentials,
      code: recoveryCode,
    });
    expect(recoverySignIn.status).toBe(200);
    passSteps(clock, 1);
    const regenerated = await send(
      app,
      "POST",
      "/api/v1/me/totp/recovery-codes",
      {
        as: mia.credentials,
        body: { code: codeAt(secret, clock.now) },
      },
    );
    expect(regenerated.status).toBe(200);
    passSteps(clock, 1);
    const disabled = await send(app, "DELETE", "/api/v1/me/totp", {
      as: mia.credentials,
      body: { code: codeAt(secret, clock.now) },
    });
    expect(disabled.status).toBe(204);
    await enroll(workspace, mia.credentials, memberPassword);
    const reset = await send(app, "DELETE", `/api/v1/users/${mia.id}/totp`, {
      as: workspace.admin,
    });
    expect(reset.status).toBe(204);

    const listedTypes = await auditPage(
      workspace,
      "?type=totpEnable,totpDisable,totpReset,recoveryCodesRegenerate",
    );
    expect(listedTypes.data.map(summary).reverse()).toEqual([
      { type: "totpEnable", actor: mia.id, metadata: { outcome: "success" } },
      {
        type: "recoveryCodesRegenerate",
        actor: mia.id,
        metadata: { outcome: "success" },
      },
      {
        type: "totpDisable",
        actor: mia.id,
        metadata: { outcome: "success", secondFactor: "totp" },
      },
      { type: "totpEnable", actor: mia.id, metadata: { outcome: "success" } },
      {
        type: "totpReset",
        actor: rootId,
        metadata: { outcome: "success", userId: mia.id },
      },
    ]);
    const signIns = await auditPage(workspace, `?type=login&actorId=${mia.id}`);
    expect(signIns.data.map(summary).reverse()).toEqual([
      {
        type: "login",
        actor: mia.id,
        metadata: {
          email: credentials.email,
          outcome: "success",
          secondFactor: "totp",
        },
      },
      {
        type: "login",
        actor: mia.id,
        metadata: {
          email: credentials.email,
          outcome: "success",
          secondFactor: "recoveryCode",
        },
      },
    ]);
  });

  test("an entry preserves the request's user agent and address verbatim and returns null for missing request information", async () => {
    const workspace = await setUpWorkspace();
    const userAgent = "test-agent/1.0";
    await signIn(workspace.app, "root@example.com", adminPassword, {
      peer: "2001:db8::7",
      headers: { "user-agent": userAgent },
    });
    await signIn(workspace.app, "root@example.com", adminPassword, {
      peer: "203.0.113.9",
    });
    await run(workspace.url, ["break-glass", "--email", "root@example.com"]);
    const [byShell, withoutAgent, withAgent] = (await auditPage(workspace))
      .data;
    expect(
      [byShell, withoutAgent, withAgent].map((entry) => [
        entry?.type,
        entry?.ip,
        entry?.requestInformation,
      ]),
    ).toEqual([
      ["breakGlass", null, null],
      ["login", "203.0.113.9", null],
      ["login", "2001:db8::7", { userAgent }],
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT user_agent FROM auth_audit WHERE id = $1",
      [withAgent?.id],
    );
    expect(rows).toEqual([{ user_agent: userAgent }]);
  });

  test("a sign-out without a session, or with a session that already ended, writes no entry", async () => {
    const workspace = await setUpWorkspace();
    const rootId = await adminId(workspace);
    const signedIn = session(
      await signIn(workspace.app, "root@example.com", adminPassword),
    );
    const token = await personalToken(workspace, workspace.admin, ["read"]);
    const signOut = (as: Credentials = { kind: "anonymous" }) =>
      recorded(workspace, async () => {
        const sent = await send(workspace.app, "POST", "/api/v1/auth/logout", {
          as,
        });
        expect(sent.status).toBe(204);
      });

    expect((await signOut()).entries).toEqual([]);
    expect((await signOut(token)).entries).toEqual([]);
    expect((await signOut(signedIn)).entries).toEqual([
      { type: "logout", actor: rootId, metadata: { outcome: "success" } },
    ]);
    expect((await signOut(signedIn)).entries).toEqual([]);
  });

  test("the database refuses an entry with an unknown action, an unknown outcome, or an actor when it did not succeed", async () => {
    const { pool } = await createDatabase();
    const ada = await insertPerson(pool, "ada");
    const insert = (action: string, outcome: string, actorId: string | null) =>
      pool.query(
        "INSERT INTO auth_audit (action, outcome, actor_id) VALUES ($1, $2, $3)",
        [action, outcome, actorId],
      );
    for (const action of ["tokenCreate", "break-glass"]) {
      await expect(insert(action, "success", null)).rejects.toThrow(
        /auth_audit_known_action/,
      );
    }
    await expect(insert("login", "maybe", null)).rejects.toThrow(
      /auth_audit_known_outcome/,
    );
    for (const outcome of ["failure", "denied"]) {
      await expect(insert("login", outcome, ada)).rejects.toThrow(
        /auth_audit_actor_only_on_success/,
      );
    }
    await expect(insert("login", "success", ada)).resolves.toMatchObject({
      rowCount: 1,
    });
  });
});

async function filterWorkspace() {
  const workspace = await setUpWorkspace();
  const rootId = await adminId(workspace);
  const [setup = ""] = await listed(workspace, "");
  const mia = await insertPerson(workspace.pool, "mia");
  const [
    signedIn = "",
    failed = "",
    refused = "",
    ssoSignedIn = "",
    ssoRefused = "",
    signedOut = "",
    linked = "",
    updated = "",
  ] = await seed(workspace.pool, [
    {
      at: yesterdayAt(0),
      action: "login",
      actor_id: mia,
      user_id: mia,
      ip: "203.0.113.5",
    },
    {
      at: yesterdayAt(10),
      action: "login",
      outcome: "failure",
      user_id: mia,
      ip: "203.0.113.50",
    },
    {
      at: yesterdayAt(20),
      action: "login",
      outcome: "denied",
      user_id: mia,
      ip: "2001:db8::5",
    },
    {
      at: yesterdayAt(30),
      action: "ssoLogin",
      actor_id: mia,
      user_id: mia,
      ip: "::ffff:203.0.113.5",
    },
    { at: yesterdayAt(40), action: "ssoLogin", outcome: "denied" },
    { at: yesterdayAt(50), action: "logout", actor_id: mia, user_id: mia },
    { at: yesterdayAt(60), action: "ssoLink", actor_id: mia, user_id: mia },
    {
      at: yesterdayAt(70),
      action: "userUpdate",
      actor_id: rootId,
      user_id: mia,
    },
  ]);
  return {
    workspace,
    rootId,
    mia,
    ids: {
      setup,
      signedIn,
      failed,
      refused,
      ssoSignedIn,
      ssoRefused,
      signedOut,
      linked,
      updated,
    },
  };
}

describe("GET /audit-entries filters", () => {
  test("type keeps the entries of the listed types, and a type that does not exist is refused", async () => {
    const { workspace, ids } = await filterWorkspace();
    expect(await listed(workspace, "?type=logout,ssoLink")).toEqual([
      ids.linked,
      ids.signedOut,
    ]);
    expect(await listed(workspace, "?type=setup")).toEqual([ids.setup]);
    for (const type of ["login,break-glass", "tokenCreate"]) {
      refusedAsInvalid(
        await send(workspace.app, "GET", `/api/v1/audit-entries?type=${type}`, {
          as: workspace.admin,
        }),
      );
    }
  });

  test("actorId keeps the entries that the actor made", async () => {
    const { workspace, rootId, mia, ids } = await filterWorkspace();
    expect(await listed(workspace, `?actorId=${mia}`)).toEqual([
      ids.linked,
      ids.signedOut,
      ids.ssoSignedIn,
      ids.signedIn,
    ]);
    expect(await listed(workspace, `?actorId=${rootId}`)).toEqual([
      ids.setup,
      ids.updated,
    ]);
  });

  test("ip keeps the entries from exactly that address in any spelling, and a value that is not one address is refused", async () => {
    const { workspace, ids } = await filterWorkspace();
    const at = (ip: string) =>
      listed(workspace, `?ip=${encodeURIComponent(ip)}`);
    expect(await at("203.0.113.5")).toEqual([ids.signedIn]);
    expect(await at("::ffff:203.0.113.5")).toEqual([ids.ssoSignedIn]);
    expect(await at("2001:DB8:0::5")).toEqual([ids.refused]);
    for (const ip of ["203.0.113.500", "203.0.113.0/24", "example.test"]) {
      refusedAsInvalid(
        await send(
          workspace.app,
          "GET",
          `/api/v1/audit-entries?ip=${encodeURIComponent(ip)}`,
          { as: workspace.admin },
        ),
      );
    }
  });

  test("createdAfter keeps the entries after that instant and createdBefore those before it, each given with Z or a UTC offset, and createdAt answers in UTC with Z", async () => {
    const { workspace, ids } = await filterWorkspace();
    const within = (query: Record<string, string>) =>
      listed(workspace, `?${new URLSearchParams(query)}`);
    for (const createdAfter of [
      `${yesterday}T00:50:00Z`,
      `${yesterday}T09:50:00+09:00`,
    ]) {
      expect(await within({ createdAfter })).toEqual([
        ids.setup,
        ids.updated,
        ids.linked,
      ]);
    }
    for (const createdBefore of [
      `${yesterday}T00:20:00.000Z`,
      `${yesterday}T00:05:00-00:15`,
    ]) {
      expect(await within({ createdBefore })).toEqual([
        ids.failed,
        ids.signedIn,
      ]);
    }
    expect(
      await within({
        createdAfter: `${yesterday}T00:00:00Z`,
        createdBefore: `${yesterday}T00:30:00Z`,
      }),
    ).toEqual([ids.refused, ids.failed]);
    const earliest = await auditPage(
      workspace,
      `?${new URLSearchParams({ createdBefore: `${yesterday}T09:10:00+09:00` })}`,
    );
    expect(earliest.data.map((entry) => entry.createdAt)).toEqual([
      `${yesterday}T00:00:00.000000Z`,
    ]);
    for (const query of [
      `createdAfter=${yesterday}T00:00:00`,
      `createdBefore=${yesterday}`,
      `createdBefore=${yesterday}T09:00:00+09:00`,
    ]) {
      refusedAsInvalid(
        await send(workspace.app, "GET", `/api/v1/audit-entries?${query}`, {
          as: workspace.admin,
        }),
      );
    }
  });

  test("createdAfter and createdBefore refuse UTC offsets outside -12:00 through +14:00", async () => {
    const workspace = await setUpWorkspace();
    for (const filter of ["createdAfter", "createdBefore"]) {
      const query = (offset: string) =>
        new URLSearchParams({ [filter]: `${yesterday}T12:00:00${offset}` });
      for (const offset of ["-12:00", "+14:00"]) {
        await auditPage(workspace, `?${query(offset)}`);
      }
      for (const offset of ["-12:01", "+14:01", "+16:00", "+20:00"]) {
        const sent = await send(
          workspace.app,
          "GET",
          `/api/v1/audit-entries?${query(offset)}`,
          { as: workspace.admin },
        );
        refusedAsInvalid(sent);
        expect(sent.body).toMatchObject({
          errors: [{ in: "query", pointer: `/${filter}` }],
        });
      }
    }
  });

  test("createdAfter and createdBefore refuse year 0000 and more than six fractional-second digits", async () => {
    const workspace = await setUpWorkspace();
    for (const filter of ["createdAfter", "createdBefore"]) {
      for (const timestamp of [
        "0001-01-01T00:00:00Z",
        `${yesterday}T12:00:00.123456Z`,
      ]) {
        await auditPage(
          workspace,
          `?${new URLSearchParams({ [filter]: timestamp })}`,
        );
      }
      for (const timestamp of [
        "0000-01-01T00:00:00Z",
        `${yesterday}T12:00:00.1234567Z`,
      ]) {
        const sent = await send(
          workspace.app,
          "GET",
          `/api/v1/audit-entries?${new URLSearchParams({ [filter]: timestamp })}`,
          { as: workspace.admin },
        );
        refusedAsInvalid(sent);
        expect(sent.body).toMatchObject({
          errors: [{ in: "query", pointer: `/${filter}` }],
        });
      }
    }
  });

  test("hideSignIns leaves out successful login and ssoLogin entries and keeps every other entry", async () => {
    const { workspace, ids } = await filterWorkspace();
    const all = await listed(workspace, "");
    expect(all).toHaveLength(Object.keys(ids).length);
    expect(await listed(workspace, "?hideSignIns=false")).toEqual(all);
    expect(await listed(workspace, "?hideSignIns=true")).toEqual(
      all.filter((id) => id !== ids.signedIn && id !== ids.ssoSignedIn),
    );
    refusedAsInvalid(
      await send(workspace.app, "GET", "/api/v1/audit-entries?hideSignIns=1", {
        as: workspace.admin,
      }),
    );
  });
});

test("createdAfter and createdBefore exclude an entry at its own createdAt and distinguish entries 200 microseconds apart", async () => {
  const workspace = await setUpWorkspace();
  const [setup = ""] = await listed(workspace, "");
  const [earlier = "", later = ""] = await seed(workspace.pool, [
    { at: `${yesterday}T00:00:00.000400Z`, action: "logout" },
    { at: `${yesterday}T00:00:00.000600Z`, action: "logout" },
  ]);
  const [entry] = (await auditPage(workspace, "?type=logout")).data;
  expect(entry?.id).toBe(later);
  expect(await listed(workspace, `?createdAfter=${entry?.createdAt}`)).toEqual([
    setup,
  ]);
  expect(await listed(workspace, `?createdBefore=${entry?.createdAt}`)).toEqual(
    [earlier],
  );
  const between = `${yesterday}T00:00:00.000500Z`;
  expect(await listed(workspace, `?createdAfter=${between}`)).toEqual([
    setup,
    later,
  ]);
  expect(await listed(workspace, `?createdBefore=${between}`)).toEqual([
    earlier,
  ]);
});

describe("GET /audit-entries pages", () => {
  test("a cursor for an unknown, expired, or pruned entry gives the same validation error", async () => {
    const workspace = await setUpWorkspace();
    const [id] = await seed(workspace.pool, [
      { at: yesterdayAt(0), action: "logout" },
    ]);
    const cursorError = async (cursor: string) => {
      const sent = await send(
        workspace.app,
        "GET",
        `/api/v1/audit-entries?cursor=${cursor}`,
        { as: workspace.admin },
      );
      refusedAsInvalid(sent);
      expect(sent.body).toMatchObject({
        errors: [
          { in: "query", pointer: "/cursor", detail: "Unknown cursor." },
        ],
      });
    };
    await cursorError(Buffer.from(randomUUID()).toString("base64url"));
    const cursor = Buffer.from(id ?? "").toString("base64url");
    expect(await listed(workspace, `?cursor=${cursor}`)).toEqual([]);
    await workspace.pool.query(
      "UPDATE auth_audit SET at = now() - interval '91 days' WHERE id = $1",
      [id],
    );
    await cursorError(cursor);
    await pruneExpired(database(workspace.pool));
    await cursorError(cursor);
  });

  test("a valid nextCursor followed by punctuation or whitespace is refused", async () => {
    const workspace = await setUpWorkspace();
    await seed(workspace.pool, [{ at: yesterdayAt(0), action: "logout" }]);
    const { nextCursor } = await auditPage(workspace, "?limit=1");
    expect(nextCursor).toBeTruthy();
    expect(
      await listed(workspace, `?type=logout&cursor=${nextCursor}`),
    ).toHaveLength(1);
    for (const suffix of ["!", " "]) {
      refusedAsInvalid(
        await send(
          workspace.app,
          "GET",
          `/api/v1/audit-entries?cursor=${encodeURIComponent(nextCursor + suffix)}`,
          { as: workspace.admin },
        ),
      );
    }
  });

  test("a page holds 50 entries unless limit asks for up to 200, and a limit above 200 is refused", async () => {
    const workspace = await setUpWorkspace();
    const rootId = await adminId(workspace);
    await seed(
      workspace.pool,
      Array.from({ length: 250 }, (_, minute) => ({
        at: yesterdayAt(minute),
        action: "logout" as const,
        actor_id: rootId,
        user_id: rootId,
      })),
    );
    const first = await auditPage(workspace);
    expect([first.data.length, first.nextCursor === null]).toEqual([50, false]);
    expect((await auditPage(workspace, "?limit=200")).data).toHaveLength(200);
    for (const limit of [201, 0]) {
      refusedAsInvalid(
        await send(
          workspace.app,
          "GET",
          `/api/v1/audit-entries?limit=${limit}`,
          { as: workspace.admin },
        ),
      );
    }
  });

  test("following nextCursor returns every entry once, newest first, also when many entries share one time, and an unknown cursor is refused", async () => {
    const workspace = await setUpWorkspace();
    const rootId = await adminId(workspace);
    const [setup = ""] = await listed(workspace, "");
    const entry = (at: string) => ({
      at,
      action: "logout" as const,
      actor_id: rootId,
      user_id: rootId,
    });
    const seeded = await seed(workspace.pool, [
      ...Array.from({ length: 60 }, () => entry(yesterdayAt(30))),
      ...Array.from({ length: 15 }, (_, minute) => entry(yesterdayAt(minute))),
    ]);
    const walked: AuditEntry[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? "" : `&cursor=${cursor}`;
      const next = await auditPage(workspace, `?limit=7${query}`);
      walked.push(...next.data);
      cursor = next.nextCursor;
    } while (cursor !== null);

    const ids = walked.map((entry) => entry.id);
    expect(ids).toHaveLength(seeded.length + 1);
    expect(new Set(ids)).toEqual(new Set([setup, ...seeded]));
    const times = walked.map((entry) => entry.createdAt);
    expect(times).toEqual(times.toSorted().reverse());
    const tied = walked.filter((entry) =>
      entry.createdAt.startsWith(yesterdayAt(30).slice(0, 19)),
    );
    expect(tied).toHaveLength(60);
    expect(tied.map((entry) => entry.id)).toEqual(
      tied
        .map((entry) => entry.id)
        .toSorted()
        .reverse(),
    );

    refusedAsInvalid(
      await send(
        workspace.app,
        "GET",
        `/api/v1/audit-entries?cursor=${Buffer.from("not-an-id").toString("base64url")}`,
        { as: workspace.admin },
      ),
    );
  });
});

describe("who reads the audit log", () => {
  const paths = ["/api/v1/audit-entries", "/api/v1/audit-entry-types"];

  test("a member session, a member token, an agent token, and an admin token without the admin scope get 403 even for an invalid query, and a caller without credentials gets 401", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia", "member", "mia@example.test");
    const coder = await addAgent(workspace, "coder");
    const callers = {
      "member session": mia.credentials,
      "member token": await personalToken(workspace, mia.credentials, [
        ...scopesHeldBy("member"),
      ]),
      "agent token": await agentToken(workspace, coder, [
        ...scopesHeldBy("agent"),
      ]),
      "admin token without the admin scope": await personalToken(
        workspace,
        workspace.admin,
        [...scopesHeldBy("admin")].filter((scope) => scope !== "admin"),
      ),
    };
    for (const path of [...paths, "/api/v1/audit-entries?limit=0"]) {
      for (const [caller, as] of Object.entries(callers)) {
        const sent = await send(workspace.app, "GET", path, { as });
        expect([sent.status, sent.body], `${caller} ${path}`).toMatchObject([
          403,
          { type: "urn:resolay:problem:forbidden" },
        ]);
      }
      const anonymous = await send(workspace.app, "GET", path);
      expect([anonymous.status, anonymous.body], path).toMatchObject([
        401,
        { type: "urn:resolay:problem:unauthenticated" },
      ]);
    }
  });

  test("an admin session and an admin token with the admin scope read both", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, ["admin"]);
    for (const path of paths) {
      for (const as of [workspace.admin, token]) {
        expect((await send(workspace.app, "GET", path, { as })).status).toBe(
          200,
        );
      }
    }
  });
});

test("an entry older than the audit log retention, 90 days unless an admin sets another, is not listed before pruning deletes it, and an invalid stored setting deletes nothing", async () => {
  const workspace = await setUpWorkspace();
  const stored = async (query: string) =>
    (await workspace.pool.query<{ id: string }>(query)).rows.map(
      ({ id }) => id,
    );
  const inserted = await stored(
    "INSERT INTO auth_audit (at, action, outcome) SELECT now() - age, 'logout', 'success' FROM unnest(ARRAY['719 hours', '721 hours', '2161 hours']::interval[]) AS age RETURNING id",
  );
  const logouts =
    "SELECT id FROM auth_audit WHERE action = 'logout' ORDER BY at DESC";
  expect(await listed(workspace, "?type=logout")).toEqual(inserted.slice(0, 2));
  await keepAuditLogFor(workspace, 30);
  expect(await listed(workspace, "?type=logout")).toEqual(inserted.slice(0, 1));
  expect(await stored(logouts)).toEqual(inserted);
  await pruneExpired(database(workspace.pool));
  expect(await stored(logouts)).toEqual(inserted.slice(0, 1));
  await workspace.pool.query(
    `UPDATE workspace SET settings = '{"auditRetentionDays": 0}'`,
  );
  await expect(pruneExpired(database(workspace.pool))).rejects.toThrow();
  expect(await stored(logouts)).toEqual(inserted.slice(0, 1));
});

test("listing and pruning keep entries for 2160 elapsed hours across a daylight saving change", async () => {
  const month = new Date().getUTCMonth();
  const lastMonth = month || 12;
  const nextMonth = ((month + 1) % 12) + 1;
  const timeZone = `STD0DST,M${lastMonth}.1.0,M${nextMonth}.1.0`;
  const testDatabase = await createDatabase(
    "migrated",
    `-c TimeZone=${timeZone}`,
  );
  const settings: Promise<string>[] = [];
  testDatabase.pool.on("connect", (client) => {
    settings.push(
      client
        .query<{ zone: string }>("SELECT current_setting('TimeZone') AS zone")
        .then(({ rows }) => rows[0]?.zone ?? ""),
    );
  });
  const workspace = await setUpWorkspace(testDatabase);
  const { rows } = await workspace.pool.query<{ id: string }>(
    "INSERT INTO auth_audit (at, action, outcome) VALUES (now() - interval '2160 hours 30 minutes', 'logout', 'success'), (now() - interval '2159 hours 30 minutes', 'logout', 'success') RETURNING id",
  );
  const kept = rows[1];
  expect(await listed(workspace, "?type=logout")).toEqual([kept?.id]);
  await pruneExpired(database(workspace.pool));
  const remaining = await workspace.pool.query(
    "SELECT id FROM auth_audit WHERE action = 'logout'",
  );
  expect(remaining.rows).toEqual([kept]);
  expect(settings.length).toBeGreaterThan(0);
  expect(await Promise.all(settings)).toEqual(settings.map(() => timeZone));
});

test(
  `after pruneExpired deleted entries older than an audit log retention of 1 day, ${failureLimits["account-ip"]} recent failed sign-ins for one email from one address still block the next attempt`,
  slow,
  async () => {
    const workspace = await setUpWorkspace();
    const email = "nobody@example.test";
    const peer = "2001:db8:1::1";
    await keepAuditLogFor(workspace, 1);
    await workspace.pool.query(
      "INSERT INTO auth_audit (at, action, outcome, ip, detail) VALUES (now() - interval '25 hours', 'login', 'failure', $1, $2)",
      [peer, { email }],
    );
    for (let n = 0; n < failureLimits["account-ip"]; n++) {
      const refused = await signIn(workspace.app, email, "wrong password", {
        peer,
      });
      expect(refused.status).toBe(401);
    }
    await pruneExpired(database(workspace.pool));
    const { rows } = await workspace.pool.query<{ failures: number }>(
      "SELECT count(*)::int AS failures FROM auth_audit WHERE action = 'login' AND outcome = 'failure'",
    );
    expect(rows).toEqual([{ failures: failureLimits["account-ip"] }]);
    const blocked = await signIn(workspace.app, email, "wrong password", {
      peer,
    });
    expect(blocked.status).toBe(429);
  },
);

test("GET /audit-entry-types lists every type in declaration order with a description, and the database accepts exactly those types", async () => {
  const workspace = await setUpWorkspace();
  const sent = await send(workspace.app, "GET", "/api/v1/audit-entry-types", {
    as: workspace.admin,
  });
  expect(sent.status).toBe(200);
  const { data } = sent.body as {
    data: { type: string; description: string }[];
  };
  expect(data).toEqual(
    Object.entries(auditEntryTypes).map(([type, description]) => ({
      type,
      description,
    })),
  );
  expect(data.filter((entry) => entry.description.trim() === "")).toEqual([]);
  const { rows } = await workspace.pool.query<{ definition: string }>(
    "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'auth_audit_known_action'",
  );
  const accepted = [...(rows[0]?.definition ?? "").matchAll(/'([^']+)'/g)].map(
    (match) => match[1],
  );
  expect(accepted).toEqual(data.map((entry) => entry.type));
});

test("an entry has exactly id, type, createdAt, actor, ip, metadata, and requestInformation, and its metadata is the stored detail with outcome, userId, and providerId taken from the entry", async () => {
  const workspace = await setUpWorkspace();
  const rootId = await adminId(workspace);
  const mia = await insertPerson(workspace.pool, "mia");
  const providerId = randomUUID();
  const [changed] = await seed(workspace.pool, [
    {
      at: yesterdayAt(0),
      action: "userUpdate",
      actor_id: rootId,
      user_id: mia,
      provider_id: providerId,
      ip: "203.0.113.5",
      user_agent: "test-agent/2.0",
      detail: {
        role: "admin",
        outcome: "failure",
        userId: rootId,
        providerId: "elsewhere",
      },
    },
  ]);
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/audit-entries?type=userUpdate",
    { as: workspace.admin },
  );
  const [item] = (sent.body as { data: Record<string, unknown>[] }).data;
  expect(Object.keys(item ?? {}).sort()).toEqual([
    "actor",
    "createdAt",
    "id",
    "ip",
    "metadata",
    "requestInformation",
    "type",
  ]);
  expect(item).toEqual({
    id: changed,
    type: "userUpdate",
    createdAt: `${yesterday}T00:00:00.000000Z`,
    actor: {
      id: rootId,
      kind: "human",
      handle: "root",
      displayName: "Root",
      ownerId: null,
      deactivatedAt: null,
    },
    ip: "203.0.113.5",
    metadata: { role: "admin", outcome: "success", userId: mia, providerId },
    requestInformation: { userAgent: "test-agent/2.0" },
  });
});
