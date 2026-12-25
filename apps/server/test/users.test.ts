import {
  CreatedPersonalAccessToken,
  InvitePreview,
  PersonalAccessToken,
  page,
  User,
  type WorkspaceRole,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import * as secrets from "../src/auth/secrets.ts";
import { send } from "./client.ts";
import { closePool } from "./database.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addUser,
  invite,
  memberPassword,
  personalToken,
  setUpWorkspace,
  turnPasswordSignInOff,
} from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";

const account = (handle: string) => ({
  body: { handle, displayName: handle, password: memberPassword },
});

describe("invites", () => {
  test("an invite link previews, then creates a signed-in user with the invited role", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "Ada@Example.com", "admin");
    const preview = await send(
      workspace.app,
      "GET",
      `/api/v1/invite-tokens/${token}`,
    );
    expect(InvitePreview.parse(preview.body)).toMatchObject({
      email: "ada@example.com",
      role: "admin",
    });
    const accepted = await send(
      workspace.app,
      "POST",
      `/api/v1/invite-tokens/${token}/accept`,
      account("ada"),
    );
    expect(accepted.status).toBe(201);
    expect(User.parse(accepted.body)).toMatchObject({
      email: "ada@example.com",
      role: "admin",
      breakGlass: false,
    });
    expect(accepted.sessionId).not.toBeNull();
  });

  test("an invite acceptance with an unknown token is refused without hashing a password", async () => {
    const { app } = await setUpWorkspace();
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const sent = await send(
      app,
      "POST",
      "/api/v1/invite-tokens/unknown-token/accept",
      account("ada"),
    );
    expect(sent.status).toBe(404);
    expect(sent.sessionId).toBeNull();
    expect(hashPassword).not.toHaveBeenCalled();
  });

  test("an invite acceptance with a used token is refused without hashing a password", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const path = `/api/v1/invite-tokens/${token}/accept`;
    const accepted = await send(workspace.app, "POST", path, account("ada"));
    expect(accepted.status).toBe(201);
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const again = await send(workspace.app, "POST", path, account("ada2"));
    expect(again.status).toBe(404);
    expect(again.sessionId).toBeNull();
    expect(hashPassword).not.toHaveBeenCalled();
  });

  test("an invite expires after 7 days and is then refused without hashing a password", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const { rows } = await workspace.pool.query(
      "SELECT expires_at - now() > interval '6 days 23 hours' AS seven_days FROM invite",
    );
    expect(rows[0].seven_days).toBe(true);
    await workspace.pool.query("UPDATE invite SET expires_at = now()");
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const sent = await send(
      workspace.app,
      "POST",
      `/api/v1/invite-tokens/${token}/accept`,
      account("ada"),
    );
    expect(sent.status).toBe(404);
    expect(sent.sessionId).toBeNull();
    expect(hashPassword).not.toHaveBeenCalled();
  });

  test("an invite acceptance with a taken handle answers 409 without hashing a password and leaves the invite usable", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const path = `/api/v1/invite-tokens/${token}/accept`;
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const taken = await send(workspace.app, "POST", path, account("root"));
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({
      type: "urn:resolay:problem:handle-taken",
    });
    expect(hashPassword).not.toHaveBeenCalled();
    const retry = await send(workspace.app, "POST", path, account("ada"));
    expect(retry.status).toBe(201);
  });

  test("an invite acceptance with a taken email answers 409 without hashing a password and leaves the invite usable", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "Ada@Example.com");
    const existing = await addUser(
      workspace,
      "other",
      "member",
      "ada@example.com",
    );
    const path = `/api/v1/invite-tokens/${token}/accept`;
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const taken = await send(workspace.app, "POST", path, account("ada"));
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({
      type: "urn:resolay:problem:email-taken",
    });
    expect(hashPassword).not.toHaveBeenCalled();
    await workspace.pool.query(
      "UPDATE app_user SET email = $1 WHERE actor_id = $2",
      ["other@example.com", existing.id],
    );
    expect(
      (await send(workspace.app, "POST", path, account("ada"))).status,
    ).toBe(201);
  });

  test.each(["handle", "email"] as const)(
    "two valid invites accepted concurrently with the same %s return 201 and 409 with one password hash",
    async (field) => {
      const workspace = await setUpWorkspace();
      onTestFinished(() => closePool(workspace.pool));
      const { app, pool } = workspace;
      const winnerToken = await invite(workspace, "ada@example.com");
      const loserToken = await invite(
        workspace,
        field === "email" ? "ada@example.com" : "other@example.com",
      );
      const accept = (token: string, handle: string) =>
        send(
          app,
          "POST",
          `/api/v1/invite-tokens/${token}/accept`,
          account(handle),
        );
      const hashing = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const testHash = "invite-accept-test-hash";
      using hashPassword = vi
        .spyOn(secrets, "hashPassword")
        .mockResolvedValue(testHash)
        .mockImplementationOnce(async () => {
          hashing.resolve();
          await proceed.promise;
          return testHash;
        });
      const winner = accept(winnerToken, "ada");
      let loser: ReturnType<typeof accept> | undefined;
      try {
        await Promise.race([hashing.promise, winner]);
        expect(hashPassword).toHaveBeenCalledOnce();
        loser = accept(loserToken, field === "handle" ? "ada" : "other");
        await vi.waitFor(
          async () => {
            const { rows } = await pool.query(
              "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'",
            );
            expect(
              rows[0].count + hashPassword.mock.calls.length,
            ).toBeGreaterThanOrEqual(2);
          },
          { timeout: 2000 },
        );
      } finally {
        proceed.resolve();
        await Promise.all([winner, loser]);
      }
      expect((await winner).status).toBe(201);
      const refused = await loser;
      expect(refused?.status).toBe(409);
      expect(refused?.body).toMatchObject({
        type: `urn:resolay:problem:${field}-taken`,
      });
      expect(refused?.sessionId).toBeNull();
      expect(hashPassword).toHaveBeenCalledOnce();
      expect(
        (await send(app, "GET", `/api/v1/invite-tokens/${loserToken}`)).status,
      ).toBe(200);
    },
  );

  test("an invite that expires while its acceptance waits for the row lock is refused without hashing a password", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    await workspace.pool.query(
      "UPDATE invite SET expires_at = clock_timestamp() + interval '3 seconds'",
    );
    const lock = await workspace.pool.connect();
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    let pending: ReturnType<typeof send> | undefined;
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT id FROM invite FOR UPDATE");
      pending = send(
        workspace.app,
        "POST",
        `/api/v1/invite-tokens/${token}/accept`,
        account("ada"),
      );
      await vi.waitFor(
        async () => {
          const { rows } = await workspace.pool.query(
            "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          expect(rows[0].count).toBeGreaterThan(0);
        },
        { timeout: 2000 },
      );
      await lock.query(
        "SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (SELECT expires_at FROM invite LIMIT 1) - clock_timestamp()) + 0.1))",
      );
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    const sent = await pending;
    expect(sent?.status).toBe(404);
    expect(sent?.sessionId).toBeNull();
    expect(hashPassword).not.toHaveBeenCalled();
  });

  test("inviting an existing user's email is refused", async () => {
    const { app, admin } = await setUpWorkspace();
    const sent = await send(app, "POST", "/api/v1/invites", {
      as: admin,
      body: { email: "root@example.com" },
    });
    expect(sent.status).toBe(409);
  });

  test("members cannot invite", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await send(workspace.app, "POST", "/api/v1/invites", {
      as: mia.credentials,
      body: { email: "x@example.com" },
    });
    expect(sent.status).toBe(403);
  });

  test.each<[role: WorkspaceRole, passwordSignIn: boolean]>([
    ["member", true],
    ["member", false],
    ["admin", true],
    ["admin", false],
  ])(
    "an invite with role %s previews passwordSignIn %s as the switch is, and accepting it with a password agrees",
    async (role, passwordSignIn) => {
      const workspace = await setUpWorkspace();
      const token = await invite(workspace, "invitee@example.test", role);
      if (!passwordSignIn) await turnPasswordSignInOff(workspace);
      const { app } = workspace;
      const preview = await send(app, "GET", `/api/v1/invite-tokens/${token}`);
      expect(InvitePreview.parse(preview.body)).toMatchObject({
        role,
        passwordSignIn,
      });
      const accepted = await send(
        app,
        "POST",
        `/api/v1/invite-tokens/${token}/accept`,
        account("invitee"),
      );
      expect([accepted.status, accepted.body]).toMatchObject(
        passwordSignIn
          ? [201, { role }]
          : [403, { type: "urn:resolay:problem:local-login-disabled" }],
      );
    },
  );

  test("a withdrawn invite stops working", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const list = await send(workspace.app, "GET", "/api/v1/invites", {
      as: workspace.admin,
    });
    const [pending] = (list.body as { data: { id: string }[] }).data;
    const deleted = await send(
      workspace.app,
      "DELETE",
      `/api/v1/invites/${pending?.id}`,
      { as: workspace.admin },
    );
    expect(deleted.status).toBe(204);
    const preview = await send(
      workspace.app,
      "GET",
      `/api/v1/invite-tokens/${token}`,
    );
    expect(preview.status).toBe(404);
  });
});

describe("user administration", () => {
  test("the break-glass admin cannot be demoted or deactivated through the API", async () => {
    const workspace = await setUpWorkspace();
    const other = await addUser(workspace, "ada", "admin");
    const me = await send(workspace.app, "GET", "/api/v1/me", {
      as: workspace.admin,
    });
    const rootId = User.parse(me.body).id;
    for (const change of [{ role: "member" }, { deactivated: true }]) {
      const sent = await send(
        workspace.app,
        "PATCH",
        `/api/v1/users/${rootId}`,
        { as: other.credentials, body: change },
      );
      expect(sent.status).toBe(403);
      expect(sent.body).toMatchObject({
        type: "urn:resolay:problem:break-glass-protected",
      });
    }
  });

  test("an admin cannot change their own role or deactivate themselves, and nothing changes", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const before = await send(workspace.app, "GET", "/api/v1/users", {
      as: workspace.admin,
    });
    for (const change of [
      { role: "member" },
      { deactivated: true },
      { role: "admin" },
      { deactivated: false },
    ]) {
      for (const id of [ada.id, ada.id.toUpperCase()]) {
        const sent = await send(workspace.app, "PATCH", `/api/v1/users/${id}`, {
          as: ada.credentials,
          body: change,
        });
        expect([id, sent.status, sent.body]).toMatchObject([
          id,
          403,
          { type: "urn:resolay:problem:forbidden" },
        ]);
      }
    }
    const after = await send(workspace.app, "GET", "/api/v1/users", {
      as: workspace.admin,
    });
    expect(after.body).toEqual(before.body);
  });

  test("an admin changes another admin's role and deactivates them", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const noa = await addUser(workspace, "noa", "admin");
    const demoted = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${noa.id}`,
      { as: ada.credentials, body: { role: "member" } },
    );
    expect([demoted.status, User.parse(demoted.body).role]).toEqual([
      200,
      "member",
    ]);
    const deactivated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${noa.id}`,
      { as: ada.credentials, body: { deactivated: true } },
    );
    expect(deactivated.status).toBe(200);
    expect(User.parse(deactivated.body).deactivatedAt).not.toBeNull();
  });

  test("of two owners who demote each other at once, the first change is stored and the second gets 403", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const noa = await addUser(workspace, "noa", "admin");
    const gate = await heldTransaction(workspace);
    await gate.query(
      "SELECT actor_id FROM app_user WHERE actor_id = ANY($1) FOR UPDATE",
      [[ada.id, noa.id]],
    );
    const demote = (by: typeof ada, target: typeof ada) => () =>
      send(workspace.app, "PATCH", `/api/v1/users/${target.id}`, {
        as: by.credentials,
        body: { role: "member" },
      });
    const [first, second] = await runInLockOrder(
      workspace,
      gate,
      demote(ada, noa),
      demote(noa, ada),
    );
    expect(first.status).toBe(200);
    expect([second.status, second.body]).toMatchObject([
      403,
      { type: "urn:resolay:problem:forbidden" },
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT email, role FROM app_user WHERE actor_id = ANY($1) ORDER BY email",
      [[ada.id, noa.id]],
    );
    expect(rows).toEqual([
      { email: "ada@example.com", role: "admin" },
      { email: "noa@example.com", role: "member" },
    ]);
  }, 30_000);

  test("a role change, a suspension and a restore by a person who loses the admin role while the request waits get 403, and nothing changes", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const mia = await addUser(workspace, "mia");
    const zoe = await addUser(workspace, "zoe");
    const suspended = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${zoe.id}`,
      { as: workspace.admin, body: { deactivated: true } },
    );
    expect(suspended.status).toBe(200);
    const stored = async () => {
      const { rows } = await workspace.pool.query(
        "SELECT (SELECT json_agg(u ORDER BY u.actor_id) FROM app_user u) AS users, (SELECT json_agg(a ORDER BY a.id) FROM actor a) AS actors, (SELECT count(*)::int FROM auth_audit) AS audited, (SELECT count(*)::int FROM event) AS events",
      );
      return rows;
    };
    const before = await stored();
    for (const [id, body] of [
      [mia.id, { role: "admin" }],
      [mia.id, { deactivated: true }],
      [zoe.id, { deactivated: false }],
    ] as const) {
      const sent = await requestDuringChange(workspace, {
        lock: (tx) =>
          tx.execute(
            sql`UPDATE app_user SET role = 'member' WHERE actor_id = ${ada.id}`,
          ),
        request: () =>
          send(workspace.app, "PATCH", `/api/v1/users/${id}`, {
            as: ada.credentials,
            body,
          }),
      });
      expect([body, sent.status, sent.body]).toMatchObject([
        body,
        403,
        { type: "urn:resolay:problem:forbidden" },
      ]);
      await workspace.pool.query(
        "UPDATE app_user SET role = 'admin' WHERE actor_id = $1",
        [ada.id],
      );
    }
    expect(await stored()).toEqual(before);
  }, 30_000);

  test("deactivating a user ends their sessions and personal access tokens", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const token = await personalToken(workspace, mia.credentials, ["read"]);
    const sent = await send(workspace.app, "PATCH", `/api/v1/users/${mia.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    expect(User.parse(sent.body).deactivatedAt).not.toBeNull();
    for (const as of [mia.credentials, token]) {
      const me = await send(workspace.app, "GET", "/api/v1/me", { as });
      expect(me.status).toBe(401);
    }
    const login = await send(workspace.app, "POST", "/api/v1/auth/login", {
      body: { email: "mia@example.com", password: memberPassword },
    });
    expect(login.status).toBe(401);
  });

  test("users list pages with a cursor until every user is seen once", async () => {
    const workspace = await setUpWorkspace();
    for (const handle of ["a1", "a2", "a3", "a4"]) {
      await addUser(workspace, handle);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `&cursor=${cursor}` : "";
      const sent = await send(
        workspace.app,
        "GET",
        `/api/v1/users?limit=2${query}`,
        { as: workspace.admin },
      );
      const body = page(User).parse(sent.body);
      seen.push(...body.data.map((user) => user.handle));
      cursor = body.nextCursor;
    } while (cursor);
    expect(seen.sort()).toEqual(["a1", "a2", "a3", "a4", "root"]);
  });

  test("an unknown cursor is a validation error", async () => {
    const { app, admin } = await setUpWorkspace();
    const sent = await send(app, "GET", "/api/v1/users?cursor=nonsense", {
      as: admin,
    });
    expect(sent.status).toBe(400);
  });
});

describe("personal access tokens", () => {
  test("personal token creation accepts 32 scope entries and refuses 33 with 400", async () => {
    const { app, admin, pool } = await setUpWorkspace();
    onTestFinished(() => closePool(pool));
    const issue = (count: number) =>
      send(app, "POST", "/api/v1/me/tokens", {
        as: admin,
        body: {
          name: "Scope boundary",
          scopes: Array<string>(count).fill("read"),
        },
      });
    const accepted = await issue(32);
    expect(accepted.status).toBe(201);
    expect(CreatedPersonalAccessToken.parse(accepted.body).scopes).toEqual([
      "read",
    ]);
    const refused = await issue(33);
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:validation",
      errors: [{ pointer: "/scopes" }],
    });
  });
  test("the secret appears once, and the list shows only its prefix", async () => {
    const workspace = await setUpWorkspace();
    const sent = await send(workspace.app, "POST", "/api/v1/me/tokens", {
      as: workspace.admin,
      body: { name: "laptop", scopes: ["read"] },
    });
    const created = CreatedPersonalAccessToken.parse(sent.body);
    expect(created.secret).toMatch(/^rsp_[0-9A-Za-z]{43}$/);
    expect(created.prefix).toBe(created.secret.slice(0, 12));
    const list = await send(workspace.app, "GET", "/api/v1/me/tokens", {
      as: workspace.admin,
    });
    const listed = page(PersonalAccessToken).parse(list.body);
    expect(listed.data).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(created.secret);
  });

  test("a token authenticates as its user and defaults to a 90-day expiry", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, ["read"]);
    const me = await send(workspace.app, "GET", "/api/v1/me", { as: token });
    expect(User.parse(me.body).handle).toBe("root");
    const { rows } = await workspace.pool.query(
      "SELECT expires_at - now() BETWEEN interval '89 days' AND interval '90 days' AS ninety FROM api_token",
    );
    expect(rows[0].ninety).toBe(true);
  });

  test("a token cannot grant scopes its creator lacks", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await send(workspace.app, "POST", "/api/v1/me/tokens", {
      as: mia.credentials,
      body: { name: "x", scopes: ["read", "admin"] },
    });
    expect(sent.status).toBe(403);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:scope-exceeds-caller",
      missing: ["admin"],
    });
    const readOnly = await personalToken(workspace, workspace.admin, ["read"]);
    const escalate = await send(workspace.app, "POST", "/api/v1/me/tokens", {
      as: readOnly,
      body: { name: "x", scopes: ["admin"] },
    });
    expect(escalate.status).toBe(403);
  });

  test("tokens cannot create or revoke tokens; only a session can", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, [
      "read",
      "admin",
    ]);
    const mint = await send(workspace.app, "POST", "/api/v1/me/tokens", {
      as: token,
      body: { name: "forever", scopes: ["read"], expiresInDays: null },
    });
    expect(mint.status).toBe(403);
    expect(mint.body).toMatchObject({
      type: "urn:resolay:problem:session-required",
    });
    const list = page(PersonalAccessToken).parse(
      (await send(workspace.app, "GET", "/api/v1/me/tokens", { as: token }))
        .body,
    );
    const revoke = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/tokens/${list.data[0]?.id}`,
      { as: token },
    );
    expect(revoke.status).toBe(403);
  });

  test("an admin's token without the admin scope cannot use admin routes", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, ["read"]);
    const sent = await send(workspace.app, "GET", "/api/v1/users", {
      as: token,
    });
    expect(sent.status).toBe(403);
  });

  test("a demoted admin's token loses the admin scope", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    const token = await personalToken(workspace, ada.credentials, [
      "read",
      "admin",
    ]);
    expect(
      (await send(workspace.app, "GET", "/api/v1/users", { as: token })).status,
    ).toBe(200);
    await send(workspace.app, "PATCH", `/api/v1/users/${ada.id}`, {
      as: workspace.admin,
      body: { role: "member" },
    });
    expect(
      (await send(workspace.app, "GET", "/api/v1/users", { as: token })).status,
    ).toBe(403);
  });

  test("revoked and expired tokens are refused", async () => {
    const workspace = await setUpWorkspace();
    const revoked = await personalToken(workspace, workspace.admin, ["read"]);
    const expired = await personalToken(workspace, workspace.admin, ["read"]);
    const list = page(PersonalAccessToken).parse(
      (
        await send(workspace.app, "GET", "/api/v1/me/tokens", {
          as: workspace.admin,
        })
      ).body,
    );
    const [first] = list.data;
    await send(workspace.app, "DELETE", `/api/v1/me/tokens/${first?.id}`, {
      as: workspace.admin,
    });
    await workspace.pool.query(
      "UPDATE api_token SET expires_at = now() WHERE revoked_at IS NULL",
    );
    for (const as of [revoked, expired]) {
      const me = await send(workspace.app, "GET", "/api/v1/me", { as });
      expect(me.status).toBe(401);
    }
  });

  test("a malformed bearer token is refused even on public routes", async () => {
    const { app } = await setUpWorkspace();
    const sent = await send(app, "GET", "/api/v1/instance", {
      as: { kind: "token", secret: "rsp_short" },
    });
    expect(sent.status).toBe(401);
  });
});
