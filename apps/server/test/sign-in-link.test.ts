import { User } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { sha256 } from "../src/auth/secrets.ts";
import { signInLinkLifetimeMinutes } from "../src/auth/sign-in-link.ts";
import { UsageError } from "../src/cli/admin.ts";
import { runAdminCommand } from "./admin-run.ts";
import { type Credentials, publicUrl, send, session } from "./client.ts";
import {
  addUser,
  adminId,
  setUpWorkspace,
  turnPasswordSignInOff,
  type Workspace,
} from "./fixtures.ts";

async function issue(workspace: Workspace, email: string) {
  const output = await runAdminCommand(workspace.url, [
    "break-glass",
    "--email",
    email,
  ]);
  const printed = /https?:\/\/\S+/.exec(output)?.[0] ?? "";
  const url = new URL(printed);
  const token = new URLSearchParams(url.hash.slice(1)).get("token") ?? "";
  return { output, url, token };
}

function preview(workspace: Workspace, token: string) {
  return send(workspace.app, "GET", `/api/v1/sign-in-links/${token}`);
}

function use(
  workspace: Workspace,
  token: string,
  as: Credentials = { kind: "anonymous" },
) {
  return send(workspace.app, "POST", `/api/v1/sign-in-links/${token}`, { as });
}

async function storedLinks(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    "SELECT user_id, token_hash, expires_at - created_at AS lifetime, row_to_json(sign_in_link)::text AS row FROM sign_in_link",
  );
  return rows;
}

async function linkAudit(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    "SELECT action, outcome, user_id, detail FROM auth_audit WHERE action = 'breakGlass' OR (action = 'login' AND detail->>'via' = 'sign-in-link') ORDER BY id",
  );
  return rows;
}

const unusable = {
  status: 404,
  body: {
    type: "urn:resolay:problem:not-found",
    title: "Not found",
    status: 404,
  },
};

describe("a break-glass sign-in link", () => {
  test("is printed for an active admin, previews who it signs in as, and signs in through a POST with a browser session", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin", "ada@example.test");
    const { output, url, token } = await issue(workspace, "ada@example.test");
    expect(output).toMatch(/valid for 5 minutes/);
    expect(url.origin + url.pathname).toBe(
      new URL("/sign-in/link", publicUrl).href,
    );

    const previewed = await preview(workspace, token);
    expect([previewed.status, previewed.body]).toEqual([
      200,
      { email: "ada@example.test" },
    ]);

    const used = await use(workspace, token);
    expect(used.status).toBe(200);
    expect(User.parse(used.body).id).toBe(ada.id);
    const me = await send(workspace.app, "GET", "/api/v1/me", {
      as: session(used),
    });
    expect(User.parse(me.body).id).toBe(ada.id);

    expect(await linkAudit(workspace)).toEqual([
      {
        action: "breakGlass",
        outcome: "success",
        user_id: ada.id,
        detail: { via: "shell" },
      },
      {
        action: "login",
        outcome: "success",
        user_id: ada.id,
        detail: { via: "sign-in-link" },
      },
    ]);
  });

  test("ends the session that the browser had", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "ada", "admin", "ada@example.test");
    const { token } = await issue(workspace, "ada@example.test");
    const used = await use(workspace, token, workspace.admin);
    expect(used.status).toBe(200);
    const before = await send(workspace.app, "GET", "/api/v1/me", {
      as: workspace.admin,
    });
    expect(before.status).toBe(401);
  });

  test("is refused for a member, a deactivated admin, and an unknown email, and nothing is stored", async () => {
    const workspace = await setUpWorkspace();
    await addUser(workspace, "mia", "member", "mia@example.test");
    const sam = await addUser(workspace, "sam", "admin", "sam@example.test");
    await send(workspace.app, "PATCH", `/api/v1/users/${sam.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    const refusals = [
      [
        "mia@example.test",
        "mia@example.test is not an admin. Sign-in links are for admins only.",
      ],
      ["sam@example.test", "sam@example.test is deactivated."],
      ["nobody@example.test", "No user has the email nobody@example.test."],
    ] as const;
    for (const [email, message] of refusals) {
      await expect(issue(workspace, email), email).rejects.toThrow(
        new UsageError(message),
      );
    }
    expect(await storedLinks(workspace)).toEqual([]);
    expect(await linkAudit(workspace)).toEqual([]);
  });

  test(`lives ${signInLinkLifetimeMinutes} minutes and is stored only as a SHA-256 hash, one row per user`, async () => {
    const workspace = await setUpWorkspace();
    const { token } = await issue(workspace, "root@example.com");
    const [stored, ...others] = await storedLinks(workspace);
    expect(others).toEqual([]);
    expect(signInLinkLifetimeMinutes).toBe(5);
    expect(stored.lifetime).toEqual({ minutes: 5 });
    expect(stored.user_id).toBe(await adminId(workspace));
    expect(Buffer.compare(stored.token_hash, sha256(token))).toBe(0);
    expect(stored.row).not.toContain(token);
  });

  test("works once: using it deletes it, and a second use is refused", async () => {
    const workspace = await setUpWorkspace();
    const { token } = await issue(workspace, "root@example.com");
    expect((await use(workspace, token)).status).toBe(200);
    expect(await storedLinks(workspace)).toEqual([]);
    const again = await use(workspace, token);
    expect([again.status, again.body]).toEqual([
      unusable.status,
      unusable.body,
    ]);
  });

  test("is not used up by previewing it, as a link previewer would", async () => {
    const workspace = await setUpWorkspace();
    const { token } = await issue(workspace, "root@example.com");
    for (let fetch = 0; fetch < 3; fetch++) {
      expect((await preview(workspace, token)).status).toBe(200);
    }
    expect((await use(workspace, token)).status).toBe(200);
  });

  test("is refused once expired, and the expired link is deleted", async () => {
    const workspace = await setUpWorkspace();
    const { token } = await issue(workspace, "root@example.com");
    await workspace.pool.query(
      "UPDATE sign_in_link SET created_at = created_at - interval '5 minutes', expires_at = now()",
    );
    const refused = await use(workspace, token);
    expect([refused.status, refused.body]).toEqual([
      unusable.status,
      unusable.body,
    ]);
    expect(await storedLinks(workspace)).toEqual([]);
    expect((await linkAudit(workspace)).at(-1)).toEqual({
      action: "login",
      outcome: "failure",
      user_id: await adminId(workspace),
      detail: { via: "sign-in-link", reason: "expired" },
    });
  });

  test("is replaced by a newer link for the same person", async () => {
    const workspace = await setUpWorkspace();
    const first = await issue(workspace, "root@example.com");
    const second = await issue(workspace, "root@example.com");
    expect(await storedLinks(workspace)).toHaveLength(1);
    expect((await use(workspace, first.token)).status).toBe(404);
    expect((await use(workspace, second.token)).status).toBe(200);
  });

  test("checks at use that the person is still an active admin, and audits the refusal", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin", "ada@example.test");
    const sam = await addUser(workspace, "sam", "admin", "sam@example.test");
    const demoted = await issue(workspace, "ada@example.test");
    const deactivated = await issue(workspace, "sam@example.test");
    await send(workspace.app, "PATCH", `/api/v1/users/${ada.id}`, {
      as: workspace.admin,
      body: { role: "member" },
    });
    await send(workspace.app, "PATCH", `/api/v1/users/${sam.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    for (const token of [demoted.token, deactivated.token]) {
      const previewed = await preview(workspace, token);
      expect([previewed.status, previewed.body]).toEqual([
        unusable.status,
        unusable.body,
      ]);
      const used = await use(workspace, token);
      expect([used.status, used.body]).toEqual([
        unusable.status,
        unusable.body,
      ]);
      expect(used.headers.getSetCookie()).toEqual([]);
    }
    expect((await linkAudit(workspace)).slice(-2)).toEqual([
      {
        action: "login",
        outcome: "denied",
        user_id: ada.id,
        detail: { via: "sign-in-link", reason: "not-admin" },
      },
      {
        action: "login",
        outcome: "denied",
        user_id: sam.id,
        detail: { via: "sign-in-link", reason: "deactivated" },
      },
    ]);
    expect(await storedLinks(workspace)).toEqual([]);
  });

  test("previewing an unknown link writes no entry and trying to sign in with it records a failure with no user", async () => {
    const workspace = await setUpWorkspace();
    const previewed = await preview(workspace, "not-a-real-token");
    expect([previewed.status, previewed.body]).toEqual([
      unusable.status,
      unusable.body,
    ]);
    expect(await linkAudit(workspace)).toEqual([]);
    const used = await use(workspace, "not-a-real-token");
    expect([used.status, used.body]).toEqual([unusable.status, unusable.body]);
    expect(await linkAudit(workspace)).toEqual([
      {
        action: "login",
        outcome: "failure",
        user_id: null,
        detail: { via: "sign-in-link" },
      },
    ]);
  });

  test("signs in while password sign-in is off, for an admin with no password, and for the break-glass admin", async () => {
    const workspace = await setUpWorkspace();
    const pat = await addUser(workspace, "pat", "admin", "pat@example.test");
    await workspace.pool.query(
      "UPDATE app_user SET password_hash = NULL WHERE actor_id = $1",
      [pat.id],
    );
    await turnPasswordSignInOff(workspace);
    for (const email of ["pat@example.test", "root@example.com"]) {
      const { token } = await issue(workspace, email);
      const used = await use(workspace, token);
      expect(used.status, email).toBe(200);
      expect(User.parse(used.body).email, email).toBe(email);
    }
  });

  test("is refused from another origin, so another site cannot sign a browser in", async () => {
    const workspace = await setUpWorkspace();
    const { token } = await issue(workspace, "root@example.com");
    const crossSite = await send(
      workspace.app,
      "POST",
      `/api/v1/sign-in-links/${token}`,
      { origin: "https://evil.example" },
    );
    expect(crossSite.status).toBe(403);
    expect((await use(workspace, token)).status).toBe(200);
  });
});
