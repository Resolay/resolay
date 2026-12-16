import {
  CreatedPersonalAccessToken,
  InvitePreview,
  type LocalLogin,
  ManagedUser,
  PersonalAccessToken,
  page,
  User,
  type WorkspaceRole,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { send, type TestApp } from "./client.ts";
import {
  addIdentityProvider,
  addUser,
  duringBreakGlass,
  invite,
  memberPassword,
  personalToken,
  setUpWorkspace,
} from "./fixtures.ts";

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

  test("an invite link works once", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const path = `/api/v1/invite-tokens/${token}/accept`;
    await send(workspace.app, "POST", path, account("ada"));
    const again = await send(workspace.app, "POST", path, account("ada2"));
    expect(again.status).toBe(404);
  });

  test("an invite expires after 7 days", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const { rows } = await workspace.pool.query(
      "SELECT expires_at - now() > interval '6 days 23 hours' AS seven_days FROM invite",
    );
    expect(rows[0].seven_days).toBe(true);
    await workspace.pool.query("UPDATE invite SET expires_at = now()");
    const sent = await send(
      workspace.app,
      "POST",
      `/api/v1/invite-tokens/${token}/accept`,
      account("ada"),
    );
    expect(sent.status).toBe(404);
  });

  test("a taken handle refuses the acceptance and leaves the invite usable", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const path = `/api/v1/invite-tokens/${token}/accept`;
    const taken = await send(workspace.app, "POST", path, account("root"));
    expect(taken.status).toBe(409);
    expect(taken.body).toMatchObject({
      type: "urn:resolay:problem:handle-taken",
    });
    const retry = await send(workspace.app, "POST", path, account("ada"));
    expect(retry.status).toBe(201);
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

  type PreviewCase = [
    role: WorkspaceRole,
    localLogin: LocalLogin,
    providerEnabled: boolean,
    breakGlass: boolean,
    passwordSignIn: boolean,
  ];

  test.each<PreviewCase>([
    ["member", "all", false, false, true],
    ["member", "all", false, true, true],
    ["member", "all", true, false, true],
    ["member", "all", true, true, true],
    ["member", "admins", true, false, false],
    ["member", "admins", true, true, false],
    ["admin", "all", false, false, true],
    ["admin", "all", false, true, true],
    ["admin", "all", true, false, false],
    ["admin", "all", true, true, true],
    ["admin", "admins", true, false, false],
    ["admin", "admins", true, true, true],
  ])(
    "an invite with role %s under localLogin %s with a provider enabled %s and break-glass %s previews passwordSignIn %s, and accepting it with a password agrees",
    async (role, localLogin, providerEnabled, breakGlass, passwordSignIn) => {
      const workspace = await setUpWorkspace();
      const token = await invite(workspace, "invitee@example.test", role);
      if (providerEnabled) await addIdentityProvider(workspace);
      if (localLogin === "admins") {
        const limited = await send(
          workspace.app,
          "PATCH",
          "/api/v1/admin/auth-policy",
          { as: workspace.admin, body: { localLogin } },
        );
        expect(limited.status).toBe(200);
      }
      const { app } = breakGlass ? duringBreakGlass(workspace) : workspace;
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
      const sent = await send(
        workspace.app,
        "PATCH",
        `/api/v1/users/${ada.id}`,
        { as: ada.credentials, body: change },
      );
      expect([sent.status, sent.body]).toMatchObject([
        403,
        { type: "urn:resolay:problem:forbidden" },
      ]);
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

  test("the users list says which people can use single sign-on: a linked identity counts only on an enabled provider, and a person with two linked identities is listed once", async () => {
    const workspace = await setUpWorkspace();
    const corp = await addIdentityProvider(workspace, "corp");
    const partner = await addIdentityProvider(workspace, "partner");
    const retired = await addIdentityProvider(workspace, "retired", false);
    await addUser(workspace, "mia", "member", "mia@example.test");
    const lin = await addUser(workspace, "lin", "member", "lin@example.test");
    const kai = await addUser(workspace, "kai", "member", "kai@example.test");
    const links: [string, string][] = [
      [lin.id, corp],
      [lin.id, partner],
      [kai.id, retired],
    ];
    for (const [userId, providerId] of links) {
      await workspace.pool.query(
        "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, $3)",
        [userId, providerId, `idp-${userId}`],
      );
    }
    const sent = await send(workspace.app, "GET", "/api/v1/users", {
      as: workspace.admin,
    });
    const listed = page(ManagedUser)
      .parse(sent.body)
      .data.map(({ handle, singleSignOn }) => [handle, singleSignOn]);
    expect(listed.sort()).toEqual([
      ["kai", false],
      ["lin", true],
      ["mia", false],
      ["root", false],
    ]);
  });

  test("whether a person can use single sign-on appears only in the admin users list, not in /me or /actors", async () => {
    const workspace = await setUpWorkspace();
    const providerId = await addIdentityProvider(workspace);
    const lin = await addUser(workspace, "lin", "member", "lin@example.test");
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'idp-lin')",
      [lin.id, providerId],
    );
    const as = lin.credentials;
    const me = await send(workspace.app, "GET", "/api/v1/me", { as });
    const actor = await send(workspace.app, "GET", `/api/v1/actors/${lin.id}`, {
      as,
    });
    const actors = await send(workspace.app, "GET", "/api/v1/actors", { as });
    const bodies = [
      me.body,
      actor.body,
      ...(actors.body as { data: unknown[] }).data,
    ];
    expect([me.status, actor.status, actors.status]).toEqual([200, 200, 200]);
    expect(bodies).toContainEqual(expect.objectContaining({ handle: "lin" }));
    for (const body of bodies) {
      expect(body).not.toHaveProperty("singleSignOn");
    }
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

  test("under the admins-only policy a member invite cannot be accepted with a password", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "mia@example.com");
    await addIdentityProvider(workspace);
    await send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
      as: workspace.admin,
      body: { localLogin: "admins" },
    });
    const sent = await send(
      workspace.app,
      "POST",
      `/api/v1/invite-tokens/${token}/accept`,
      account("mia"),
    );
    expect(sent.status).toBe(403);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:local-login-disabled",
    });
  });

  test("with a provider enabled an admin invite is accepted with a password only during break-glass", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com", "admin");
    await addIdentityProvider(workspace);
    const accept = (app: TestApp) =>
      send(
        app,
        "POST",
        `/api/v1/invite-tokens/${token}/accept`,
        account("ada"),
      );
    const refused = await accept(workspace.app);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:local-login-disabled",
    });
    const accepted = await accept(duringBreakGlass(workspace).app);
    expect(accepted.status).toBe(201);
    expect(accepted.body).toMatchObject({ role: "admin" });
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
