import { describe, expect, test, vi } from "vitest";
import { runAdmin, UsageError } from "../src/cli/admin.ts";
import type { Config } from "../src/config.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import {
  appFor,
  loopbackAllowed,
  publicUrl,
  secretKey,
  send,
} from "./client.ts";
import { createDatabase } from "./database.ts";
import {
  addIdentityProvider,
  addUser,
  adminPassword,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { newTask, person, readTask } from "./task-fixtures.ts";

function configFor(url: string): Config {
  return {
    databaseUrl: url,
    publicUrl,
    secretKey,
    role: "all",
    egressAllow: loopbackAllowed,
    setupToken: null,
    trustedProxies: parseTrustedProxies(undefined),
    migrateOnStart: false,
    databaseConnectRetry: { attempts: 1, waitSeconds: 0 },
    email: null,
    port: 0,
  };
}

async function run(url: string, argv: string[]): Promise<string> {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await runAdmin(configFor(url), argv);
    return write.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    write.mockRestore();
  }
}

function printedPassword(output: string): string {
  return /Password: (\S+)/.exec(output)?.[1] ?? "";
}

describe("resolay-server admin", () => {
  test("create in setup mode makes the break-glass admin, who can then sign in", async () => {
    const testDatabase = await createDatabase();
    const output = await run(testDatabase.url, [
      "create",
      "--email",
      "ops@example.com",
      "--handle",
      "ops",
    ]);
    expect(output).toMatch(/break-glass admin/);
    const login = await send(
      appFor(testDatabase),
      "POST",
      "/api/v1/auth/login",
      {
        body: { email: "ops@example.com", password: printedPassword(output) },
      },
    );
    expect(login.body).toMatchObject({ breakGlass: true, role: "admin" });
  });

  test("create after setup makes an ordinary admin", async () => {
    const workspace = await setUpWorkspace();
    await run(workspace.url, [
      "create",
      "--email",
      "ops@example.com",
      "--handle",
      "ops",
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT role, break_glass FROM app_user WHERE email = 'ops@example.com'",
    );
    expect(rows[0]).toEqual({ role: "admin", break_glass: false });
  });

  test("reset-password replaces the password and ends existing sessions", async () => {
    const workspace = await setUpWorkspace();
    const output = await run(workspace.url, [
      "reset-password",
      "--email",
      "root@example.com",
    ]);
    const me = await send(workspace.app, "GET", "/api/v1/me", {
      as: workspace.admin,
    });
    expect(me.status).toBe(401);
    const oldPassword = await send(
      workspace.app,
      "POST",
      "/api/v1/auth/login",
      {
        body: { email: "root@example.com", password: adminPassword },
      },
    );
    expect(oldPassword.status).toBe(401);
    const newPassword = await send(
      workspace.app,
      "POST",
      "/api/v1/auth/login",
      {
        body: { email: "root@example.com", password: printedPassword(output) },
      },
    );
    expect(newPassword.status).toBe(200);
  });

  test("set-policy reopens password sign-in for everyone", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace);
    await send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
      as: workspace.admin,
      body: { localLogin: "admins" },
    });
    await run(workspace.url, ["set-policy", "--local-login", "all"]);
    const instance = await send(workspace.app, "GET", "/api/v1/instance");
    expect(instance.body).toMatchObject({ localLogin: "all" });
    const { rows } = await workspace.pool.query(
      "SELECT count(*)::int AS n FROM auth_audit WHERE action = 'set-policy'",
    );
    expect(rows[0].n).toBe(2);
  });

  test("set-policy refuses admins while no identity provider is enabled and keeps all, which stays accepted", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace, "corp", false);
    await expect(
      run(workspace.url, ["set-policy", "--local-login", "admins"]),
    ).rejects.toThrow(
      new UsageError(
        "No identity provider is enabled, so members could not sign in. Enable one first, or keep --local-login all.",
      ),
    );
    await run(workspace.url, ["set-policy", "--local-login", "all"]);
    const instance = await send(workspace.app, "GET", "/api/v1/instance");
    expect(instance.body).toMatchObject({ localLogin: "all" });

    await addIdentityProvider(workspace, "other");
    await run(workspace.url, ["set-policy", "--local-login", "admins"]);
    const admins = await send(workspace.app, "GET", "/api/v1/instance");
    expect(admins.body).toMatchObject({ localLogin: "admins" });
  });

  test("reset-password also revokes the user's personal access tokens", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, ["read"]);
    await run(workspace.url, ["reset-password", "--email", "root@example.com"]);
    const me = await send(workspace.app, "GET", "/api/v1/me", { as: token });
    expect(me.status).toBe(401);
  });

  test("transfer-break-glass refuses a user with a linked SSO identity and changes nothing", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia", "admin");
    const { rows } = await workspace.pool.query(
      "INSERT INTO identity_provider (slug, display_name, preset, protocol, config, email_trust, jit) VALUES ('corp', 'Corp', 'generic-oidc', 'oidc', '{}', 'claim', '{}') RETURNING id",
    );
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'idp-mia')",
      [mia.id, rows[0].id],
    );
    await expect(
      run(workspace.url, ["transfer-break-glass", "--to", "mia@example.com"]),
    ).rejects.toThrow(/Unlink them first/);
    const { rows: users } = await workspace.pool.query(
      "SELECT email FROM app_user WHERE break_glass",
    );
    expect(users).toEqual([{ email: "root@example.com" }]);
  });

  test("transfer-break-glass moves the role to another user with a password, in one step", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    await run(workspace.url, [
      "transfer-break-glass",
      "--to",
      "mia@example.com",
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT email, role, break_glass FROM app_user ORDER BY email",
    );
    expect(rows).toEqual([
      { email: "mia@example.com", role: "admin", break_glass: true },
      { email: "root@example.com", role: "admin", break_glass: false },
    ]);
    const demote = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${mia.id}`,
      {
        as: workspace.admin,
        body: { role: "member" },
      },
    );
    expect(demote.status).toBe(403);
  });

  test("deactivate works on the break-glass admin and ends its access", async () => {
    const workspace = await setUpWorkspace();
    await run(workspace.url, ["deactivate", "--email", "root@example.com"]);
    const me = await send(workspace.app, "GET", "/api/v1/me", {
      as: workspace.admin,
    });
    expect(me.status).toBe(401);
    const { rows } = await workspace.pool.query(
      "SELECT type, actor_kind FROM event ORDER BY seq",
    );
    expect(rows.slice(-2)).toEqual([
      { type: "actor.updated", actor_kind: "system" },
      { type: "actor.deactivated", actor_kind: "system" },
    ]);
  });

  test("deactivate returns every task the user delegates to its assignee and keeps their assignments", async () => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const project = await createProject(workspace, alice.credentials, "ENG");
    await setMember(workspace, "ENG", bob.id);
    const delegated = await newTask(workspace, alice.credentials, {
      projectId: project.id,
      title: "Review",
      assigneeId: alice.id,
      delegateId: bob.id,
    });
    const owned = await newTask(workspace, alice.credentials, {
      projectId: project.id,
      title: "Build",
      assigneeId: bob.id,
    });

    await run(workspace.url, ["deactivate", "--email", "bob@example.test"]);

    expect(
      await readTask(workspace, alice.credentials, delegated.id),
    ).toMatchObject({ assigneeId: alice.id, delegateId: null });
    expect(await readTask(workspace, alice.credentials, owned.id)).toEqual(
      owned,
    );
    const { rows } = await workspace.pool.query(
      "SELECT author_kind, body FROM comment WHERE task_id = $1",
      [delegated.id],
    );
    expect(rows).toEqual([
      {
        author_kind: "system",
        body: "@bob was deactivated, so the task returns to its assignee.",
      },
    ]);
  });

  test("set-policy before setup is refused instead of silently doing nothing", async () => {
    const { url } = await createDatabase();
    await expect(
      run(url, ["set-policy", "--local-login", "admins"]),
    ).rejects.toThrow(UsageError);
  });

  test("invalid input is a usage error", async () => {
    const { url } = await createDatabase();
    await expect(
      run(url, ["create", "--email", "not-an-email", "--handle", "ops"]),
    ).rejects.toThrow(UsageError);
    await expect(run(url, ["bogus"])).rejects.toThrow(UsageError);
  });
});
