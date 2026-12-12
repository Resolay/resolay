import { User } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { passwordHashOptions } from "../src/auth/secrets.ts";
import { failureLimit } from "../src/auth/throttle.ts";
import { send, session } from "./client.ts";
import {
  addIdentityProvider,
  addUser,
  adminPassword,
  memberPassword,
  personalToken,
  setUpWorkspace,
} from "./fixtures.ts";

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

  test("a wrong password and an unknown email get the same answer", async () => {
    const { app } = await setUpWorkspace();
    const wrong = await send(
      app,
      "POST",
      "/api/v1/auth/login",
      login("root@example.com", "not the password"),
    );
    const unknown = await send(
      app,
      "POST",
      "/api/v1/auth/login",
      login("nobody@example.com", "not the password"),
    );
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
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

describe("the local login policy", () => {
  test("admins-only refuses members and still admits admins", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    await addUser(workspace, "mia");
    await addIdentityProvider(workspace);
    const policy = await send(app, "PATCH", "/api/v1/admin/auth-policy", {
      as: admin,
      body: { localLogin: "admins" },
    });
    expect(policy.body).toEqual({ localLogin: "admins" });

    const member = await send(
      app,
      "POST",
      "/api/v1/auth/login",
      login("mia@example.com", memberPassword),
    );
    expect(member.status).toBe(403);
    expect(member.body).toMatchObject({
      type: "urn:resolay:problem:local-login-disabled",
    });
    const root = await send(
      app,
      "POST",
      "/api/v1/auth/login",
      login("root@example.com", adminPassword),
    );
    expect(root.status).toBe(200);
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
