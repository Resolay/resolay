import { User } from "@resolay/schema";
import { describe, expect, test, vi } from "vitest";
import { passwordHashOptions, verifyPassword } from "../src/auth/secrets.ts";
import { failureLimits } from "../src/auth/throttle.ts";
import { publicUrl, send, session, type TestApp } from "./client.ts";
import {
  addIdentityProvider,
  addUser,
  adminId,
  adminPassword,
  duringBreakGlass,
  memberPassword,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

vi.mock("../src/auth/secrets.ts", async (importOriginal) => {
  const secrets =
    await importOriginal<typeof import("../src/auth/secrets.ts")>();
  return { ...secrets, verifyPassword: vi.fn(secrets.verifyPassword) };
});

const failureLimit = failureLimits["account-ip"];

const login = (email: string, password: string) => ({
  body: { email, password },
});

describe("password sign-in", () => {
  test("stores passwords as argon2id with the OWASP minimum parameters", async () => {
    const { pool } = await setUpWorkspace();
    const { rows } = await pool.query("SELECT password_hash FROM app_user");
    const { memoryCost, timeCost, parallelism } = passwordHashOptions;
    expect(rows[0].password_hash).toMatch(
      new RegExp(
        `^\\$argon2id\\$v=19\\$m=${memoryCost},t=${timeCost},p=${parallelism}\\$`,
      ),
    );
    expect(passwordHashOptions).toEqual({
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
  });

  test("the right password starts a session whose cookie is HttpOnly, Secure, and SameSite=Lax", async () => {
    const { app } = await setUpWorkspace();
    const sent = await send(
      app,
      "POST",
      "/api/v1/auth/login",
      login("ROOT@example.com", adminPassword),
    );
    expect(sent.status).toBe(200);
    expect(User.parse(sent.body).handle).toBe("root");
    const cookie = sent.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    const me = await send(app, "GET", "/api/v1/me", { as: session(sent) });
    expect(me.status).toBe(200);
  });

  test(`a parallel burst of wrong passwords records at most ${failureLimit} failures and blocks the rest`, async () => {
    const { app, pool } = await setUpWorkspace();
    const burst = await Promise.all(
      Array.from({ length: failureLimit + 6 }, () =>
        send(
          app,
          "POST",
          "/api/v1/auth/login",
          login("root@example.com", "wrong password"),
        ),
      ),
    );
    const statuses = burst.map((sent) => sent.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(
      failureLimit,
    );
    expect(statuses.filter((status) => status === 429)).toHaveLength(6);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM auth_audit WHERE action = 'login' AND outcome = 'failure'",
    );
    expect(rows[0].n).toBe(failureLimit);
  });

  test(`after ${failureLimit} failures in 15 minutes even the right password is refused with Retry-After`, async () => {
    const { app } = await setUpWorkspace();
    for (let attempt = 0; attempt < failureLimit; attempt++) {
      const sent = await send(
        app,
        "POST",
        "/api/v1/auth/login",
        login("root@example.com", "wrong password"),
      );
      expect(sent.status).toBe(401);
    }
    const blocked = await send(
      app,
      "POST",
      "/api/v1/auth/login",
      login("root@example.com", adminPassword),
    );
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(14 * 60);
    expect(retryAfter).toBeLessThanOrEqual(15 * 60);
  });

  test("failures older than 15 minutes no longer block", async () => {
    const { app, pool } = await setUpWorkspace();
    for (let attempt = 0; attempt < failureLimit; attempt++) {
      await send(
        app,
        "POST",
        "/api/v1/auth/login",
        login("root@example.com", "wrong password"),
      );
    }
    await pool.query("UPDATE auth_audit SET at = at - interval '16 minutes'");
    const sent = await send(
      app,
      "POST",
      "/api/v1/auth/login",
      login("root@example.com", adminPassword),
    );
    expect(sent.status).toBe(200);
  });

  test("logout ends the session", async () => {
    const { app, admin } = await setUpWorkspace();
    const out = await send(app, "POST", "/api/v1/auth/logout", { as: admin });
    expect(out.status).toBe(204);
    const me = await send(app, "GET", "/api/v1/me", { as: admin });
    expect(me.status).toBe(401);
  });

  test("an expired session is refused", async () => {
    const { app, admin, pool } = await setUpWorkspace();
    await pool.query("UPDATE web_session SET expires_at = now()");
    const me = await send(app, "GET", "/api/v1/me", { as: admin });
    expect(me.status).toBe(401);
  });

  test("using a session slides its expiry to 30 days from now", async () => {
    const { app, admin, pool } = await setUpWorkspace();
    await pool.query(
      "UPDATE web_session SET expires_at = now() + interval '2 days'",
    );
    await send(app, "GET", "/api/v1/me", { as: admin });
    const { rows } = await pool.query(
      "SELECT expires_at > now() + interval '29 days' AS renewed FROM web_session",
    );
    expect(rows[0].renewed).toBe(true);
  });
});

async function adminsOnly(workspace: Workspace): Promise<void> {
  await addIdentityProvider(workspace);
  const policy = await send(
    workspace.app,
    "PATCH",
    "/api/v1/admin/auth-policy",
    { as: workspace.admin, body: { localLogin: "admins" } },
  );
  expect(policy.body).toEqual({ localLogin: "admins", breakGlass: false });
}

async function lastLoginDetail(workspace: Workspace, email: string) {
  const { rows } = await workspace.pool.query(
    "SELECT outcome, detail FROM auth_audit WHERE action = 'login' AND detail->>'email' = $1 ORDER BY id DESC LIMIT 1",
    [email],
  );
  return rows[0];
}

async function rawLogin(app: TestApp, email: string, password: string) {
  const response = await app.request("/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: publicUrl.origin },
    body: JSON.stringify({ email, password }),
  });
  return {
    status: response.status,
    headers: [...response.headers],
    body: await response.text(),
  };
}

async function loginAudit(workspace: Workspace, email: string) {
  const { rows } = await workspace.pool.query(
    "SELECT outcome, user_id, detail->>'reason' AS reason FROM auth_audit WHERE action = 'login' AND detail->>'email' = $1",
    [email],
  );
  return rows;
}

async function workspaceWithEveryFailureCause() {
  const workspace = await setUpWorkspace();
  const member = await addUser(workspace, "mia", "member", "mia@example.test");
  const otherAdmin = await addUser(
    workspace,
    "ada",
    "admin",
    "ada@example.test",
  );
  const suspended = await addUser(
    workspace,
    "sam",
    "admin",
    "sam@example.test",
  );
  const passwordless = await addUser(
    workspace,
    "pat",
    "admin",
    "pat@example.test",
  );
  await send(workspace.app, "PATCH", `/api/v1/users/${suspended.id}`, {
    as: workspace.admin,
    body: { deactivated: true },
  });
  await workspace.pool.query(
    "UPDATE app_user SET password_hash = NULL WHERE actor_id = $1",
    [passwordless.id],
  );
  await adminsOnly(workspace);
  return {
    workspace,
    causes: [
      {
        cause: "an unknown email",
        email: "nobody@example.test",
        password: memberPassword,
        audit: { outcome: "failure", user_id: null, reason: null },
      },
      {
        cause: "a wrong password",
        email: "mia@example.test",
        password: "not the password",
        audit: { outcome: "failure", user_id: member.id, reason: null },
      },
      {
        cause: "an account without a password",
        email: "pat@example.test",
        password: memberPassword,
        audit: { outcome: "failure", user_id: passwordless.id, reason: null },
      },
      {
        cause: "a suspended account",
        email: "sam@example.test",
        password: memberPassword,
        audit: {
          outcome: "denied",
          user_id: suspended.id,
          reason: "deactivated",
        },
      },
      {
        cause: "a member while password sign-in is admins-only",
        email: "mia@example.test",
        password: memberPassword,
        audit: {
          outcome: "denied",
          user_id: member.id,
          reason: "local-login-disabled",
        },
      },
      {
        cause: "an admin while break-glass is off and a provider is enabled",
        email: "ada@example.test",
        password: memberPassword,
        audit: {
          outcome: "denied",
          user_id: otherAdmin.id,
          reason: "break-glass-off",
        },
      },
      {
        cause:
          "the break-glass admin while break-glass is off and a provider is enabled",
        email: "root@example.com",
        password: adminPassword,
        audit: {
          outcome: "denied",
          user_id: await adminId(workspace),
          reason: "break-glass-off",
        },
      },
    ],
  };
}

describe("a refused password sign-in", () => {
  test("every cause gets the same status, headers, and body bytes, checks the password once, and audits the real reason", async () => {
    const { workspace, causes } = await workspaceWithEveryFailureCause();
    const answers = [];
    for (const { cause, email, password, audit } of causes) {
      vi.mocked(verifyPassword).mockClear();
      const answer = await rawLogin(workspace.app, email, password);
      expect(vi.mocked(verifyPassword), cause).toHaveBeenCalledOnce();
      const audited = await loginAudit(workspace, email);
      expect(audited.at(-1), cause).toEqual(audit);
      answers.push({ cause, answer });
    }
    for (const { cause, answer } of answers) {
      expect(answer.status, cause).toBe(401);
      expect(answer.headers, cause).toEqual(answers[0]?.answer.headers);
      expect(answer.body, cause).toBe(answers[0]?.answer.body);
    }
    expect(answers[0]?.answer.headers).toContainEqual([
      "content-type",
      "application/problem+json",
    ]);
    expect(
      answers[0]?.answer.headers.some(([name]) => name === "set-cookie"),
    ).toBe(false);
    expect(JSON.parse(answers[0]?.answer.body ?? "")).toMatchObject({
      type: "urn:resolay:problem:invalid-credentials",
    });
  });

  test(`every cause counts toward the limit of ${failureLimit} failures`, async () => {
    const { workspace, causes } = await workspaceWithEveryFailureCause();
    for (const { cause, email, password } of causes) {
      for (let attempt = 0; attempt < failureLimit; attempt++) {
        const sent = await rawLogin(workspace.app, email, password);
        expect(sent.status, cause).toBe(401);
      }
      const blocked = await rawLogin(workspace.app, email, password);
      expect(blocked.status, cause).toBe(429);
      await workspace.pool.query("DELETE FROM auth_audit");
    }
  }, 30_000);
});

describe("the local login policy", () => {
  test("during break-glass an admin and the break-glass admin sign in with a password under either policy, audited as break-glass", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "ada", "admin", "ada@example.test");
    await addIdentityProvider(workspace);
    const breakGlass = duringBreakGlass(workspace);
    for (const localLogin of ["all", "admins"] as const) {
      await send(breakGlass.app, "PATCH", "/api/v1/admin/auth-policy", {
        as: workspace.admin,
        body: { localLogin },
      });
      for (const [email, password] of [
        ["ada@example.test", memberPassword],
        ["root@example.com", adminPassword],
      ] as const) {
        vi.mocked(verifyPassword).mockClear();
        const sent = await send(
          breakGlass.app,
          "POST",
          "/api/v1/auth/login",
          login(email, password),
        );
        expect(sent.status, `${email} under ${localLogin}`).toBe(200);
        expect(vi.mocked(verifyPassword)).toHaveBeenCalledOnce();
        expect(await lastLoginDetail(workspace, email)).toEqual({
          outcome: "success",
          detail: { email, breakGlass: true },
        });
      }
    }
  });

  test("with no identity provider enabled an admin signs in with a password while break-glass is off, not audited as break-glass", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "ada", "admin", "ada@example.test");
    await addIdentityProvider(workspace, "dormant", false);
    for (const [email, password] of [
      ["ada@example.test", memberPassword],
      ["root@example.com", adminPassword],
    ] as const) {
      const sent = await send(
        workspace.app,
        "POST",
        "/api/v1/auth/login",
        login(email, password),
      );
      expect(sent.status, email).toBe(200);
      expect(await lastLoginDetail(workspace, email)).toEqual({
        outcome: "success",
        detail: { email },
      });
    }
  });

  test("a member's password sign-in during break-glass is not audited as break-glass", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "mia", "member", "mia@example.test");
    await addIdentityProvider(workspace);
    const sent = await send(
      duringBreakGlass(workspace).app,
      "POST",
      "/api/v1/auth/login",
      login("mia@example.test", memberPassword),
    );
    expect(sent.status).toBe(200);
    expect(await lastLoginDetail(workspace, "mia@example.test")).toEqual({
      outcome: "success",
      detail: { email: "mia@example.test" },
    });
  });

  test("the unauthenticated instance answer names no policy and says only whether members may use a password, the same during break-glass", async () => {
    const workspace = await setUpWorkspace();
    const instance = async () => {
      const [off, on] = await Promise.all(
        [workspace, duringBreakGlass(workspace)].map(({ app }) =>
          send(app, "GET", "/api/v1/instance"),
        ),
      );
      expect(on?.body).toEqual(off?.body);
      return off?.body as Record<string, unknown>;
    };
    const noProvider = await instance();
    expect(Object.keys(noProvider).sort()).toEqual([
      "emailConfigured",
      "passwordSignIn",
      "setupComplete",
      "ssoProviders",
      "vapidPublicKey",
      "workspaceName",
    ]);
    expect(noProvider.passwordSignIn).toBe(true);
    await addIdentityProvider(workspace, "first");
    expect((await instance()).passwordSignIn).toBe(true);
    await adminsOnly(workspace);
    const admins = await instance();
    expect(admins).toEqual({
      ...noProvider,
      ssoProviders: expect.any(Array),
      passwordSignIn: false,
    });
    await workspace.pool.query("UPDATE identity_provider SET enabled = false");
    expect((await instance()).passwordSignIn).toBe(true);
  });

  test("an admin reads the policy and whether break-glass is on", async () => {
    const workspace = await setUpWorkspace();
    const read = (app: TestApp) =>
      send(app, "GET", "/api/v1/admin/auth-policy", { as: workspace.admin });
    const off = await read(workspace.app);
    expect([off.status, off.body]).toEqual([
      200,
      { localLogin: "all", breakGlass: false },
    ]);
    await adminsOnly(workspace);
    const on = await read(duringBreakGlass(workspace).app);
    expect([on.status, on.body]).toEqual([
      200,
      { localLogin: "admins", breakGlass: true },
    ]);
  });

  test("a signed-in caller reads the policy from the workspace", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia", "member", "mia@example.test");
    const before = await send(workspace.app, "GET", "/api/v1/workspace", {
      as: mia.credentials,
    });
    expect(before.body).toMatchObject({ localLogin: "all" });
    await adminsOnly(workspace);
    const after = await send(workspace.app, "GET", "/api/v1/workspace", {
      as: mia.credentials,
    });
    expect(after.body).toMatchObject({ localLogin: "admins" });
  });

  test("members cannot change the policy", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await send(
      workspace.app,
      "PATCH",
      "/api/v1/admin/auth-policy",
      {
        as: mia.credentials,
        body: { localLogin: "admins" },
      },
    );
    expect(sent.status).toBe(403);
  });
});

describe("cookie requests and the Origin header", () => {
  test("a state-changing cookie request from another origin is refused", async () => {
    const { app, admin } = await setUpWorkspace();
    const sent = await send(app, "POST", "/api/v1/me/tokens", {
      as: admin,
      origin: "https://evil.example",
      body: { name: "x", scopes: ["read"] },
    });
    expect(sent.status).toBe(403);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:origin-mismatch",
    });
  });

  test("a state-changing cookie request without an Origin header is refused", async () => {
    const { app, admin } = await setUpWorkspace();
    const sent = await send(app, "POST", "/api/v1/me/tokens", {
      as: admin,
      origin: null,
      body: { name: "x", scopes: ["read"] },
    });
    expect(sent.status).toBe(403);
  });

  test("bearer requests need no Origin header", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, ["admin"]);
    const sent = await send(
      workspace.app,
      "PATCH",
      "/api/v1/admin/auth-policy",
      {
        as: token,
        origin: null,
        body: { localLogin: "all" },
      },
    );
    expect(sent.status).toBe(200);
  });

  test("using a session that is due for renewal re-issues its cookie", async () => {
    const { app, admin, pool } = await setUpWorkspace();
    const fresh = await send(app, "GET", "/api/v1/me", { as: admin });
    expect(fresh.headers.get("set-cookie")).toBeNull();
    await pool.query(
      "UPDATE web_session SET expires_at = now() + interval '2 days'",
    );
    const renewed = await send(app, "GET", "/api/v1/me", { as: admin });
    expect(renewed.headers.get("set-cookie")).toMatch(/Max-Age=2592000/);
  });

  test("malformed JSON is a validation problem, not a server error", async () => {
    const { app } = await setUpWorkspace();
    const response = await app.request("/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "urn:resolay:problem:validation",
    });
  });

  test("reads with a cookie need no Origin header", async () => {
    const { app, admin } = await setUpWorkspace();
    const sent = await send(app, "GET", "/api/v1/me", {
      as: admin,
      origin: null,
    });
    expect(sent.status).toBe(200);
  });
});
