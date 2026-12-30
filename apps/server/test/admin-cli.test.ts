import { describe, expect, test } from "vitest";
import { UsageError } from "../src/cli/admin.ts";
import { runAdminCommand as run } from "./admin-run.ts";
import { appFor, send } from "./client.ts";
import { createDatabase } from "./database.ts";
import {
  addUser,
  adminPassword,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { newTask, person, readTask } from "./task-fixtures.ts";
import {
  auditRows,
  clockedWorkspace,
  enroll,
  signIn,
} from "./totp-fixtures.ts";

function printedPassword(output: string): string {
  return /Password: (\S+)/.exec(output)?.[1] ?? "";
}

function lastOwner(email: string): UsageError {
  return new UsageError(
    `${email} is the last active owner. Make another person an owner first: on Members, or with \`admin transfer-break-glass\` or \`admin create\`.`,
  );
}

async function activeOwners({ pool }: Workspace): Promise<string[]> {
  const { rows } = await pool.query<{ email: string }>(
    "SELECT email FROM app_user JOIN actor ON actor.id = actor_id WHERE owner AND deactivated_at IS NULL ORDER BY email",
  );
  return rows.map(({ email }) => email);
}

async function holdOwnerRows(workspace: Workspace) {
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT actor_id FROM app_user WHERE owner FOR UPDATE");
  return gate;
}

const forbidden = [
  403,
  expect.objectContaining({ type: "urn:resolay:problem:forbidden" }),
];

function deactivation(workspace: Workspace, email: string) {
  return () =>
    run(workspace.url, ["deactivate", "--email", email]).then(
      () => "deactivated",
      (refusal: unknown) => refusal,
    );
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

  test("create after setup makes an owner who is not the break-glass admin", async () => {
    const workspace = await setUpWorkspace();
    await run(workspace.url, [
      "create",
      "--email",
      "ops@example.com",
      "--handle",
      "ops",
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT role, owner, break_glass, email_trusted FROM app_user ORDER BY email",
    );
    expect(rows).toEqual([
      { role: "admin", owner: true, break_glass: false, email_trusted: true },
      { role: "admin", owner: true, break_glass: true, email_trusted: true },
    ]);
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

  test("reset-password also revokes the user's personal access tokens", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, ["read"]);
    await run(workspace.url, ["reset-password", "--email", "root@example.com"]);
    const me = await send(workspace.app, "GET", "/api/v1/me", { as: token });
    expect(me.status).toBe(401);
  });

  test("reset-totp turns off the break-glass admin's two-factor authentication and deletes the recovery codes, so the password alone signs in, and audits it as a shell reset", async () => {
    const workspace = await clockedWorkspace();
    await enroll(workspace, workspace.admin, adminPassword);
    const root = { email: "root@example.com", password: adminPassword };
    expect((await signIn(workspace.app, root)).status).toBe(401);

    const output = await run(workspace.url, [
      "reset-totp",
      "--email",
      "root@example.com",
    ]);

    expect(output).toBe(
      "Turned off two-factor authentication for root@example.com and deleted their recovery codes.\n",
    );
    const { rows } = await workspace.pool.query(
      "SELECT (SELECT count(*)::int FROM user_totp) AS totp, (SELECT count(*)::int FROM user_recovery_code) AS recovery_codes",
    );
    expect(rows).toEqual([{ totp: 0, recovery_codes: 0 }]);
    const signedIn = await signIn(workspace.app, root);
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    expect(await auditRows(workspace, "totpReset")).toEqual([
      {
        outcome: "success",
        user_id: (signedIn.body as { id: string }).id,
        detail: { via: "shell" },
      },
    ]);
  });

  test("reset-totp refuses an unknown email and a user whose two-factor authentication is off, and writes no audit row", async () => {
    const workspace = await setUpWorkspace();
    await expect(
      run(workspace.url, ["reset-totp", "--email", "nobody@example.com"]),
    ).rejects.toThrow(
      new UsageError("No user has the email nobody@example.com."),
    );
    await expect(
      run(workspace.url, ["reset-totp", "--email", "root@example.com"]),
    ).rejects.toThrow(
      new UsageError(
        "root@example.com does not have two-factor authentication on.",
      ),
    );
    expect(await auditRows(workspace, "totpReset")).toEqual([]);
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
    ).rejects.toThrow(
      new UsageError(
        "mia@example.com has linked single sign-on identities, and the break-glass admin never signs in through single sign-on. Unlink them first.",
      ),
    );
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

  test("create makes an owner in a workspace whose owners are all deactivated", async () => {
    const workspace = await setUpWorkspace();
    await workspace.pool.query(
      "UPDATE actor SET deactivated_at = now() WHERE kind = 'human'",
    );
    expect(await activeOwners(workspace)).toEqual([]);
    await run(workspace.url, [
      "create",
      "--email",
      "ops@example.com",
      "--handle",
      "ops",
    ]);
    expect(await activeOwners(workspace)).toEqual(["ops@example.com"]);
  });

  test("deactivate refuses the last active owner and changes nothing, and works after transfer-break-glass made another owner", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "mia");
    const deactivate = () =>
      run(workspace.url, ["deactivate", "--email", "root@example.com"]);
    await expect(deactivate()).rejects.toThrow(lastOwner("root@example.com"));
    const me = await send(workspace.app, "GET", "/api/v1/me", {
      as: workspace.admin,
    });
    expect(me.status).toBe(200);
    expect(await auditRows(workspace, "deactivate")).toEqual([]);

    await run(workspace.url, [
      "transfer-break-glass",
      "--to",
      "mia@example.com",
    ]);
    await deactivate();
    expect(await activeOwners(workspace)).toEqual(["mia@example.com"]);
  });

  test.each([
    ["root@example.com", "ada@example.com"],
    ["ada@example.com", "root@example.com"],
  ])(
    "of two deactivations at once, the one of %s is stored and the one of %s is refused as the last active owner",
    async (first, second) => {
      const workspace = await setUpWorkspace();
      await addUser(workspace, "ada", "admin");
      const outcomes = await runInLockOrder(
        workspace,
        await holdOwnerRows(workspace),
        deactivation(workspace, first),
        deactivation(workspace, second),
      );
      expect(outcomes).toEqual(["deactivated", lastOwner(second)]);
      expect(await activeOwners(workspace)).toEqual([second]);
    },
    30_000,
  );

  test("deactivate refuses the only owner it holds when another person became an owner while it waited, and works when run again", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "mia");
    const deactivate = deactivation(workspace, "root@example.com");
    const gate = await holdOwnerRows(workspace);
    const waiting = deactivate();
    settledBeforeTeardown(waiting);
    await untilWaitingOnALock(workspace, {
      waiters: [waiting],
      blockedBy: gate.pid,
    });
    await gate.query(
      "UPDATE app_user SET role = 'admin', owner = true WHERE email = 'mia@example.com'",
    );
    await gate.end("COMMIT");
    expect(await waiting).toEqual(lastOwner("root@example.com"));
    expect(await deactivate()).toBe("deactivated");
    expect(await activeOwners(workspace)).toEqual(["mia@example.com"]);
  }, 30_000);

  test.each(["the deactivation", "the demotion"] as const)(
    "a deactivation of an owner and that owner's demotion of the other owner at once leave an active owner, with %s first",
    async (first) => {
      const workspace = await setUpWorkspace();
      const ada = await addUser(workspace, "ada", "admin");
      const deactivate = deactivation(workspace, "root@example.com");
      const demote = () =>
        send(workspace.app, "PATCH", `/api/v1/users/${ada.id}`, {
          as: workspace.admin,
          body: { role: "member" },
        }).then(({ status, body }) => [status, body]);
      const shellFirst = first === "the deactivation";
      const outcomes = await runInLockOrder<unknown>(
        workspace,
        await holdOwnerRows(workspace),
        shellFirst ? deactivate : demote,
        shellFirst ? demote : deactivate,
      );
      expect(outcomes).toEqual(
        shellFirst
          ? ["deactivated", forbidden]
          : [
              [200, expect.objectContaining({ role: "member" })],
              lastOwner("root@example.com"),
            ],
      );
      expect(await activeOwners(workspace)).toEqual([
        shellFirst ? "ada@example.com" : "root@example.com",
      ]);
    },
    30_000,
  );

  test("a two-factor reset by an owner whose deactivation was stored while the reset waited gets 403", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const outcomes = await runInLockOrder<unknown>(
      workspace,
      await holdOwnerRows(workspace),
      deactivation(workspace, "root@example.com"),
      () =>
        send(workspace.app, "DELETE", `/api/v1/users/${ada.id}/totp`, {
          as: workspace.admin,
        }).then(({ status, body }) => [status, body]),
    );
    expect(outcomes).toEqual(["deactivated", forbidden]);
  }, 30_000);

  test("deactivate works on the break-glass admin and ends its access", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "ada", "admin");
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
    await setMember(workspace, "ENG", bob.id, "member", alice.credentials);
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

  test("break-glass before setup is refused, as no admin exists yet", async () => {
    const { url } = await createDatabase();
    await expect(
      run(url, ["break-glass", "--email", "ops@example.com"]),
    ).rejects.toThrow(new UsageError("No user has the email ops@example.com."));
  });

  test("invalid input is a usage error", async () => {
    const { url } = await createDatabase();
    await expect(
      run(url, ["create", "--email", "not-an-email", "--handle", "ops"]),
    ).rejects.toThrow(UsageError);
    await expect(run(url, ["bogus"])).rejects.toThrow(UsageError);
  });
});
