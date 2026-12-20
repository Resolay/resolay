import { OidcIdentityProvider, Problem } from "@resolay/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { endSession } from "../src/auth/sessions.ts";
import { database, type Transaction } from "../src/db/client.ts";
import { deactivateActor } from "../src/db/deactivation.ts";
import { lockUserAccount } from "../src/db/locks.ts";
import { appUser, identityProvider } from "../src/db/schema.ts";
import { type Credentials, send } from "./client.ts";
import { requestDuringChange, waitersOnLocks } from "./during-lock.ts";
import {
  type FakeOidcProvider,
  type FakeUser,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import { addUser, invite, setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  authorizedAtProvider,
  expectDenied,
  expectLinkResult,
  identitiesOf,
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

const changeIssuer = (workspace: OidcWorkspace) => (tx: Transaction) =>
  tx
    .update(identityProvider)
    .set({
      config: sql`jsonb_set(${identityProvider.config}, '{issuer}', '"https://other-issuer.example.test/"')`,
    })
    .where(eq(identityProvider.id, workspace.providerId));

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
      lock: (tx) => deactivateActor(tx, { ...person, kind: "human" }),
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
    const attempt = await database(workspace.pool).transaction(async (tx) => {
      await lockUserAccount(tx, person.id, "share");
      return finish();
    });
    expect((await signedInUser(workspace.app, attempt)).id).toBe(person.id);
  });

  test("two sign-ins and a deactivation of one person running together all finish without a deadlock", async () => {
    const workspace = await workspaceWithOidc();
    const person = await noraSignedIn(workspace);
    const finishes = [
      await authorizedAtProvider(workspace.app),
      await authorizedAtProvider(workspace.app),
    ];
    const [first, second, deactivated] = await Promise.all([
      ...finishes.map((finish) => finish()),
      send(workspace.app, "PATCH", `/api/v1/users/${person.id}`, {
        as: workspace.admin,
        body: { deactivated: true },
      }),
    ]);
    expect(deactivated?.status).toBe(200);
    for (const attempt of [first, second] as RoundTrip[]) {
      expect(attempt.status).toBe(302);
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

  test("an invite that expires while the sign-in waits for its row lock is not accepted", async () => {
    const workspace = await workspaceWithOidc(false);
    await invite(workspace, nora.email, "admin");
    await workspace.pool.query(
      "UPDATE invite SET expires_at = clock_timestamp() + interval '3 seconds'",
    );
    const finish = await authorizedAtProvider(workspace.app);
    const lock = await workspace.pool.connect();
    let pending: Promise<RoundTrip> | undefined;
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT id FROM invite FOR UPDATE");
      pending = finish();
      await waitersOnLocks(workspace.pool, 1);
      const { rows } = await lock.query(
        "SELECT expires_at > clock_timestamp() AS pending FROM invite",
      );
      expect(rows).toEqual([{ pending: true }]);
      await lock.query(
        "SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (SELECT expires_at FROM invite LIMIT 1) - clock_timestamp()) + 0.1))",
      );
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    expectDenied(await (pending as Promise<RoundTrip>), "invite-required");
    expect(await count(workspace, "app_user")).toBe(1);
    expect(await count(workspace, "invite WHERE accepted_at IS NULL")).toBe(1);
  });
});
