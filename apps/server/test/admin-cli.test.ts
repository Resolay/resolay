import { describe, expect, test, vi } from "vitest";
import { runAdmin, UsageError } from "../src/cli/admin.ts";
import type { Config } from "../src/config.ts";
import { appFor, publicUrl, send } from "./client.ts";
import { createDatabase } from "./database.ts";
import { adminPassword, setUpWorkspace } from "./fixtures.ts";

function configFor(url: string): Config {
  return {
    databaseUrl: url,
    publicUrl,
    setupToken: null,
    migrateOnStart: false,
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

  test("invalid input is a usage error", async () => {
    const { url } = await createDatabase();
    await expect(
      run(url, ["create", "--email", "not-an-email", "--handle", "ops"]),
    ).rejects.toThrow(UsageError);
    await expect(run(url, ["bogus"])).rejects.toThrow(UsageError);
  });
});
