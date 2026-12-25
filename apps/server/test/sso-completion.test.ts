import {
  ActorId,
  Email,
  Handle,
  IdentityProviderId,
  OidcIdentityProvider,
  Problem,
} from "@resolay/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { endSession, sessionHashOf } from "../src/auth/sessions.ts";
import { issueSignInLink } from "../src/auth/sign-in-link.ts";
import { completeSso, type SsoRequest } from "../src/auth/sso/sign-in.ts";
import { database, one, type Transaction } from "../src/db/client.ts";
import { deactivateActor } from "../src/db/deactivation.ts";
import { lockIdentitySubject, lockUserAccount } from "../src/db/locks.ts";
import { appUser, identityProvider, userIdentity } from "../src/db/schema.ts";
import { createUser } from "../src/db/users.ts";
import { type Credentials, type Sent, send, session } from "./client.ts";
import { requestDuringChange, waitersOnLocks } from "./during-lock.ts";
import {
  type FakeOidcProvider,
  type FakeUser,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import {
  addUser,
  adminId,
  adminPassword,
  invite,
  memberPassword,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  deviceOf,
  subscribe,
  subscriptionsOf,
  withPush,
} from "./push-fixtures.ts";
import {
  authorizedAtProvider,
  expectDenied,
  expectLinkResult,
  identitiesOf,
  passwordSession,
  type RoundTrip,
  signedInUser,
  ssoRoundTrip,
  twoCodesForOneStart,
} from "./sso-round-trip.ts";

let idp: FakeOidcProvider;
beforeAll(async () => {
  idp = await startFakeOidcProvider("resolay");
});
afterAll(() => idp.close());

const nora = {
  sub: "idp-nora",
  email: "nora@example.com",
  email_verified: true,
  name: "Nora North",
  preferred_username: "nora",
  groups: [],
} satisfies FakeUser;

type OidcWorkspace = Workspace & { providerId: string };

async function workspaceWithOidc(jit = true): Promise<OidcWorkspace> {
  const workspace = await setUpWorkspace();
  const created = await send(
    workspace.app,
    "POST",
    "/api/v1/admin/identity-providers",
    {
      as: workspace.admin,
      body: {
        preset: "generic-oidc",
        slug: "corp",
        displayName: "Corp",
        fields: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        jit: { enabled: jit, allowedDomains: [] },
      },
    },
  );
  expect(created.status).toBe(201);
  idp.signInAs(nora);
  return {
    ...workspace,
    providerId: OidcIdentityProvider.parse(created.body).id,
  };
}

async function count(workspace: Workspace, query: string): Promise<number> {
  const { rows } = await workspace.pool.query(
    `SELECT count(*)::int AS n FROM ${query}`,
  );
  return rows[0].n;
}

async function storedRows(workspace: Workspace) {
  return {
    users: await count(workspace, "app_user"),
    identities: await count(workspace, "user_identity"),
    sessions: await count(workspace, "web_session"),
  };
}

async function ssoAudit(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    "SELECT action, outcome, user_id, detail->>'reason' AS reason FROM auth_audit WHERE action IN ('ssoLogin', 'ssoLink') ORDER BY at, id",
  );
  return rows;
}

function expectFlowRefused(attempt: RoundTrip, detail?: RegExp): void {
  expect(attempt.status).toBe(400);
  expect(attempt.credentials).toBeNull();
  const body = Problem.parse(attempt.body);
  expect(body.type).toBe("urn:resolay:problem:sso-flow-missing");
  if (detail) expect(body.detail).toMatch(detail);
}

async function noraSignedIn(workspace: OidcWorkspace) {
  const user = await signedInUser(
    workspace.app,
    await ssoRoundTrip(workspace.app),
  );
  return { id: user.id, handle: user.handle };
}

const holdProviderRow = (workspace: OidcWorkspace) => (tx: Transaction) =>
  tx
    .select({ id: identityProvider.id })
    .from(identityProvider)
    .where(eq(identityProvider.id, workspace.providerId))
    .for("update");

function sessionIdOf(credentials: Credentials): string {
  if (credentials.kind !== "session") throw new Error("Not a session");
  return credentials.sessionId;
}

function expireDuringWait(
  table: "invite" | "sso_flow" | "web_session",
  waitingPid: number,
) {
  return sql`
    UPDATE ${sql.identifier(table)}
    SET expires_at = waiting.xact_start + (clock_timestamp() - waiting.xact_start) / 2
    FROM pg_stat_activity AS waiting
    WHERE waiting.pid = ${waitingPid}`;
}

const changeIssuer = (workspace: OidcWorkspace) => (tx: Transaction) =>
  tx
    .update(identityProvider)
    .set({
      config: sql`jsonb_set(${identityProvider.config}, '{issuer}', '"https://other-issuer.example.test/"')`,
    })
    .where(eq(identityProvider.id, workspace.providerId));

describe("a session stores how it was opened", () => {
  const ways: {
    way: string;
    openedWith: string;
    jit?: boolean;
    open: (workspace: OidcWorkspace) => Promise<Credentials | null>;
  }[] = [
    {
      way: "workspace setup",
      openedWith: "password",
      open: async (workspace) => workspace.admin,
    },
    {
      way: "a password sign-in",
      openedWith: "password",
      open: (workspace) =>
        passwordSession(workspace, "root@example.com", adminPassword),
    },
    {
      way: "an invite accepted with a password",
      openedWith: "password",
      open: async (workspace) => {
        const token = await invite(workspace, "ada@example.com");
        return session(
          await send(
            workspace.app,
            "POST",
            `/api/v1/invite-tokens/${token}/accept`,
            {
              body: {
                handle: "ada",
                displayName: "Ada",
                password: memberPassword,
              },
            },
          ),
        );
      },
    },
    {
      way: "single sign-on that creates an account",
      openedWith: "sso",
      jit: true,
      open: async (workspace) =>
        (await ssoRoundTrip(workspace.app)).credentials,
    },
    {
      way: "single sign-on that accepts an invite",
      openedWith: "sso",
      open: async (workspace) => {
        await invite(workspace, nora.email);
        return (await ssoRoundTrip(workspace.app)).credentials;
      },
    },
    {
      way: "single sign-on with a linked identity",
      openedWith: "sso",
      open: async (workspace) => {
        await invite(workspace, nora.email);
        await ssoRoundTrip(workspace.app);
        return (await ssoRoundTrip(workspace.app)).credentials;
      },
    },
    {
      way: "a sign-in link",
      openedWith: "link",
      open: async (workspace) => {
        const token = await issueSignInLink(
          database(workspace.pool),
          await adminId(workspace),
        );
        return session(
          await send(workspace.app, "POST", `/api/v1/sign-in-links/${token}`),
        );
      },
    },
  ];

  test.each(ways)(
    "$way stores $openedWith",
    async ({ openedWith, jit = false, open }) => {
      const workspace = await workspaceWithOidc(jit);
      const opened = await open(workspace);
      if (!opened) throw new Error("No session was opened");
      const { rows } = await workspace.pool.query(
        "SELECT opened_with FROM web_session WHERE id_hash = $1",
        [Buffer.from(sessionHashOf(sessionIdOf(opened)), "base64url")],
      );
      expect(rows).toEqual([{ opened_with: openedWith }]);
    },
  );
});

describe("the known browser cookie of a single sign-on", () => {
  const browsers = (workspace: Workspace) =>
    count(workspace, "known_browser JOIN app_user ON actor_id = user_id");
  const browserCookies = (attempt: RoundTrip) =>
    attempt.callbackCookies.filter((cookie) =>
      cookie.startsWith("resolay_browser_"),
    );

  test("is issued for an account that has a password", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia", "member", nora.email);
    const before = await browsers(workspace);
    const attempt = await ssoRoundTrip(workspace.app);
    expect((await signedInUser(workspace.app, attempt)).id).toBe(mia.id);
    expect(browserCookies(attempt)).toEqual([
      expect.stringMatching(
        new RegExp(`^resolay_browser_${mia.id}=[A-Za-z0-9_-]{43}; `),
      ),
    ]);
    expect(await browsers(workspace)).toBe(before + 1);
  });

  test("is not issued for an account without a password", async () => {
    const workspace = await workspaceWithOidc();
    const before = await browsers(workspace);
    const attempt = await ssoRoundTrip(workspace.app);
    await signedInUser(workspace.app, attempt);
    expect(browserCookies(attempt)).toEqual([]);
    expect(await browsers(workspace)).toBe(before);
  });
});

describe("an OIDC sign-in in a browser that has a session", () => {
  test("ends that session and moves its push subscription to the new session of the same person", async () => {
    const workspace = await withPush(await workspaceWithOidc());
    await addUser(workspace, "mia", "member", nora.email);
    const had = await passwordSession(workspace, nora.email, memberPassword);
    const subscription = await subscribe(
      workspace,
      had,
      deviceOf(workspace.pushService, "laptop"),
    );
    const attempt = await ssoRoundTrip(workspace.app, { as: had });
    await signedInUser(workspace.app, attempt);
    const before = await send(workspace.app, "GET", "/api/v1/me", { as: had });
    expect(before.status).toBe(401);
    expect(
      await subscriptionsOf(workspace, attempt.credentials as Credentials),
    ).toEqual([subscription]);
  });
});

describe("an OIDC completion is bound to the provider's issuer when the code was exchanged", () => {
  test("a sign-in whose provider issuer changes before the account is written is refused, and nothing is stored", async () => {
    const workspace = await workspaceWithOidc();
    const before = await storedRows(workspace);
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: holdProviderRow(workspace),
      request: finish,
      beforeCommit: changeIssuer(workspace),
    });
    expectFlowRefused(attempt, /issuer changed/);
    expect(await storedRows(workspace)).toEqual(before);
    expect(await ssoAudit(workspace)).toMatchObject([
      { action: "ssoLogin", outcome: "denied", reason: "provider-changed" },
    ]);
  });

  test("a link whose provider issuer changes before the identity is written is refused, and links nothing", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    const finish = await authorizedAtProvider(workspace.app, {
      as: mia.credentials,
      link: true,
    });
    const attempt = await requestDuringChange(workspace, {
      lock: holdProviderRow(workspace),
      request: finish,
      beforeCommit: changeIssuer(workspace),
    });
    expectFlowRefused(attempt, /issuer changed/);
    expect(await identitiesOf(workspace, mia.credentials)).toEqual([]);
  });

  test("a change of another provider setting in the same window still completes the sign-in", async () => {
    const workspace = await workspaceWithOidc();
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: holdProviderRow(workspace),
      request: finish,
      beforeCommit: (tx) =>
        tx
          .update(identityProvider)
          .set({ displayName: "Corp SSO" })
          .where(eq(identityProvider.id, workspace.providerId)),
    });
    expect((await signedInUser(workspace.app, attempt)).email).toBe(nora.email);
  });
});

describe("an OIDC flow completes once", () => {
  test("a second code for the same start is refused and signs nobody in", async () => {
    const workspace = await workspaceWithOidc();
    const [first, second] = await twoCodesForOneStart(workspace.app);
    expect((await signedInUser(workspace.app, await first())).email).toBe(
      nora.email,
    );
    expectFlowRefused(await second());
    expect(await count(workspace, "web_session")).toBe(2);
  });

  test("a second code for the same link start is refused, also after the link was removed, and does not link again", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    const [first, second] = await twoCodesForOneStart(workspace.app, {
      as: mia.credentials,
      link: true,
    });
    expectLinkResult(await first(), "linked");
    const [linked] = await identitiesOf(workspace, mia.credentials);
    const unlinked = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${linked?.id}`,
      { as: mia.credentials },
    );
    expect(unlinked.status).toBe(204);
    expectFlowRefused(await second());
    expect(await identitiesOf(workspace, mia.credentials)).toEqual([]);
  });
});

describe("SSO completion acts on the account state that holds when it commits", () => {
  test("a deactivation that commits while a sign-in waits leaves no session, also after reactivation", async () => {
    const workspace = await workspaceWithOidc();
    const person = await noraSignedIn(workspace);
    await workspace.pool.query("DELETE FROM web_session WHERE user_id = $1", [
      person.id,
    ]);
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) =>
        deactivateActor(tx, { ...person, kind: "human" }, { by: null }),
      request: finish,
    });
    expectDenied(attempt, "deactivated");
    const reactivated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${person.id}`,
      { as: workspace.admin, body: { deactivated: false } },
    );
    expect(reactivated.status).toBe(200);
    expect(
      await count(workspace, `web_session WHERE user_id = '${person.id}'`),
    ).toBe(0);
  });

  test("a logout of the starting session that commits while a link waits links nothing", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    const finish = await authorizedAtProvider(workspace.app, {
      as: mia.credentials,
      link: true,
    });
    const { sessionId } = mia.credentials as Extract<
      Credentials,
      { kind: "session" }
    >;
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: finish,
      beforeCommit: (tx) => endSession(tx, sessionId),
    });
    expectLinkResult(attempt, "session-changed");
    expect(await count(workspace, "user_identity")).toBe(0);
  });

  test("a promotion to admin that commits while a sign-in waits refuses linking by email", async () => {
    const workspace = await workspaceWithOidc();
    const member = await addUser(workspace, "nora");
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, member.id, "change"),
      request: finish,
      beforeCommit: (tx) =>
        tx
          .update(appUser)
          .set({ role: "admin" })
          .where(eq(appUser.actorId, member.id)),
    });
    expectDenied(attempt, "link-from-settings");
    expect(await count(workspace, "user_identity")).toBe(0);
  });

  test("sign-ins of one person share the account lock, so one waits for no other", async () => {
    const workspace = await workspaceWithOidc();
    const person = await noraSignedIn(workspace);
    const finish = await authorizedAtProvider(workspace.app);
    const attempts: Promise<RoundTrip>[] = [];
    let answered = false;
    try {
      await database(workspace.pool).transaction(async (tx) => {
        await lockUserAccount(tx, person.id, "share");
        attempts.push(
          finish().finally(() => {
            answered = true;
          }),
        );
        await vi.waitFor(() => expect(answered).toBe(true), {
          timeout: 3000,
        });
      });
    } finally {
      await Promise.allSettled(attempts);
    }
    const signedIn = one(await Promise.all(attempts));
    expect((await signedInUser(workspace.app, signedIn)).id).toBe(person.id);
  });

  test("two sign-ins holding one person's account together and a deactivation queued behind them all finish without a deadlock", async () => {
    const workspace = await workspaceWithOidc();
    const person = await noraSignedIn(workspace);
    const finishes = [
      await authorizedAtProvider(workspace.app),
      await authorizedAtProvider(workspace.app),
    ];
    const requests: Promise<RoundTrip | Sent>[] = [];
    try {
      await database(workspace.pool).transaction(async (tx) => {
        await lockIdentitySubject(tx, workspace.providerId, nora.sub);
        requests.push(...finishes.map((finish) => finish()));
        await waitersOnLocks(workspace.pool, 2);
        requests.push(
          send(workspace.app, "PATCH", `/api/v1/users/${person.id}`, {
            as: workspace.admin,
            body: { deactivated: true },
          }),
        );
        await waitersOnLocks(workspace.pool, 3);
      });
    } finally {
      await Promise.allSettled(requests);
    }
    const [first, second, deactivated] = await Promise.all(requests);
    expect((deactivated as Sent).status).toBe(200);
    for (const attempt of [first, second] as RoundTrip[]) {
      expect(attempt.status).toBe(302);
      expect(attempt.credentials).not.toBeNull();
    }
    expect(
      await count(workspace, `web_session WHERE user_id = '${person.id}'`),
    ).toBe(0);
  });

  test("two first sign-ins of one subject reach the one account the first created, and both are audited", async () => {
    const workspace = await workspaceWithOidc();
    const finishes = [
      await authorizedAtProvider(workspace.app),
      await authorizedAtProvider(workspace.app),
    ];
    const handle = await workspace.pool.connect();
    let attempts: Promise<RoundTrip[]> | undefined;
    try {
      await handle.query("BEGIN");
      await handle.query(
        "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'nora', 'Placeholder')",
      );
      attempts = Promise.all(finishes.map((finish) => finish()));
      await waitersOnLocks(workspace.pool, 2);
    } finally {
      await handle.query("ROLLBACK");
      handle.release();
    }
    const signedIn = await Promise.all(
      (await attempts).map((attempt) => signedInUser(workspace.app, attempt)),
    );
    expect(signedIn[0]?.id).toBe(signedIn[1]?.id);
    expect(await count(workspace, "app_user")).toBe(2);
    expect(await ssoAudit(workspace)).toMatchObject([
      { action: "ssoLogin", outcome: "success", user_id: signedIn[0]?.id },
      { action: "ssoLogin", outcome: "success", user_id: signedIn[0]?.id },
    ]);
  });

  test("an admin invite accepted through single sign-on makes an admin who is not an owner", async () => {
    const workspace = await workspaceWithOidc(false);
    await invite(workspace, nora.email, "admin");
    const me = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(me).toMatchObject({ role: "admin", workspaceRole: "admin" });
    const { rows } = await workspace.pool.query(
      "SELECT role, owner FROM app_user WHERE email = $1",
      [nora.email],
    );
    expect(rows).toEqual([{ role: "admin", owner: false }]);
  });

  test("an invite that expires while the sign-in waits for its row lock is not accepted", async () => {
    const workspace = await workspaceWithOidc(false);
    await invite(workspace, nora.email, "admin");
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) => tx.execute(sql`SELECT id FROM invite FOR UPDATE`),
      request: finish,
      beforeCommit: (tx, waitingPid) =>
        tx.execute(expireDuringWait("invite", waitingPid)),
    });
    expectDenied(attempt, "invite-required");
    expect(await count(workspace, "app_user")).toBe(1);
    expect(await count(workspace, "invite WHERE accepted_at IS NULL")).toBe(1);
  });

  test("a flow that expires while its link waits for the account is refused, and links nothing", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    const finish = await authorizedAtProvider(workspace.app, {
      as: mia.credentials,
      link: true,
    });
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: finish,
      beforeCommit: (tx, waitingPid) =>
        tx.execute(expireDuringWait("sso_flow", waitingPid)),
    });
    expectFlowRefused(attempt);
    expect(await count(workspace, "user_identity")).toBe(0);
  });

  test("a starting session that expires while its link waits for the account is refused, and links nothing", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    const finish = await authorizedAtProvider(workspace.app, {
      as: mia.credentials,
      link: true,
    });
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: finish,
      beforeCommit: (tx, waitingPid) =>
        tx.execute(expireDuringWait("web_session", waitingPid)),
    });
    expectLinkResult(attempt, "session-changed");
    expect(await count(workspace, "user_identity")).toBe(0);
  });
});

describe("SSO completion refuses what changed while it waited", () => {
  test("an OIDC link finished in a new session of the same person after the starting session logged out is refused, and links nothing", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    const replacement = await passwordSession(
      workspace,
      "mia@example.com",
      memberPassword,
    );
    const finish = await authorizedAtProvider(workspace.app, {
      as: mia.credentials,
      link: true,
      callbackAs: replacement,
    });
    const loggedOut = await send(workspace.app, "POST", "/api/v1/auth/logout", {
      as: mia.credentials,
    });
    expect(loggedOut.status).toBe(204);
    expectDenied(await finish(), "session-changed");
    expect(await identitiesOf(workspace, replacement)).toEqual([]);
  });

  test("a provider deleted while a callback waits for it refuses the sign-in without a deadlock, and stores nothing", async () => {
    const workspace = await workspaceWithOidc();
    const before = await storedRows(workspace);
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: holdProviderRow(workspace),
      request: finish,
      beforeCommit: (tx) =>
        tx
          .delete(identityProvider)
          .where(eq(identityProvider.id, workspace.providerId)),
    });
    expectDenied(attempt, "provider-disabled");
    expect(await storedRows(workspace)).toEqual(before);
  });

  test("a provider disabled while a callback waits for it refuses the sign-in, and stores nothing", async () => {
    const workspace = await workspaceWithOidc();
    const before = await storedRows(workspace);
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: holdProviderRow(workspace),
      request: finish,
      beforeCommit: (tx) =>
        tx
          .update(identityProvider)
          .set({ enabled: false })
          .where(eq(identityProvider.id, workspace.providerId)),
    });
    expectDenied(attempt, "provider-disabled");
    expect(await storedRows(workspace)).toEqual(before);
  });

  test.each([
    { change: "disabling", method: "PATCH", body: { enabled: false } },
    { change: "deleting", method: "DELETE", body: undefined },
  ] as const)(
    "$change a provider waits for a sign-in that already holds it, and both finish without a deadlock",
    async ({ method, body }) => {
      const workspace = await workspaceWithOidc();
      const member = await addUser(workspace, "nora");
      const finish = await authorizedAtProvider(workspace.app);
      let changed: Promise<Sent> | undefined;
      const attempt = await requestDuringChange(workspace, {
        lock: (tx) => lockUserAccount(tx, member.id, "change"),
        request: finish,
        beforeCommit: async () => {
          changed = send(
            workspace.app,
            method,
            `/api/v1/admin/identity-providers/${workspace.providerId}`,
            { as: workspace.admin, body },
          );
          await waitersOnLocks(workspace.pool, 2);
        },
      });
      expect((await signedInUser(workspace.app, attempt)).id).toBe(member.id);
      expect((await changed)?.status).toBe(method === "PATCH" ? 200 : 204);
    },
  );

  test("a provider deleted while a start records its flow answers not found and records no flow", async () => {
    const workspace = await workspaceWithOidc();
    const started = await requestDuringChange(workspace, {
      lock: holdProviderRow(workspace),
      request: async () =>
        await workspace.app.request("/api/v1/auth/sso/corp/start"),
      beforeCommit: (tx) =>
        tx
          .delete(identityProvider)
          .where(eq(identityProvider.id, workspace.providerId)),
    });
    expect(started.status).toBe(404);
    expect(await count(workspace, "sso_flow")).toBe(0);
  });

  test("an email-trust change to never that commits while a sign-in waits for the provider refuses linking by email", async () => {
    const workspace = await workspaceWithOidc();
    await addUser(workspace, "nora");
    const before = await storedRows(workspace);
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: holdProviderRow(workspace),
      request: finish,
      beforeCommit: (tx) =>
        tx
          .update(identityProvider)
          .set({ emailTrust: "never" })
          .where(eq(identityProvider.id, workspace.providerId)),
    });
    expectDenied(attempt, "email-in-use");
    expect(await storedRows(workspace)).toEqual(before);
  });

  test("an unlink and a new account for the asserted email that commit while a link of the same identity waits do not let the retry link it again", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    expectLinkResult(
      await ssoRoundTrip(workspace.app, { as: mia.credentials, link: true }),
      "linked",
    );
    const finish = await authorizedAtProvider(workspace.app, {
      as: mia.credentials,
      link: true,
    });
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: finish,
      beforeCommit: async (tx) => {
        await tx.delete(userIdentity).where(eq(userIdentity.userId, mia.id));
        await createUser(tx, {
          email: Email.parse(nora.email),
          emailTrusted: true,
          handle: Handle.parse("nora"),
          displayName: "Nora",
          role: "member",
          owner: false,
          passwordHash: null,
          breakGlass: false,
        });
      },
    });
    expectLinkResult(attempt, "response-refused");
    expect(await count(workspace, "user_identity")).toBe(0);
  });

  test("a flow that expires while JIT provisioning waits for a handle another transaction holds is refused, and creates nothing", async () => {
    const workspace = await workspaceWithOidc();
    const before = await storedRows(workspace);
    const finish = await authorizedAtProvider(workspace.app);
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'nora', 'Placeholder')`,
        ),
      request: finish,
      beforeCommit: (tx, waitingPid) =>
        tx.execute(expireDuringWait("sso_flow", waitingPid)),
    });
    expectFlowRefused(attempt);
    expect(await storedRows(workspace)).toEqual(before);
  });

  test("an invite that expires while the new account's identity waits for another transaction's insert of that identity is not accepted", async () => {
    const workspace = await workspaceWithOidc(false);
    const mia = await addUser(workspace, "mia");
    await invite(workspace, nora.email, "admin");
    const before = await storedRows(workspace);
    await workspace.pool.query(
      "UPDATE invite SET expires_at = clock_timestamp() + interval '2 seconds' WHERE email = $1",
      [nora.email],
    );
    const finish = await authorizedAtProvider(workspace.app);
    const holder = await workspace.pool.connect();
    const attempts: Promise<RoundTrip>[] = [];
    try {
      await holder.query("BEGIN");
      await holder.query(
        "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, $3)",
        [mia.id, workspace.providerId, nora.sub],
      );
      attempts.push(finish());
      await waitersOnLocks(workspace.pool, 1);
      await holder.query(
        "SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (SELECT expires_at FROM invite WHERE email = $1) - clock_timestamp()) + 0.1))",
        [nora.email],
      );
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await Promise.allSettled(attempts);
    }
    expectDenied(one(await Promise.all(attempts)), "invite-required");
    expect(await storedRows(workspace)).toEqual(before);
    expect(
      await count(
        workspace,
        `invite WHERE accepted_at IS NULL AND email = '${nora.email}'`,
      ),
    ).toBe(1);
  });

  test("an identity that first appears under the lock beside a new owner of the asserted email, and is unlinked before the retry, is not linked again by the retry", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    const { rows } = await workspace.pool.query<{ issuer: string }>(
      "SELECT config->>'issuer' AS issuer FROM identity_provider WHERE id = $1",
      [workspace.providerId],
    );
    const request: SsoRequest = {
      provider: {
        id: IdentityProviderId.parse(workspace.providerId),
        issuer: one(rows).issuer,
      },
      flowId: null,
      claims: {
        subject: nora.sub,
        email: Email.parse(nora.email),
        emailVerified: true,
        name: null,
        username: null,
        groups: [],
      },
      intent: {
        kind: "link",
        userId: ActorId.parse(mia.id),
        sessionHash: sessionHashOf(sessionIdOf(mia.credentials)),
      },
      client: { ip: null, userAgent: null },
    };
    const outcome = await requestDuringChange(workspace, {
      lock: (tx) => lockIdentitySubject(tx, workspace.providerId, nora.sub),
      request: () =>
        completeSso(database(workspace.pool), request, async () => {
          await workspace.pool.query(
            "DELETE FROM user_identity WHERE user_id = $1",
            [mia.id],
          );
        }),
      beforeCommit: async (tx) => {
        await tx.insert(userIdentity).values({
          userId: mia.id,
          providerId: workspace.providerId,
          subject: nora.sub,
        });
        await createUser(tx, {
          email: Email.parse(nora.email),
          emailTrusted: true,
          handle: Handle.parse("nora"),
          displayName: "Nora",
          role: "member",
          owner: false,
          passwordHash: null,
          breakGlass: false,
        });
      },
    });
    expect(outcome).toEqual({ outcome: "denied", reason: "response-refused" });
    expect(await count(workspace, "user_identity")).toBe(0);
  });

  test("a callback refused because its provider is disabled cannot be replayed after the provider is enabled again", async () => {
    const workspace = await workspaceWithOidc();
    const before = await storedRows(workspace);
    const setEnabled = async (enabled: boolean) => {
      const sent = await send(
        workspace.app,
        "PATCH",
        `/api/v1/admin/identity-providers/${workspace.providerId}`,
        { as: workspace.admin, body: { enabled } },
      );
      expect(sent.status).toBe(200);
    };
    const finish = await authorizedAtProvider(workspace.app);
    await setEnabled(false);
    expectDenied(await finish(), "provider-disabled");
    await setEnabled(true);
    expectFlowRefused(await finish());
    expect(await storedRows(workspace)).toEqual(before);
  });

  test("an unlink that commits while a link of the same identity waits is not undone", async () => {
    const workspace = await workspaceWithOidc();
    const mia = await addUser(workspace, "mia");
    expectLinkResult(
      await ssoRoundTrip(workspace.app, { as: mia.credentials, link: true }),
      "linked",
    );
    const finish = await authorizedAtProvider(workspace.app, {
      as: mia.credentials,
      link: true,
    });
    const attempt = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: finish,
      beforeCommit: (tx) =>
        tx.delete(userIdentity).where(eq(userIdentity.userId, mia.id)),
    });
    expectLinkResult(attempt, "response-refused");
    expect(await identitiesOf(workspace, mia.credentials)).toEqual([]);
  });
});
