import { ActorId, Handle } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { endAccessOf, endSession } from "../src/auth/sessions.ts";
import { lockPasswordSignIn } from "../src/auth/sign-in-paths.ts";
import { createPersonalToken } from "../src/auth/tokens.ts";
import {
  base32Decode,
  enableTotp,
  type TotpSecret,
  totpStepAt,
} from "../src/auth/totp.ts";
import { database, one } from "../src/db/client.ts";
import { deactivateActor } from "../src/db/deactivation.ts";
import { lockUserAccount } from "../src/db/locks.ts";
import { updateWorkspaceSettings } from "../src/db/workspace.ts";
import { runAdminCommand } from "./admin-run.ts";
import { type Credentials, type Sent, secretKey, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addIdentityProvider,
  addUser,
  invite,
  memberPassword,
  type Workspace,
} from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import {
  clockedWorkspace,
  codeAt,
  enroll,
  passSteps,
  refusedWith,
  signIn,
  startEnrollment,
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

async function recoveryCodeHashes(workspace: Workspace): Promise<string[]> {
  const { rows } = await workspace.pool.query<{ hash: string }>(
    "SELECT encode(code_hash, 'hex') AS hash FROM user_recovery_code ORDER BY 1",
  );
  return rows.map((row) => row.hash);
}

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
      beforeCommit: (tx) => endAccessOf(tx, mia.id, { by: null }),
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

  test("turning two-factor authentication on with a session that logs out meanwhile is refused, and it stays off", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const enrollment = await startEnrollment(
      workspace,
      mia.credentials,
      memberPassword,
    );
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: () =>
        send(workspace.app, "PUT", "/api/v1/me/totp", {
          as: mia.credentials,
          body: {
            enrollmentToken: enrollment.enrollmentToken,
            code: codeAt(enrollment.secret, workspace.clock.now),
          },
        }),
      beforeCommit: (tx) => endSession(tx, sessionIdOf(mia.credentials)),
    });
    refusedWith(sent, 401, "unauthenticated");
    expect(await count(workspace, "user_totp")).toBe(0);
    expect(await count(workspace, "user_recovery_code")).toBe(0);
  });

  test("regenerating recovery codes with a session that logs out meanwhile is refused, and the codes stay", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const enrolled = await enroll(workspace, mia.credentials, memberPassword);
    passSteps(workspace.clock, 1);
    const codesBefore = await recoveryCodeHashes(workspace);
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: () =>
        send(workspace.app, "POST", "/api/v1/me/totp/recovery-codes", {
          as: mia.credentials,
          body: { code: codeAt(enrolled.secret, workspace.clock.now) },
        }),
      beforeCommit: (tx) => endSession(tx, sessionIdOf(mia.credentials)),
    });
    refusedWith(sent, 401, "unauthenticated");
    expect(await recoveryCodeHashes(workspace)).toEqual(codesBefore);
  });

  test("a deactivation that commits while a token creation waits refuses the token, and none stays live", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        deactivateActor(
          tx,
          {
            id: ActorId.parse(mia.id),
            kind: "human",
            handle: Handle.parse("mia"),
          },
          { by: null },
        ),
      request: () => createToken(workspace, mia.credentials),
    });
    refusedWith(sent, 401, "unauthenticated");
    expect(await liveTokensOf(workspace, mia.id)).toBe(0);
  });

  test("the shell two-factor reset waiting for an enable in progress leaves two-factor off with no recovery codes", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const enrollment = await startEnrollment(
      workspace,
      mia.credentials,
      memberPassword,
    );
    await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: () =>
        runAdminCommand(workspace.url, [
          "reset-totp",
          "--email",
          "mia@example.com",
        ]),
      beforeCommit: (tx) =>
        enableTotp(
          tx,
          secretKey,
          mia.id,
          base32Decode(enrollment.secret) as TotpSecret,
          totpStepAt(workspace.clock.now),
        ),
    });
    expect(await count(workspace, "user_totp")).toBe(0);
    expect(await count(workspace, "user_recovery_code")).toBe(0);
    expect(
      await count(workspace, `web_session WHERE user_id = '${mia.id}'`),
    ).toBe(1);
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
    expect(sent.sessionId).toBeNull();
    expect(await count(workspace, "app_user")).toBe(1);
    expect(await count(workspace, "web_session")).toBe(1);
    expect(await count(workspace, "invite WHERE accepted_at IS NULL")).toBe(1);
  });

  test("an unlink that waits while the switch goes off sees it off and keeps the last sign-in method", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const providerId = await addIdentityProvider(workspace);
    const { rows } = await workspace.pool.query<{ id: string }>(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'mia') RETURNING id",
      [mia.id, providerId],
    );
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => lockPasswordSignIn(tx),
      request: () =>
        send(workspace.app, "DELETE", `/api/v1/me/identities/${one(rows).id}`, {
          as: mia.credentials,
        }),
      beforeCommit: (tx) =>
        updateWorkspaceSettings(tx, { passwordSignIn: false }),
    });
    refusedWith(sent, 409, "last-sign-in-method");
    expect(await count(workspace, "user_identity")).toBe(1);
  });

  test("a password sign-in and the deletion of the provider that the person is linked to both finish when they run at the same time", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const providerId = await addIdentityProvider(workspace);
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'mia')",
      [mia.id, providerId],
    );
    const gate = await heldTransaction(workspace);
    await gate.query(
      "SELECT 1 FROM app_user WHERE actor_id = $1 FOR NO KEY UPDATE",
      [mia.id],
    );
    const [signedIn, deleted] = await runInLockOrder(
      workspace,
      gate,
      () =>
        signIn(workspace.app, {
          email: "mia@example.com",
          password: memberPassword,
        }),
      () =>
        send(
          workspace.app,
          "DELETE",
          `/api/v1/admin/identity-providers/${providerId}`,
          { as: workspace.admin },
        ),
    );
    expect([signedIn.status, deleted.status]).toEqual([200, 204]);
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
