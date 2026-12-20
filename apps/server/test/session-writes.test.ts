import { describe, expect, test } from "vitest";
import { endAccessOf, endSession } from "../src/auth/sessions.ts";
import { lockPasswordSignIn } from "../src/auth/sign-in-paths.ts";
import { createPersonalToken } from "../src/auth/tokens.ts";
import { database } from "../src/db/client.ts";
import { lockUserAccount } from "../src/db/locks.ts";
import { updateWorkspaceSettings } from "../src/db/workspace.ts";
import { runAdminCommand } from "./admin-run.ts";
import { type Credentials, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import { addUser, invite, memberPassword, type Workspace } from "./fixtures.ts";
import {
  clockedWorkspace,
  codeAt,
  enroll,
  passSteps,
  refusedWith,
  signIn,
} from "./totp-fixtures.ts";

function sessionIdOf(credentials: Credentials): string {
  if (credentials.kind !== "session") throw new Error("Not a session");
  return credentials.sessionId;
}

async function count(workspace: Workspace, query: string): Promise<number> {
  const { rows } = await workspace.pool.query(
    `SELECT count(*)::int AS n FROM ${query}`,
  );
  return rows[0].n;
}

const liveTokensOf = (workspace: Workspace, userId: string) =>
  count(
    workspace,
    `api_token WHERE actor_id = '${userId}' AND revoked_at IS NULL`,
  );

const createToken = (workspace: Workspace, as: Credentials): Promise<Sent> =>
  send(workspace.app, "POST", "/api/v1/me/tokens", {
    as,
    body: { name: "laptop", scopes: ["read"] },
  });

describe("a write authorized by a session commits only while the session holds", () => {
  test("a token whose session a password reset ends while the creation waits is refused, and no live token remains", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: () => createToken(workspace, mia.credentials),
      beforeCommit: (tx) => endAccessOf(tx, mia.id),
    });
    refusedWith(sent, 401, "unauthenticated");
    expect(await liveTokensOf(workspace, mia.id)).toBe(0);
  });

  test("the shell password reset waits for a token creation in progress, and revokes the token it committed", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "share"),
      request: () =>
        runAdminCommand(workspace.url, [
          "reset-password",
          "--email",
          "mia@example.com",
        ]),
      beforeCommit: (tx) =>
        createPersonalToken(tx, mia.id, {
          name: "laptop",
          scopes: ["read"],
          expiresInDays: null,
        }),
    });
    expect(await liveTokensOf(workspace, mia.id)).toBe(0);
    expect(await count(workspace, "web_session")).toBe(1);
  });

  test("turning two-factor authentication off with a session that logs out meanwhile is refused, and it stays on", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const enrolled = await enroll(workspace, mia.credentials, memberPassword);
    passSteps(workspace.clock, 1);
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: () =>
        send(workspace.app, "DELETE", "/api/v1/me/totp", {
          as: mia.credentials,
          body: { code: codeAt(enrolled.secret, workspace.clock.now) },
        }),
      beforeCommit: (tx) => endSession(tx, sessionIdOf(mia.credentials)),
    });
    refusedWith(sent, 401, "unauthenticated");
    expect(await count(workspace, "user_totp")).toBe(1);
  });
});

describe("password sign-in commits only while the password sign-in switch is on", () => {
  test("a password sign-in that waits while the switch goes off is refused and starts no session", async () => {
    const workspace = await clockedWorkspace();
    await addUser(workspace, "mia");
    const sessions = await count(workspace, "web_session");
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => lockPasswordSignIn(tx),
      request: () =>
        signIn(workspace.app, {
          email: "mia@example.com",
          password: memberPassword,
        }),
      beforeCommit: (tx) =>
        updateWorkspaceSettings(tx, { passwordSignIn: false }),
    });
    refusedWith(sent, 401, "invalid-credentials");
    expect(await count(workspace, "web_session")).toBe(sessions);
  });

  test("a password invite acceptance that waits while the switch goes off is refused and creates no account", async () => {
    const workspace = await clockedWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => lockPasswordSignIn(tx),
      request: () =>
        send(workspace.app, "POST", `/api/v1/invite-tokens/${token}/accept`, {
          body: { handle: "ada", displayName: "Ada", password: memberPassword },
        }),
      beforeCommit: (tx) =>
        updateWorkspaceSettings(tx, { passwordSignIn: false }),
    });
    refusedWith(sent, 403, "local-login-disabled");
    expect(await count(workspace, "app_user")).toBe(1);
  });

  test("password sign-ins of one person share the account lock, so one waits for no other", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await database(workspace.pool).transaction(async (tx) => {
      await lockUserAccount(tx, mia.id, "share");
      return signIn(workspace.app, {
        email: "mia@example.com",
        password: memberPassword,
      });
    });
    expect(sent.status).toBe(200);
  });
});
