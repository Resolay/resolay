import { ActorId, Handle } from "@resolay/schema";
import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { sha256 } from "../src/auth/secrets.ts";
import { endAccessOf, endSession, startSession } from "../src/auth/sessions.ts";
import {
  applyPasswordSignIn,
  holdPasswordSignIn,
  lockPasswordSignIn,
} from "../src/auth/sign-in-paths.ts";
import { createPersonalToken } from "../src/auth/tokens.ts";
import {
  base32Decode,
  enableTotp,
  type TotpSecret,
  totpStepAt,
} from "../src/auth/totp.ts";
import { database, one, type Transaction } from "../src/db/client.ts";
import { deactivateActor } from "../src/db/deactivation.ts";
import { lockAccountForChange, lockUserAccount } from "../src/db/locks.ts";
import { appUser, userIdentity } from "../src/db/schema.ts";
import { updateWorkspaceSettings } from "../src/db/workspace.ts";
import { pruneExpired } from "../src/events/dispatcher.ts";
import { registerPushSubscription } from "../src/push/subscriptions.ts";
import { preparePushKeys } from "../src/push/vapid.ts";
import { runAdminCommand } from "./admin-run.ts";
import {
  type Credentials,
  dispatcherFor,
  type Sent,
  secretKey,
  send,
  session,
} from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addIdentityProvider,
  addUser,
  invite,
  memberPassword,
  personalToken,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { newBrowser } from "./push-browser.ts";
import { instanceKey } from "./push-fixtures.ts";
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

const ownerNotLinked =
  "No active workspace owner has an identity at an enabled identity provider, so with password sign-in off no owner could sign in again without the server's shell. Link an owner's account to an enabled provider first.";

const noClient = { ip: null, userAgent: null };

const setPolicy = (
  workspace: Workspace,
  as: Credentials,
  passwordSignIn = false,
): Promise<Sent> =>
  send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
    as,
    body: { passwordSignIn },
  });

const readPolicy = async (workspace: Workspace, as: Credentials) =>
  (await send(workspace.app, "GET", "/api/v1/admin/auth-policy", { as })).body;

const signedIn = async (workspace: Workspace, as: Credentials) =>
  (await send(workspace.app, "GET", "/api/v1/me", { as })).status === 200;

async function openedWith(
  workspace: Workspace,
  credentials: Credentials,
  origin: "sso" | "link" | null,
): Promise<void> {
  await workspace.pool.query(
    "UPDATE web_session SET opened_with = $2 WHERE id_hash = $1",
    [sha256(sessionIdOf(credentials)), origin],
  );
}

async function link(
  workspace: Workspace,
  userId: string,
  providerId: string,
): Promise<void> {
  await workspace.pool.query(
    "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, $3)",
    [userId, providerId, userId],
  );
}

async function linkedOwnerWithSsoSession(workspace: Workspace) {
  const ona = await addUser(workspace, "ona", "admin");
  await link(workspace, ona.id, await addIdentityProvider(workspace));
  await openedWith(workspace, ona.credentials, "sso");
  return ona;
}

async function lastPolicyAudit(workspace: Workspace, entries = 1) {
  const { rows } = await workspace.pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'setPolicy' ORDER BY id DESC LIMIT $1",
    [entries],
  );
  return rows.map((row) => row.detail);
}

describe("turning password sign-in off ends the sessions that a password opened", () => {
  test("it ends every session opened with a password or with no stored way in, keeps single sign-on and link sessions, and answers and audits the number", async () => {
    const workspace = await clockedWorkspace();
    const ona = await addUser(workspace, "ona", "admin");
    await link(workspace, ona.id, await addIdentityProvider(workspace));
    const mia = await addUser(workspace, "mia");
    const again = session(
      await signIn(workspace.app, {
        email: "mia@example.com",
        password: memberPassword,
      }),
    );
    const old = await addUser(workspace, "old");
    await openedWith(workspace, old.credentials, null);
    const viaSso = await addUser(workspace, "sso");
    await openedWith(workspace, viaSso.credentials, "sso");
    const viaLink = await addUser(workspace, "link");
    await openedWith(workspace, viaLink.credentials, "link");
    const key = await personalToken(workspace, ona.credentials, [
      "read",
      "admin",
    ]);
    const before = {
      passwordSignIn: true,
      passwordSessions: { sessions: 5, people: 4, includesYours: true },
      canTurnOffPasswordSignIn: true,
    };
    expect(await readPolicy(workspace, ona.credentials)).toEqual(before);
    expect(await readPolicy(workspace, key)).toEqual({
      ...before,
      passwordSessions: { ...before.passwordSessions, includesYours: false },
    });

    const sent = await setPolicy(workspace, ona.credentials);

    expect([sent.status, sent.body]).toEqual([
      200,
      {
        passwordSignIn: false,
        passwordSessions: { sessions: 0, people: 0, includesYours: false },
        canTurnOffPasswordSignIn: true,
        sessionsEnded: 5,
      },
    ]);
    expect(await lastPolicyAudit(workspace)).toEqual([
      { passwordSignIn: false, sessionsEnded: 5 },
    ]);
    const stillSignedIn = [];
    for (const credentials of [
      workspace.admin,
      ona.credentials,
      mia.credentials,
      again,
      old.credentials,
      viaSso.credentials,
      viaLink.credentials,
      key,
    ]) {
      stillSignedIn.push(await signedIn(workspace, credentials));
    }
    expect(stillSignedIn).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
  });

  test.each([
    "that owner",
    "another owner",
    "the break-glass admin",
    "an API key of another owner",
  ] as const)(
    "while an active owner has an identity at an enabled provider, %s turns it off",
    async (who) => {
      const workspace = await clockedWorkspace();
      const ona = await addUser(workspace, "ona", "admin");
      await link(workspace, ona.id, await addIdentityProvider(workspace));
      const bob = await addUser(workspace, "bob", "admin");
      const callers = {
        "that owner": ona.credentials,
        "another owner": bob.credentials,
        "the break-glass admin": workspace.admin,
        "an API key of another owner": await personalToken(
          workspace,
          bob.credentials,
          ["read", "admin"],
        ),
      };
      const sent = await setPolicy(workspace, callers[who]);
      expect([sent.status, sent.body]).toMatchObject([
        200,
        { passwordSignIn: false, sessionsEnded: 3 },
      ]);
      expect(await signedIn(workspace, callers[who])).toBe(
        who === "an API key of another owner",
      );
    },
  );

  test.each([
    { who: "nobody has an identity", arrange: async () => undefined },
    {
      who: "only a member has one",
      arrange: async (workspace: Workspace, providerId: string) => {
        const mia = await addUser(workspace, "mia");
        await link(workspace, mia.id, providerId);
      },
    },
    {
      who: "the owner who has one is deactivated",
      arrange: async (workspace: Workspace, providerId: string) => {
        const ona = await addUser(workspace, "ona", "admin");
        await link(workspace, ona.id, providerId);
        await send(workspace.app, "PATCH", `/api/v1/users/${ona.id}`, {
          as: workspace.admin,
          body: { deactivated: true },
        });
      },
    },
    {
      who: "the owner has one only at a disabled provider",
      arrange: async (workspace: Workspace) => {
        const ona = await addUser(workspace, "ona", "admin");
        const disabled = await addIdentityProvider(workspace, "dormant", false);
        await link(workspace, ona.id, disabled);
      },
    },
  ])(
    "it is refused and ends nothing while a provider is enabled but $who",
    async ({ arrange }) => {
      const workspace = await clockedWorkspace();
      await arrange(workspace, await addIdentityProvider(workspace));
      const sessions = await count(workspace, "web_session");

      const sent = await setPolicy(workspace, workspace.admin);

      refusedWith(sent, 409, "sign-in-lockout");
      expect(sent.body).toMatchObject({ detail: ownerNotLinked });
      expect(await readPolicy(workspace, workspace.admin)).toMatchObject({
        passwordSignIn: true,
        canTurnOffPasswordSignIn: false,
      });
      expect(await count(workspace, "web_session")).toBe(sessions);
      expect(await lastPolicyAudit(workspace)).toEqual([]);
    },
  );

  test("sending off again ends no session that appeared meanwhile, and turning it on is accepted while no owner has an identity and brings no session back", async () => {
    const workspace = await clockedWorkspace();
    const ona = await linkedOwnerWithSsoSession(workspace);
    expect((await setPolicy(workspace, ona.credentials)).body).toMatchObject({
      sessionsEnded: 1,
    });
    await workspace.pool.query(
      "INSERT INTO web_session (id_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')",
      [sha256("from an older server"), ona.id],
    );

    const again = await setPolicy(workspace, ona.credentials);

    expect([again.status, again.body]).toMatchObject([
      200,
      {
        passwordSignIn: false,
        passwordSessions: { sessions: 1, people: 1, includesYours: false },
        sessionsEnded: 0,
      },
    ]);
    await workspace.pool.query("DELETE FROM user_identity");
    const on = await setPolicy(workspace, ona.credentials, true);
    expect([on.status, on.body]).toMatchObject([
      200,
      {
        passwordSignIn: true,
        canTurnOffPasswordSignIn: false,
        sessionsEnded: 0,
      },
    ]);
    expect(await signedIn(workspace, workspace.admin)).toBe(false);
    expect(await lastPolicyAudit(workspace, 3)).toEqual([
      { passwordSignIn: true, sessionsEnded: 0 },
      { passwordSignIn: false, sessionsEnded: 0 },
      { passwordSignIn: false, sessionsEnded: 1 },
    ]);
  });

  test("when two owners turn it off at once, one request ends the sessions and the other ends none", async () => {
    const workspace = await clockedWorkspace();
    const ona = await linkedOwnerWithSsoSession(workspace);
    const bob = await addUser(workspace, "bob", "admin");
    await openedWith(workspace, bob.credentials, "sso");
    await addUser(workspace, "mia");
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT 1 FROM workspace FOR UPDATE");

    const sent = await runInLockOrder(
      workspace,
      gate,
      () => setPolicy(workspace, ona.credentials),
      () => setPolicy(workspace, bob.credentials),
    );

    expect(sent.map(({ status }) => status)).toEqual([200, 200]);
    const ended = (await lastPolicyAudit(workspace, 2)).map(
      (detail) => detail.sessionsEnded,
    );
    expect(ended.sort()).toEqual([0, 2]);
    expect(
      sent
        .map(({ body }) => (body as { sessionsEnded: number }).sessionsEnded)
        .sort(),
    ).toEqual([0, 2]);
  });

  test("a password sign-in that commits just before the switch goes off loses its session", async () => {
    const workspace = await clockedWorkspace();
    const ona = await linkedOwnerWithSsoSession(workspace);
    const mia = await addUser(workspace, "mia");
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => holdPasswordSignIn(tx),
      request: () => setPolicy(workspace, ona.credentials),
      beforeCommit: (tx) => startSession(tx, mia.id, noClient, "password"),
    });
    expect(sent.body).toMatchObject({
      passwordSignIn: false,
      sessionsEnded: 3,
    });
    expect(
      await count(workspace, `web_session WHERE user_id = '${mia.id}'`),
    ).toBe(0);
  });

  test.each([
    {
      order:
        "holds its session finishes first, and the switch then ends the session and its subscription",
      registersFirst: true,
    },
    {
      order:
        "waits while the switch goes off finds its session ended and stores no subscription",
      registersFirst: false,
    },
  ])("a push registration that $order", async ({ registersFirst }) => {
    const workspace = await clockedWorkspace();
    await preparePushKeys(database(workspace.pool), secretKey);
    const ona = await linkedOwnerWithSsoSession(workspace);
    const mia = await addUser(workspace, "mia");
    const subscriber = {
      userId: ActorId.parse(mia.id),
      sessionIdHash: sha256(sessionIdOf(mia.credentials)),
    };
    const request = {
      endpoint: "https://push.example.test/laptop",
      keys: newBrowser().keys,
      expirationTime: null,
      vapidPublicKey: await instanceKey(workspace),
      channel: "desktop" as const,
    };
    const register = async (tx: Transaction) =>
      (await registerPushSubscription(tx, secretKey, subscriber, request)).kind;
    const turnOff = (tx: Transaction) =>
      applyPasswordSignIn(tx, false, { userId: ona.id, client: noClient });
    const inItsOwnTransaction = <Result>(
      write: (tx: Transaction) => Promise<Result>,
    ) => database(workspace.pool).transaction(write);
    let first: unknown;
    const second = await requestDuringChange(workspace, {
      lock: async (tx) => {
        first = await (registersFirst ? register(tx) : turnOff(tx));
      },
      request: (): Promise<unknown> =>
        registersFirst
          ? inItsOwnTransaction(turnOff)
          : inItsOwnTransaction(register),
    });
    const [registered, switched] = registersFirst
      ? [first, second]
      : [second, first];
    expect(registered).toBe(registersFirst ? "registered" : "session-ended");
    expect(switched).toMatchObject({ passwordSignIn: false, sessionsEnded: 2 });
    expect(await count(workspace, "push_subscription")).toBe(0);
    expect(await signedIn(workspace, mia.credentials)).toBe(false);
  });

  test.each([
    {
      change: "is demoted",
      lock: (tx: Transaction, id: string) =>
        lockAccountForChange(tx, id, "human"),
      beforeCommit: (tx: Transaction, id: string) =>
        tx
          .update(appUser)
          .set({ role: "member" })
          .where(eq(appUser.actorId, id)),
    },
    {
      change: "is deactivated",
      lock: (tx: Transaction, id: string) =>
        deactivateActor(
          tx,
          { id: ActorId.parse(id), kind: "human", handle: Handle.parse("ona") },
          { by: null },
        ),
    },
    {
      change: "unlinks the identity",
      lock: (tx: Transaction) => holdPasswordSignIn(tx),
      beforeCommit: (tx: Transaction, id: string) =>
        tx.delete(userIdentity).where(eq(userIdentity.userId, id)),
    },
  ])(
    "the switch waits while the only owner with an identity $change, and is then refused",
    async ({ lock, beforeCommit }) => {
      const workspace = await clockedWorkspace();
      const ona = await addUser(workspace, "ona", "admin");
      await link(workspace, ona.id, await addIdentityProvider(workspace));
      const sent = await requestDuringChange(workspace, {
        lock: (tx) => lock(tx, ona.id),
        request: () => setPolicy(workspace, workspace.admin),
        beforeCommit: (tx) => beforeCommit?.(tx, ona.id),
      });
      refusedWith(sent, 409, "sign-in-lockout");
      expect(sent.body).toMatchObject({ detail: ownerNotLinked });
      expect(await signedIn(workspace, workspace.admin)).toBe(true);
    },
  );

  test("demoting the only owner with an identity waits for a switch in progress, and both are stored", async () => {
    const workspace = await clockedWorkspace();
    const ona = await addUser(workspace, "ona", "admin");
    await link(workspace, ona.id, await addIdentityProvider(workspace));
    await openedWith(workspace, workspace.admin, "sso");
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        applyPasswordSignIn(tx, false, { userId: ona.id, client: noClient }),
      request: () =>
        send(workspace.app, "PATCH", `/api/v1/users/${ona.id}`, {
          as: workspace.admin,
          body: { role: "member" },
        }),
    });
    expect(sent.body).toMatchObject({ role: "member" });
    expect(await readPolicy(workspace, workspace.admin)).toMatchObject({
      passwordSignIn: false,
      canTurnOffPasswordSignIn: false,
    });
  });
});

describe("sessions that are deleted together are locked in the order of their hash", () => {
  async function sessionsOutOfHashOrder(
    workspace: Workspace,
    userId: string,
    arrange: () => Promise<unknown>,
  ) {
    for (;;) {
      await signIn(workspace.app, {
        email: "mia@example.com",
        password: memberPassword,
      });
      await arrange();
      const { rows } = await workspace.pool.query<{
        held: Buffer;
        free: Buffer;
      }>(
        `SELECT held.id_hash AS held, free.id_hash AS free
         FROM web_session held JOIN web_session free
           ON held.id_hash < free.id_hash AND held.ctid > free.ctid
         WHERE held.user_id = $1 AND free.user_id = $1 LIMIT 1`,
        [userId],
      );
      if (rows[0]) return rows[0];
    }
  }

  test.each([
    {
      deleter: "the password sign-in switch",
      run: async (workspace: Workspace) => {
        const ona = await linkedOwnerWithSsoSession(workspace);
        return () => setPolicy(workspace, ona.credentials);
      },
    },
    {
      deleter: "a deactivation",
      run: async (workspace: Workspace, miaId: string) => () =>
        send(workspace.app, "PATCH", `/api/v1/users/${miaId}`, {
          as: workspace.admin,
          body: { deactivated: true },
        }),
    },
    {
      deleter: "the shell password reset",
      run: async (workspace: Workspace) => () =>
        runAdminCommand(workspace.url, [
          "reset-password",
          "--email",
          "mia@example.com",
        ]),
    },
    {
      deleter: "the pruning job",
      arrange: (workspace: Workspace, miaId: string) =>
        workspace.pool.query(
          "UPDATE web_session SET expires_at = now() - interval '1 second' WHERE user_id = $1",
          [miaId],
        ),
      run: async (workspace: Workspace) => () =>
        pruneExpired(dispatcherFor(workspace).db),
    },
  ])(
    "$deleter that waits for one session has locked none with a higher hash",
    async ({ arrange, run }) => {
      const workspace = await clockedWorkspace();
      const mia = await addUser(workspace, "mia");
      const deleteSessions = await run(workspace, mia.id);
      const { held, free } = await sessionsOutOfHashOrder(
        workspace,
        mia.id,
        async () => arrange?.(workspace, mia.id),
      );
      const gate = await heldTransaction(workspace);
      await gate.query(
        "SELECT 1 FROM web_session WHERE id_hash = $1 FOR UPDATE",
        [held],
      );

      const deleted = deleteSessions();
      settledBeforeTeardown(deleted);
      await untilWaitingOnALock(workspace, {
        waiters: [deleted],
        blockedBy: gate.pid,
      });

      const unlocked = await workspace.pool.query(
        "SELECT 1 FROM web_session WHERE id_hash = $1 FOR UPDATE SKIP LOCKED",
        [free],
      );
      expect(unlocked.rowCount).toBe(1);
      await gate.end("COMMIT");
      await deleted;
      expect(
        await count(workspace, `web_session WHERE user_id = '${mia.id}'`),
      ).toBe(0);
    },
  );
});
