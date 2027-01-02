import { User } from "@resolay/schema";
import { describe, expect, test, vi } from "vitest";
import { passwordHashOptions, verifyPassword } from "../src/auth/secrets.ts";
import {
  signInFailureLimit as failureLimit,
  signInFailureWindowMinutes as windowMinutes,
} from "../src/auth/throttle.ts";
import {
  appFor,
  type Credentials,
  publicUrl,
  send,
  session,
  type TestApp,
} from "./client.ts";
import {
  addIdentityProvider,
  addUser,
  adminId,
  adminPassword,
  memberPassword,
  passwordSignInNow,
  personalToken,
  setUpWorkspace,
  turnPasswordSignInOff,
  type Workspace,
} from "./fixtures.ts";

vi.unmock("@node-rs/argon2");
vi.mock("../src/auth/secrets.ts", async (importOriginal) => {
  const secrets =
    await importOriginal<typeof import("../src/auth/secrets.ts")>();
  return { ...secrets, verifyPassword: vi.fn(secrets.verifyPassword) };
});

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

  test(`after ${failureLimit} failures in ${windowMinutes} minutes even the right password is refused with Retry-After`, async () => {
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
    expect(retryAfter).toBeGreaterThan((windowMinutes - 1) * 60);
    expect(retryAfter).toBeLessThanOrEqual(windowMinutes * 60);
  });

  test(`failures older than ${windowMinutes} minutes no longer block`, async () => {
    const { app, pool } = await setUpWorkspace();
    for (let attempt = 0; attempt < failureLimit; attempt++) {
      await send(
        app,
        "POST",
        "/api/v1/auth/login",
        login("root@example.com", "wrong password"),
      );
    }
    await pool.query(
      "UPDATE auth_audit SET at = at - make_interval(mins => $1)",
      [windowMinutes + 1],
    );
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

  test("a new session stores one end in both columns, 30 days after it was opened, and GET /me answers it for the session and null for a token", async () => {
    const workspace = await setUpWorkspace();
    const { rows } = await workspace.pool.query<{ ends_at: Date }>(
      "SELECT ends_at FROM web_session WHERE ends_at = expires_at AND ends_at = created_at + interval '30 days'",
    );
    expect(rows).toHaveLength(1);
    const me = await send(workspace.app, "GET", "/api/v1/me", {
      as: workspace.admin,
    });
    expect(me.body).toMatchObject({
      session: { endsAt: rows[0]?.ends_at.toISOString() },
    });
    const withToken = await send(workspace.app, "GET", "/api/v1/me", {
      as: await personalToken(workspace, workspace.admin, ["read"]),
    });
    expect(withToken.body).toMatchObject({ session: null });
  });

  test("using a session neither moves its expiry nor sets its cookie again", async () => {
    const { app, admin, pool } = await setUpWorkspace();
    const expiry = async () =>
      (await pool.query("SELECT expires_at FROM web_session")).rows;
    await pool.query(
      "UPDATE web_session SET expires_at = now() + interval '2 days'",
    );
    const dueForTheFormerRenewal = await expiry();
    const me = await send(app, "GET", "/api/v1/me", { as: admin });
    expect(me.status).toBe(200);
    expect(me.headers.get("set-cookie")).toBeNull();
    expect(await expiry()).toEqual(dueForTheFormerRenewal);
  });

  test("GET /me answers the expiry of a session when it comes before the fixed end", async () => {
    const { app, admin, pool } = await setUpWorkspace();
    const { rows } = await pool.query<{ expires_at: Date }>(
      "UPDATE web_session SET expires_at = now() + interval '2 days' RETURNING expires_at",
    );
    const me = await send(app, "GET", "/api/v1/me", { as: admin });
    expect(me.body).toMatchObject({
      session: { endsAt: rows[0]?.expires_at.toISOString() },
    });
  });

  test("a renewal by a server of the previous version leaves the fixed end, GET /me still answers it, and the session is refused once it has passed", async () => {
    const { app, admin, pool } = await setUpWorkspace();
    const renewLikeThePreviousVersion = () =>
      pool.query<{ ends_at: Date }>(
        "UPDATE web_session SET expires_at = now() + interval '30 days' RETURNING ends_at",
      );
    await pool.query(
      "UPDATE web_session SET ends_at = now() + interval '1 day'",
    );
    const { rows } = await renewLikeThePreviousVersion();
    const me = await send(app, "GET", "/api/v1/me", { as: admin });
    expect(me.body).toMatchObject({
      session: { endsAt: rows[0]?.ends_at.toISOString() },
    });

    await pool.query("UPDATE web_session SET ends_at = now()");
    await renewLikeThePreviousVersion();
    const afterTheEnd = await send(app, "GET", "/api/v1/me", { as: admin });
    expect(afterTheEnd.status).toBe(401);
  });
});

async function lastLoginDetail(workspace: Workspace, email: string) {
  const { rows } = await workspace.pool.query(
    "SELECT outcome, detail FROM auth_audit WHERE action = 'login' AND detail->>'email' = $1 ORDER BY id DESC LIMIT 1",
    [email],
  );
  return rows[0];
}

async function rawLogin(
  app: TestApp,
  email: string,
  password: string,
  peer?: string,
) {
  const response = await app.request(
    "/api/v1/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: publicUrl.origin },
      body: JSON.stringify({ email, password }),
    },
    peer === undefined
      ? undefined
      : { incoming: { socket: { remoteAddress: peer } } },
  );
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
  await turnPasswordSignInOff(workspace);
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
        cause: "a member while password sign-in is off",
        email: "mia@example.test",
        password: memberPassword,
        audit: {
          outcome: "denied",
          user_id: member.id,
          reason: "local-login-disabled",
        },
      },
      {
        cause: "an admin while password sign-in is off",
        email: "ada@example.test",
        password: memberPassword,
        audit: {
          outcome: "denied",
          user_id: otherAdmin.id,
          reason: "local-login-disabled",
        },
      },
      {
        cause: "the break-glass admin while password sign-in is off",
        email: "root@example.com",
        password: adminPassword,
        audit: {
          outcome: "denied",
          user_id: await adminId(workspace),
          reason: "local-login-disabled",
        },
      },
    ],
  };
}

describe("a refused password sign-in", () => {
  test("every cause gets the same status, headers, and body bytes, checks the password once, and audits the real reason", async () => {
    const { workspace, causes } = await workspaceWithEveryFailureCause();
    const instant = new Date();
    const app = appFor(workspace, { now: () => instant });
    const answers = [];
    for (const [
      visitor,
      { cause, email, password, audit },
    ] of causes.entries()) {
      vi.mocked(verifyPassword).mockClear();
      const answer = await rawLogin(
        app,
        email,
        password,
        `2001:db8:${visitor + 1}::1`,
      );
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

const passwordUsers = [
  ["an admin", "ada@example.test", memberPassword],
  ["a member", "mia@example.test", memberPassword],
  ["the break-glass admin", "root@example.com", adminPassword],
] as const;

async function workspaceWithPasswordUsers(): Promise<Workspace> {
  const workspace = await setUpWorkspace();
  await addUser(workspace, "ada", "admin", "ada@example.test");
  await addUser(workspace, "mia", "member", "mia@example.test");
  return workspace;
}

function setPasswordSignIn(
  workspace: Workspace,
  passwordSignIn: boolean,
  as: Credentials = workspace.admin,
) {
  return send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
    as,
    body: { passwordSignIn },
  });
}

describe("the password sign-in switch", () => {
  test("while it is on, admins and members alike sign in with a password, with or without an enabled identity provider", async () => {
    const workspace = await workspaceWithPasswordUsers();
    for (const providerEnabled of [false, true]) {
      if (providerEnabled) await addIdentityProvider(workspace);
      for (const [who, email, password] of passwordUsers) {
        const sent = await send(
          workspace.app,
          "POST",
          "/api/v1/auth/login",
          login(email, password),
        );
        expect(sent.status, `${who}, provider ${providerEnabled}`).toBe(200);
        expect(await lastLoginDetail(workspace, email)).toEqual({
          outcome: "success",
          detail: { email },
        });
      }
    }
  });

  test("while it is off, nobody signs in with a password, admins and the break-glass admin included", async () => {
    const workspace = await workspaceWithPasswordUsers();
    await turnPasswordSignInOff(workspace);
    for (const [who, email, password] of passwordUsers) {
      const sent = await send(
        workspace.app,
        "POST",
        "/api/v1/auth/login",
        login(email, password),
      );
      expect(sent.status, who).toBe(401);
      expect(await lastLoginDetail(workspace, email)).toEqual({
        outcome: "denied",
        detail: { email, reason: "local-login-disabled" },
      });
    }
  });

  test("turning it back on lets everyone sign in with a password again, and each change is audited", async () => {
    const workspace = await workspaceWithPasswordUsers();
    await turnPasswordSignInOff(workspace);
    const on = await setPasswordSignIn(workspace, true);
    expect([on.status, on.body]).toMatchObject([
      200,
      { passwordSignIn: true, sessionsEnded: 0 },
    ]);
    for (const [who, email, password] of passwordUsers) {
      const sent = await send(
        workspace.app,
        "POST",
        "/api/v1/auth/login",
        login(email, password),
      );
      expect(sent.status, who).toBe(200);
    }
    const { rows } = await workspace.pool.query(
      "SELECT user_id, detail FROM auth_audit WHERE action = 'setPolicy' ORDER BY id",
    );
    expect(rows).toEqual([
      {
        user_id: await adminId(workspace),
        detail: { passwordSignIn: false, sessionsEnded: 0 },
      },
      {
        user_id: await adminId(workspace),
        detail: { passwordSignIn: true, sessionsEnded: 0 },
      },
    ]);
  });

  test("turning it off is refused while no identity provider is enabled, even with a disabled one, and changes nothing", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace, "dormant", false);
    const sent = await setPasswordSignIn(workspace, false);
    expect(sent.status).toBe(409);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:sign-in-lockout",
    });
    expect(await passwordSignInNow(workspace)).toBe(true);
  });

  test("the unauthenticated instance answer says whether password sign-in is on", async () => {
    const workspace = await setUpWorkspace();
    const instance = async () =>
      (await send(workspace.app, "GET", "/api/v1/instance")).body as Record<
        string,
        unknown
      >;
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
    await turnPasswordSignInOff(workspace);
    const off = await instance();
    expect(off).toEqual({
      ...noProvider,
      ssoProviders: expect.any(Array),
      passwordSignIn: false,
    });
  });

  test("an owner reads the switch, the sessions that turning it off ends, and whether it can be turned off", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "mia", "member", "mia@example.test");
    const read = () =>
      send(workspace.app, "GET", "/api/v1/admin/auth-policy", {
        as: workspace.admin,
      });
    const on = await read();
    expect([on.status, on.body]).toEqual([
      200,
      {
        passwordSignIn: true,
        passwordSessions: { sessions: 2, people: 2, includesYours: true },
        canTurnOffPasswordSignIn: false,
      },
    ]);
    await turnPasswordSignInOff(workspace);
    const off = await read();
    expect([off.status, off.body]).toEqual([
      200,
      {
        passwordSignIn: false,
        passwordSessions: { sessions: 0, people: 0, includesYours: false },
        canTurnOffPasswordSignIn: true,
      },
    ]);
  });

  test("a signed-in caller reads the switch from the workspace", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia", "member", "mia@example.test");
    const before = await send(workspace.app, "GET", "/api/v1/workspace", {
      as: mia.credentials,
    });
    expect(before.body).toMatchObject({ passwordSignIn: true });
    await turnPasswordSignInOff(workspace);
    const after = await send(workspace.app, "GET", "/api/v1/workspace", {
      as: mia.credentials,
    });
    expect(after.body).toMatchObject({ passwordSignIn: false });
  });

  test("members cannot change the switch", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace);
    const mia = await addUser(workspace, "mia");
    const sent = await setPasswordSignIn(workspace, false, mia.credentials);
    expect(sent.status).toBe(403);
    expect(await passwordSignInNow(workspace)).toBe(true);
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
        body: { passwordSignIn: true },
      },
    );
    expect(sent.status).toBe(200);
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
