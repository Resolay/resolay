import {
  EventsPage,
  OidcIdentityProvider,
  sessionCookieName,
  signInReturnParameter,
  ssoFlowCookieName,
} from "@resolay/schema";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import * as secrets from "../src/auth/secrets.ts";
import { type Credentials, publicUrl, send } from "./client.ts";
import {
  type FakeOidcProvider,
  type FakeUser,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import {
  addUser,
  adminPassword,
  invite,
  longestAuthorizationRequest,
  memberPassword,
  personalToken,
  setUpWorkspace,
  type Workspace,
  withSessionsThatStay,
} from "./fixtures.ts";
import {
  authorizedAtProvider,
  expectDenied,
  expectLinkResult,
  identitiesOf,
  passwordSession,
  signedInUser,
  ssoRoundTrip,
} from "./sso-round-trip.ts";

let idp: FakeOidcProvider;
beforeAll(async () => {
  idp = await startFakeOidcProvider("resolay");
});
afterAll(() => idp.close());

const presetsUnderTest = [
  {
    name: "the Authentik preset",
    preset: "authentik-oidc",
    fields: () => ({
      baseUrl: idp.origin,
      applicationSlug: "resolay",
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
    }),
  },
  {
    name: "Generic OIDC pointed at the same issuer",
    preset: "generic-oidc",
    fields: () => ({
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
    }),
  },
] as const;

const jitForAll = { jit: { enabled: true, allowedDomains: [] } };

async function auditRows(workspace: Workspace, action: string) {
  const { rows } = await workspace.pool.query(
    "SELECT outcome, user_id, detail->>'reason' AS reason, detail->>'decision' AS decision FROM auth_audit WHERE action = $1 ORDER BY at, id",
    [action],
  );
  return rows;
}

async function ssoAttempts(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    "SELECT action, outcome, user_id, provider_id, detail FROM auth_audit WHERE action IN ('ssoLogin', 'ssoLink') ORDER BY at, id",
  );
  return rows;
}

async function rowCount(workspace: Workspace, query: string): Promise<number> {
  const { rows } = await workspace.pool.query(
    `SELECT count(*)::int AS n FROM ${query}`,
  );
  return rows[0].n;
}

const identitiesOfPeople = "user_identity WHERE subject <> 'linked-owner'";

async function accountRowCounts(workspace: Workspace) {
  return {
    users: await rowCount(workspace, "app_user"),
    identities: await rowCount(workspace, "user_identity"),
    sessions: await rowCount(workspace, "web_session"),
  };
}

async function setPasswordSignIn(
  workspace: Workspace,
  passwordSignIn: boolean,
): Promise<void> {
  if (!passwordSignIn) await withSessionsThatStay(workspace);
  const sent = await send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
    as: workspace.admin,
    body: { passwordSignIn },
  });
  expect(sent.status).toBe(200);
}

async function providerIdOf(workspace: Workspace, slug: string) {
  const { rows } = await workspace.pool.query(
    "SELECT id FROM identity_provider WHERE slug = $1",
    [slug],
  );
  return rows[0].id as string;
}

async function setProviderEnabled(
  workspace: Workspace,
  slug: string,
  enabled: boolean,
): Promise<void> {
  const sent = await send(
    workspace.app,
    "PATCH",
    `/api/v1/admin/identity-providers/${await providerIdOf(workspace, slug)}`,
    { as: workspace.admin, body: { enabled } },
  );
  expect(sent.status).toBe(200);
}

async function deleteProvider(workspace: Workspace, slug: string) {
  return send(
    workspace.app,
    "DELETE",
    `/api/v1/admin/identity-providers/${await providerIdOf(workspace, slug)}`,
    { as: workspace.admin },
  );
}

function expectProviderInUse(sent: { status: number; body: unknown }): void {
  expect(sent.status).toBe(409);
  expect(sent.body).toMatchObject({
    type: "urn:resolay:problem:identity-provider-in-use",
  });
}

const nora: FakeUser = {
  sub: "idp-nora",
  email: "nora@example.com",
  email_verified: true,
  name: "Nora North",
  preferred_username: "nora",
  groups: ["engineering"],
};

async function workspaceWithGenericProvider(
  idp: FakeOidcProvider,
  slug = "corp",
) {
  const workspace = await setUpWorkspace();
  const created = await send(
    workspace.app,
    "POST",
    "/api/v1/admin/identity-providers",
    {
      as: workspace.admin,
      body: {
        preset: "generic-oidc",
        slug,
        displayName: "Corp",
        fields: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        ...jitForAll,
      },
    },
  );
  expect(created.status).toBe(201);
  return { ...workspace, provider: OidcIdentityProvider.parse(created.body) };
}

test("a generic provider defaults to the body method when discovery advertises both methods and the token endpoint only accepts the body method", async () => {
  const provider = await startFakeOidcProvider("resolay", {
    tokenEndpointAuthMethods: ["client_secret_basic", "client_secret_post"],
    registeredTokenEndpointAuthMethod: "client_secret_post",
  });
  try {
    const workspace = await workspaceWithGenericProvider(provider);
    expect(workspace.provider.config.tokenEndpointAuthMethod).toBe(
      "client_secret_post",
    );
    provider.signInAs(nora);
    const attempt = await ssoRoundTrip(workspace.app);
    expect((await signedInUser(workspace.app, attempt)).email).toBe(nora.email);
  } finally {
    await provider.close();
  }
});

test("a generic provider patched to client_secret_basic sends the secret with HTTP Basic after discovery is cached", async () => {
  const provider = await startFakeOidcProvider("resolay", {
    tokenEndpointAuthMethods: ["client_secret_basic"],
  });
  try {
    const workspace = await workspaceWithGenericProvider(provider);
    provider.signInAs(nora);
    const finish = await authorizedAtProvider(workspace.app);
    const updated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${workspace.provider.id}`,
      {
        as: workspace.admin,
        body: { config: { tokenEndpointAuthMethod: "client_secret_basic" } },
      },
    );
    expect(updated.status).toBe(200);
    expect(
      OidcIdentityProvider.parse(updated.body).config.tokenEndpointAuthMethod,
    ).toBe("client_secret_basic");
    expect((await signedInUser(workspace.app, await finish())).email).toBe(
      nora.email,
    );
    expect(provider.discoveryRequests).toBe(2);
  } finally {
    await provider.close();
  }
});

test("an OIDC sign-in started with a return path to /oauth/authorize ends there, and an absolute, protocol-relative, or backslash return path is ignored for the app's start page", async () => {
  const workspace = await workspaceWithGenericProvider(idp);
  const returnTo = "/oauth/authorize?response_type=code&client_id=abc";
  for (const [redirect, location] of [
    [returnTo, `${publicUrl.origin}${returnTo}`],
    ["https://attacker.example.test/", `${publicUrl.origin}/`],
    ["//attacker.example.test/", `${publicUrl.origin}/`],
    ["/\\attacker.example.test/", `${publicUrl.origin}/`],
    ["/\t/attacker.example.test/", `${publicUrl.origin}/`],
  ] as const) {
    idp.signInAs(nora);
    const attempt = await ssoRoundTrip(workspace.app, {
      startQuery: `?${new URLSearchParams({ [signInReturnParameter]: redirect })}`,
    });
    expect([redirect, attempt.location]).toEqual([redirect, location]);
    expect((await signedInUser(workspace.app, attempt)).email).toBe(nora.email);
  }
});

test("the longest authorization request /oauth/authorize accepts, 1,280 characters ending in backslashes, signs in through OIDC with a 63-character provider slug: the flow cookie stays under 4,000 bytes and the sign-in returns to the request, which reaches the consent page", async () => {
  const slug = "s".repeat(63);
  const workspace = await workspaceWithGenericProvider(idp, slug);
  const longest = await longestAuthorizationRequest(workspace);
  const toSignIn = await workspace.app.request(longest);
  expect(toSignIn.status).toBe(302);
  const returnPath = new URL(
    toSignIn.headers.get("location") ?? "",
  ).searchParams.get(signInReturnParameter);
  expect(returnPath).toBe(longest);
  idp.signInAs(nora);
  const attempt = await ssoRoundTrip(workspace.app, {
    slug,
    startQuery: `?${new URLSearchParams({ [signInReturnParameter]: longest })}`,
  });
  const flowCookie = attempt.startCookies
    .map((header) => header.split(";")[0] ?? "")
    .find((pair) => pair.startsWith(`${ssoFlowCookieName}=`));
  expect(flowCookie?.replace("=", "").length).toBeLessThan(4000);
  expect(attempt.location).toBe(`${publicUrl.origin}${longest}`);
  const signedIn = attempt.credentials;
  if (signedIn?.kind !== "session")
    throw new Error("The sign-in set no session");
  const consent = await workspace.app.request(longest, {
    headers: { cookie: `${sessionCookieName}=${signedIn.sessionId}` },
  });
  expect(consent.status).toBe(302);
  expect(new URL(consent.headers.get("location") ?? "").pathname).toBe(
    "/oauth/consent",
  );
});

describe.each(presetsUnderTest)("single sign-on with $name", (subject) => {
  async function addProvider(
    workspace: Workspace,
    slug: string,
    settings: Record<string, unknown> = {},
  ): Promise<void> {
    const created = await send(
      workspace.app,
      "POST",
      "/api/v1/admin/identity-providers",
      {
        as: workspace.admin,
        body: {
          preset: subject.preset,
          slug,
          displayName: "Corp",
          fields: subject.fields(),
          ...settings,
        },
      },
    );
    expect(created.status).toBe(201);
  }

  async function workspaceWithSso(
    settings: Record<string, unknown> = {},
  ): Promise<Workspace> {
    const workspace = await setUpWorkspace();
    await addProvider(workspace, "corp", settings);
    return workspace;
  }

  test("a newcomer completes the redirect round trip with PKCE and gets a session", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    const before = idp.userinfoRequests;
    const attempt = await ssoRoundTrip(workspace.app);

    expect(attempt.authorizeUrl.href.startsWith(idp.origin)).toBe(true);
    const query = attempt.authorizeUrl.searchParams;
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(query.get("state")).toBeTruthy();
    expect(query.get("nonce")).toBeTruthy();
    expect(query.get("redirect_uri")).toBe(
      `${publicUrl.origin}/api/v1/auth/sso/corp/callback`,
    );
    const flowCookie = attempt.startCookies.find((header) =>
      header.startsWith(`${ssoFlowCookieName}=`),
    );
    expect(flowCookie).toMatch(/HttpOnly/);
    expect(flowCookie).toMatch(/Secure/);
    expect(flowCookie).toMatch(/SameSite=Lax/);
    expect(flowCookie).toMatch(/Max-Age=600/);
    expect(flowCookie).toMatch(
      /Path=\/api\/v1\/auth\/sso\/corp\/callback(;|$)/,
    );
    expect(flowCookie).not.toContain(query.get("state"));
    const clearedFlow = attempt.callbackCookies.find((header) =>
      header.startsWith(`${ssoFlowCookieName}=`),
    );
    expect(clearedFlow).toMatch(/Max-Age=0/);
    expect(clearedFlow).toMatch(
      /Path=\/api\/v1\/auth\/sso\/corp\/callback(;|$)/,
    );

    expect(attempt.location).toBe(`${publicUrl.origin}/`);
    const user = await signedInUser(workspace.app, attempt);
    expect(user).toMatchObject({
      handle: "nora",
      displayName: "Nora North",
      email: "nora@example.com",
      role: "member",
      breakGlass: false,
    });
    expect(idp.userinfoRequests).toBe(before);
    const identities = await identitiesOf(
      workspace,
      attempt.credentials as Credentials,
    );
    expect(identities).toMatchObject([
      {
        subject: "idp-nora",
        emailAtLink: "nora@example.com",
        provider: { slug: "corp", displayName: "Corp" },
      },
    ]);
    expect(identities[0]?.lastLoginAt).not.toBeNull();
  });

  test("accounts created by JIT and by an invite accepted through SSO appear as actor.created in GET /events", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    await invite(workspace, "ivy@example.com", "member");
    idp.signInAs(nora);
    const noraUser = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    idp.signInAs({
      sub: "idp-ivy",
      email: "ivy@example.com",
      email_verified: true,
    });
    const ivyUser = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    const sent = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=actor.created",
      { as: workspace.admin },
    );
    expect(sent.status).toBe(200);
    const created = EventsPage.parse(sent.body).data.filter(
      (event) => event.actor.kind === "human",
    );
    expect(
      created.map((event) => ({
        subject: event.subject.id,
        actor: event.actor.id,
        email:
          event.type === "actor.created" && event.data.object.kind === "human"
            ? event.data.object.email
            : null,
      })),
    ).toEqual([
      { subject: noraUser.id, actor: noraUser.id, email: "nora@example.com" },
      { subject: ivyUser.id, actor: ivyUser.id, email: "ivy@example.com" },
    ]);
  });

  const forgeState = (callback: URL) =>
    callback.searchParams.set("state", "forged-state");

  test("a sign-in callback whose state differs from the browser's sign-in is refused with state-mismatch, audited, and creates nothing", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    const before = await accountRowCounts(workspace);
    idp.signInAs(nora);
    const attempt = await ssoRoundTrip(workspace.app, {
      alterCallback: forgeState,
    });
    expectDenied(attempt, "state-mismatch");
    expect(await accountRowCounts(workspace)).toEqual(before);
    expect(await ssoAttempts(workspace)).toEqual([
      {
        action: "ssoLogin",
        outcome: "denied",
        user_id: null,
        provider_id: await providerIdOf(workspace, "corp"),
        detail: { reason: "state-mismatch" },
      },
    ]);
  });

  test("a link callback whose state differs from the browser's link returns to Security & access with state-mismatch, is audited, and links nothing", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const before = await accountRowCounts(workspace);
    idp.signInAs({ sub: "idp-ada", email: "ada@example.test" });
    const attempt = await ssoRoundTrip(workspace.app, {
      as: ada.credentials,
      link: true,
      alterCallback: forgeState,
    });
    expectLinkResult(attempt, "state-mismatch");
    expect(await accountRowCounts(workspace)).toEqual(before);
    expect(await ssoAttempts(workspace)).toEqual([
      {
        action: "ssoLink",
        outcome: "denied",
        user_id: ada.id,
        provider_id: await providerIdOf(workspace, "corp"),
        detail: { reason: "state-mismatch" },
      },
    ]);
  });

  test("a callback without its flow cookie is refused and writes no audit entry", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    const attempt = await ssoRoundTrip(workspace.app, { dropFlowCookie: true });
    expect(attempt.status).toBe(400);
    expect(attempt.body).toMatchObject({
      type: "urn:resolay:problem:sso-flow-missing",
    });
    expect(await ssoAttempts(workspace)).toEqual([]);
    expect(await rowCount(workspace, "app_user")).toBe(1);
  });

  const hourAgo = () => Math.floor(Date.now() / 1000) - 3600;

  test.each([
    {
      flaw: "a nonce from another sign-in",
      overrides: () => ({ nonce: "replayed-nonce" }),
    },
    {
      flaw: "another client's audience",
      overrides: () => ({ aud: "someone-else" }),
    },
    {
      flaw: "another issuer",
      overrides: () => ({ iss: "https://impostor.example/" }),
    },
    {
      flaw: "an expiry in the past",
      overrides: () => ({ iat: hourAgo(), exp: hourAgo() + 300 }),
    },
  ])("an ID token with $flaw is refused", async ({ overrides }) => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    idp.idTokenOverrides = overrides();
    try {
      const attempt = await ssoRoundTrip(workspace.app);
      expect(attempt.status).toBe(401);
      expect(attempt.body).toMatchObject({
        type: "urn:resolay:problem:sso-failed",
      });
      expect(attempt.credentials).toBeNull();
    } finally {
      idp.idTokenOverrides = {};
    }
    expect(await rowCount(workspace, "app_user")).toBe(1);
    expect(
      await rowCount(
        workspace,
        "auth_audit WHERE action = 'ssoLogin' AND outcome = 'failure'",
      ),
    ).toBe(1);
  });

  test("a known identity signs in as the same user even after the provider changes its email", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    const first = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    idp.signInAs({ ...nora, email: "nora.renamed@example.com" });
    const second = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(second.id).toBe(first.id);
    expect(second.email).toBe("nora@example.com");
    expect(await rowCount(workspace, "app_user")).toBe(2);
  });

  test("a member is linked by verified email, signed in, and keeps the member role", async () => {
    const workspace = await workspaceWithSso();
    const mia = await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    const user = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(user.id).toBe(mia.id);
    expect(user.role).toBe("member");
    const { rows } = await workspace.pool.query(
      "SELECT outcome, user_id, detail->>'decision' AS decision FROM auth_audit WHERE action = 'ssoLogin'",
    );
    expect(rows).toEqual([
      { outcome: "success", user_id: mia.id, decision: "link-by-email" },
    ]);
  });

  test("an admin is not linked by email and is told to link from settings", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    await addUser(workspace, "ada", "admin");
    idp.signInAs({
      sub: "idp-ada",
      email: "ada@example.com",
      email_verified: true,
    });
    expectDenied(await ssoRoundTrip(workspace.app), "link-from-settings");
    expect(await rowCount(workspace, "user_identity")).toBe(0);
  });

  test("the break-glass admin is refused even with a verified email in an allowed JIT domain", async () => {
    const workspace = await workspaceWithSso({
      jit: { enabled: true, allowedDomains: ["example.com"] },
      emailTrust: "always",
    });
    idp.signInAs({
      sub: "idp-root",
      email: "root@example.com",
      email_verified: true,
    });
    const attempt = await ssoRoundTrip(workspace.app);
    expectDenied(attempt, "password-only");
    expect(await rowCount(workspace, "user_identity")).toBe(0);
    const { rows } = await workspace.pool.query(
      "SELECT a.outcome, a.detail->>'reason' AS reason FROM auth_audit a JOIN app_user u ON u.actor_id = a.user_id WHERE u.break_glass AND a.action = 'ssoLogin'",
    );
    expect(rows).toEqual([{ outcome: "denied", reason: "password-only" }]);
  });

  test("the break-glass admin is refused when it starts a link, before any redirect", async () => {
    const workspace = await workspaceWithSso({
      jit: { enabled: true, allowedDomains: ["example.com"] },
    });
    const start = await send(
      workspace.app,
      "POST",
      "/api/v1/me/identities/corp/link",
      { as: workspace.admin },
    );
    expect(start.status).toBe(403);
    expect(start.body).toMatchObject({
      type: "urn:resolay:problem:sso-denied",
      reason: "password-only",
    });
    expect(start.body).not.toHaveProperty("authorizationUrl");
    expect(start.headers.get("set-cookie") ?? "").not.toContain(
      ssoFlowCookieName,
    );
    expect(await rowCount(workspace, "user_identity")).toBe(0);
    expect(
      await rowCount(
        workspace,
        "auth_audit WHERE action = 'ssoLink' AND outcome = 'denied'",
      ),
    ).toBe(1);
  });

  test("an admin signed in with a password links a provider from settings and then signs in with it", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    idp.signInAs({
      sub: "idp-ada",
      email: "ada.personal@elsewhere.example",
      email_verified: false,
    });
    const linked = await ssoRoundTrip(workspace.app, {
      as: adaSession,
      link: true,
    });
    expectLinkResult(linked, "linked");
    expect(await identitiesOf(workspace, adaSession)).toMatchObject([
      { subject: "idp-ada" },
    ]);
    const user = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(user.id).toBe(ada.id);
    expect(user.role).toBe("admin");
  });

  test("linking starts with a POST from a browser session on this origin", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const path = "/api/v1/me/identities/corp/link";
    const token = await personalToken(workspace, ada.credentials, ["read"]);
    const withToken = await send(workspace.app, "POST", path, { as: token });
    expect(withToken.status).toBe(403);
    expect(withToken.body).toMatchObject({
      type: "urn:resolay:problem:session-required",
    });
    const anonymous = await send(workspace.app, "POST", path);
    expect(anonymous.status).toBe(401);
    const crossSite = await send(workspace.app, "POST", path, {
      as: ada.credentials,
      origin: "https://evil.example",
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.body).toMatchObject({
      type: "urn:resolay:problem:origin-mismatch",
    });
    const unknown = await send(
      workspace.app,
      "POST",
      "/api/v1/me/identities/nope/link",
      { as: ada.credentials },
    );
    expect(unknown.status).toBe(404);

    const started = await send(workspace.app, "POST", path, {
      as: ada.credentials,
    });
    expect(started.status).toBe(200);
    const { authorizationUrl } = started.body as { authorizationUrl: string };
    expect(authorizationUrl.startsWith(idp.origin)).toBe(true);
    const flowCookie = started.headers
      .getSetCookie()
      .find((header) => header.startsWith(`${ssoFlowCookieName}=`));
    expect(flowCookie).toMatch(/HttpOnly/);
    expect(flowCookie).toMatch(/SameSite=Lax/);
  });

  test("a GET start with link=1 signs in, and never links to the browser's session", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    idp.signInAs({
      sub: "idp-attacker",
      email: "attacker@elsewhere.example",
      email_verified: false,
    });
    const attempt = await ssoRoundTrip(workspace.app, {
      as: ada.credentials,
      startQuery: "?link=1",
    });
    expectDenied(attempt, "invite-required");
    expect(await identitiesOf(workspace, ada.credentials)).toEqual([]);
  });

  test("an OIDC link callback from an anonymous caller or a different account is denied with session-changed, is audited, and links nothing", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const mia = await addUser(workspace, "mia");
    const before = await accountRowCounts(workspace);
    idp.signInAs({
      sub: "idp-ada",
      email: "ada@example.com",
      email_verified: true,
    });
    for (const callbackAs of [
      { kind: "anonymous" } as const,
      mia.credentials,
    ]) {
      const attempt = await ssoRoundTrip(workspace.app, {
        as: ada.credentials,
        link: true,
        callbackAs,
      });
      expectDenied(attempt, "session-changed");
    }
    expect(await accountRowCounts(workspace)).toEqual(before);
    const refusal = {
      action: "ssoLink",
      outcome: "denied",
      user_id: ada.id,
      provider_id: await providerIdOf(workspace, "corp"),
      detail: { reason: "session-changed" },
    };
    expect(await ssoAttempts(workspace)).toEqual([refusal, refusal]);
  });

  test("an OIDC link started in a browser session cannot finish with a personal access token of that account, and links nothing", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const token = await personalToken(workspace, ada.credentials, ["read"]);
    idp.signInAs({ sub: "idp-ada", email: "ada@example.com" });
    expectDenied(
      await ssoRoundTrip(workspace.app, {
        as: ada.credentials,
        link: true,
        callbackAs: token,
      }),
      "session-changed",
    );
    expect(await identitiesOf(workspace, ada.credentials)).toEqual([]);
  });

  test("a sign-in whose provider is disabled before the callback is refused with provider-disabled, audited, and creates nothing", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    const before = await accountRowCounts(workspace);
    idp.signInAs(nora);
    const finish = await authorizedAtProvider(workspace.app);
    await setProviderEnabled(workspace, "corp", false);
    expectDenied(await finish(), "provider-disabled");
    expect(await accountRowCounts(workspace)).toEqual(before);
    expect(await ssoAttempts(workspace)).toEqual([
      {
        action: "ssoLogin",
        outcome: "denied",
        user_id: null,
        provider_id: await providerIdOf(workspace, "corp"),
        detail: { reason: "provider-disabled" },
      },
    ]);
  });

  test("a link whose provider is disabled before the callback returns to Security & access with provider-disabled, is audited, and links nothing", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const before = await accountRowCounts(workspace);
    idp.signInAs({ sub: "idp-ada", email: "ada@example.test" });
    const finish = await authorizedAtProvider(workspace.app, {
      as: ada.credentials,
      link: true,
    });
    await setProviderEnabled(workspace, "corp", false);
    expectLinkResult(await finish(), "provider-disabled");
    expect(await accountRowCounts(workspace)).toEqual(before);
    expect(await ssoAttempts(workspace)).toEqual([
      {
        action: "ssoLink",
        outcome: "denied",
        user_id: ada.id,
        provider_id: await providerIdOf(workspace, "corp"),
        detail: { reason: "provider-disabled" },
      },
    ]);
  });

  test("a link whose provider is deleted before the callback returns to Security & access with provider-disabled and is audited without a provider", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const before = await accountRowCounts(workspace);
    idp.signInAs({ sub: "idp-ada", email: "ada@example.test" });
    const finish = await authorizedAtProvider(workspace.app, {
      as: ada.credentials,
      link: true,
    });
    expect((await deleteProvider(workspace, "corp")).status).toBe(204);
    expectLinkResult(await finish(), "provider-disabled");
    expect(await accountRowCounts(workspace)).toEqual(before);
    expect(await ssoAttempts(workspace)).toEqual([
      {
        action: "ssoLink",
        outcome: "denied",
        user_id: ada.id,
        provider_id: null,
        detail: { reason: "provider-disabled" },
      },
    ]);
  });

  test("an account holds one identity per provider: relinking the same identity succeeds, a different identity at that provider is refused, and each outcome is audited", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    const link = () =>
      ssoRoundTrip(workspace.app, { as: adaSession, link: true });
    idp.signInAs({ sub: "idp-ada", email: "ada@example.com" });
    expectLinkResult(await link(), "linked");
    expectLinkResult(await link(), "linked");
    idp.signInAs({ sub: "idp-ada-second", email: "ada@example.com" });
    expectLinkResult(await link(), "provider-already-linked");

    expect(await identitiesOf(workspace, adaSession)).toMatchObject([
      { subject: "idp-ada" },
    ]);
    expect(await auditRows(workspace, "ssoLink")).toEqual([
      {
        outcome: "success",
        user_id: ada.id,
        reason: null,
        decision: "link-to-caller",
      },
      {
        outcome: "success",
        user_id: ada.id,
        reason: null,
        decision: "link-to-caller",
      },
      {
        outcome: "denied",
        user_id: ada.id,
        reason: "provider-already-linked",
        decision: null,
      },
    ]);
  });

  test("unlinking the counted identity at a provider makes the earliest identity kept from before the one-per-provider rule the counted one", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    const link = () =>
      ssoRoundTrip(workspace.app, { as: adaSession, link: true });
    idp.signInAs({ sub: "idp-ada", email: "ada@example.com" });
    expectLinkResult(await link(), "linked");
    await workspace.pool.query(
      `INSERT INTO user_identity (user_id, provider_id, subject, predates_one_per_provider) VALUES
         ($1, $2, 'idp-ada-kept', true)`,
      [ada.id, await providerIdOf(workspace, "corp")],
    );
    idp.signInAs({ sub: "idp-ada-kept", email: "ada@example.com" });
    const signedIn = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(signedIn.id).toBe(ada.id);
    const counted = (await identitiesOf(workspace, adaSession)).find(
      (identity) => identity.subject === "idp-ada",
    );
    const unlinked = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${counted?.id}`,
      { as: adaSession },
    );
    expect(unlinked.status).toBe(204);

    idp.signInAs({ sub: "idp-ada-new", email: "ada@example.com" });
    expectLinkResult(await link(), "provider-already-linked");
    expect(await identitiesOf(workspace, adaSession)).toMatchObject([
      { subject: "idp-ada-kept" },
    ]);
  });

  test("an account links identities at several providers", async () => {
    const workspace = await workspaceWithSso();
    await addProvider(workspace, "corp-two");
    await addUser(workspace, "ada", "admin");
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    idp.signInAs({ sub: "idp-ada", email: "ada@example.com" });
    for (const slug of ["corp", "corp-two"]) {
      expectLinkResult(
        await ssoRoundTrip(workspace.app, { as: adaSession, link: true, slug }),
        "linked",
        slug,
      );
    }
    const identities = await identitiesOf(workspace, adaSession);
    expect(identities.map((identity) => identity.provider.slug).sort()).toEqual(
      ["corp", "corp-two"],
    );
  });

  test("two links of different identities at one provider that finish at once leave the account with one of them", async () => {
    const workspace = await workspaceWithSso();
    await addUser(workspace, "ada", "admin");
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    const callbacks = [];
    for (const sub of ["idp-ada-one", "idp-ada-two"]) {
      idp.signInAs({ sub, email: "ada@example.com" });
      callbacks.push(
        await authorizedAtProvider(workspace.app, {
          as: adaSession,
          link: true,
        }),
      );
    }
    const attempts = await Promise.all(callbacks.map((finish) => finish()));
    const results = attempts.map((attempt) =>
      new URL(attempt.location ?? "").searchParams.get("result"),
    );
    expect(results.sort()).toEqual(["linked", "provider-already-linked"]);
    expect(await identitiesOf(workspace, adaSession)).toHaveLength(1);
  });

  test("linking an identity that belongs to another account is refused and audited", async () => {
    const workspace = await workspaceWithSso();
    await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    await signedInUser(workspace.app, await ssoRoundTrip(workspace.app));
    const ada = await addUser(workspace, "ada", "admin");
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    expectLinkResult(
      await ssoRoundTrip(workspace.app, { as: adaSession, link: true }),
      "identity-in-use",
    );
    expect(await identitiesOf(workspace, adaSession)).toEqual([]);
    expect(await auditRows(workspace, "ssoLink")).toEqual([
      {
        outcome: "denied",
        user_id: ada.id,
        reason: "identity-in-use",
        decision: null,
      },
    ]);
  });

  test("a link the provider refuses returns to Security & access as failed and is audited", async () => {
    const workspace = await workspaceWithSso();
    const ada = await addUser(workspace, "ada", "admin");
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    idp.signInAs({ sub: "idp-ada", email: "ada@example.com" });
    const attempt = await ssoRoundTrip(workspace.app, {
      as: adaSession,
      link: true,
      alterCallback: (callback) => {
        const state = callback.searchParams.get("state") ?? "";
        callback.search = new URLSearchParams({
          error: "access_denied",
          state,
        }).toString();
      },
    });
    expectLinkResult(attempt, "failed");
    expect(await identitiesOf(workspace, adaSession)).toEqual([]);
    expect(await auditRows(workspace, "ssoLink")).toMatchObject([
      { outcome: "failure", user_id: ada.id },
    ]);
  });

  test("signing in by email with a second identity at a provider the account already has is refused", async () => {
    const workspace = await workspaceWithSso();
    const mia = await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    await signedInUser(workspace.app, await ssoRoundTrip(workspace.app));
    idp.signInAs({
      sub: "idp-mia-second",
      email: "mia@example.com",
      email_verified: true,
    });
    expectDenied(await ssoRoundTrip(workspace.app), "provider-already-linked");
    expect(await rowCount(workspace, "user_identity")).toBe(1);
    expect(await auditRows(workspace, "ssoLogin")).toEqual([
      {
        outcome: "success",
        user_id: mia.id,
        reason: null,
        decision: "link-by-email",
      },
      {
        outcome: "denied",
        user_id: mia.id,
        reason: "provider-already-linked",
        decision: null,
      },
    ]);
  });

  test("me tells a person whether they have a password", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    const noraAttempt = await ssoRoundTrip(workspace.app);
    const mia = await addUser(workspace, "mia");
    const hasPassword = async (as: Credentials) =>
      (
        (await send(workspace.app, "GET", "/api/v1/me", { as })).body as {
          hasPassword: boolean;
        }
      ).hasPassword;
    expect(await hasPassword(noraAttempt.credentials as Credentials)).toBe(
      false,
    );
    expect(await hasPassword(mia.credentials)).toBe(true);
  });

  test("a pending invite is accepted through SSO with JIT off, with the invite's role", async () => {
    const workspace = await workspaceWithSso();
    const token = await invite(workspace, "ivy@example.com", "admin");
    idp.signInAs({
      sub: "idp-ivy",
      email: "ivy@example.com",
      email_verified: true,
      preferred_username: "ivy",
    });
    const user = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(user).toMatchObject({ email: "ivy@example.com", role: "admin" });
    const preview = await send(
      workspace.app,
      "GET",
      `/api/v1/invite-tokens/${token}`,
    );
    expect(preview.status).toBe(404);
  });

  test("members invited while password sign-in is off get in through SSO", async () => {
    const workspace = await workspaceWithSso();
    await setPasswordSignIn(workspace, false);
    const token = await invite(workspace, "max@example.com", "member");
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const withPassword = await send(
      workspace.app,
      "POST",
      `/api/v1/invite-tokens/${token}/accept`,
      {
        body: { handle: "max", displayName: "Max", password: memberPassword },
      },
    );
    expect(withPassword.status).toBe(403);
    expect(withPassword.headers.get("set-cookie")).toBeNull();
    expect(hashPassword).not.toHaveBeenCalled();
    idp.signInAs({
      sub: "idp-max",
      email: "max@example.com",
      email_verified: true,
    });
    const user = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(user).toMatchObject({ email: "max@example.com", role: "member" });
  });

  test("with JIT off and no invite, the person is told to ask for an invite", async () => {
    const workspace = await workspaceWithSso();
    idp.signInAs(nora);
    expectDenied(await ssoRoundTrip(workspace.app), "invite-required");
    expect(await rowCount(workspace, "app_user")).toBe(1);
  });

  test("JIT creates accounts only for allowed email domains", async () => {
    const workspace = await workspaceWithSso({
      jit: { enabled: true, allowedDomains: ["corp.example"] },
    });
    idp.signInAs({
      sub: "idp-out",
      email: "out@example.com",
      email_verified: true,
    });
    expectDenied(await ssoRoundTrip(workspace.app), "invite-required");
    idp.signInAs({
      sub: "idp-in",
      email: "in@corp.example",
      email_verified: true,
    });
    const user = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(user).toMatchObject({ email: "in@corp.example", handle: "in" });
  });

  test("JIT never creates a second account for an email that already has one", async () => {
    const workspace = await workspaceWithSso({
      ...jitForAll,
      emailTrust: "never",
    });
    await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    expectDenied(await ssoRoundTrip(workspace.app), "email-in-use");
    expect(await rowCount(workspace, "app_user")).toBe(2);
  });

  test("JIT picks a free handle when the preferred one is taken", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    await addUser(workspace, "nora");
    idp.signInAs({ ...nora, email: "nora@corp.example" });
    const user = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(user.handle).toBe("nora-2");
  });

  test.each([
    { emailTrust: "claim", emailVerified: true, linked: true },
    { emailTrust: "claim", emailVerified: false, linked: false },
    { emailTrust: "always", emailVerified: false, linked: true },
    { emailTrust: "never", emailVerified: true, linked: false },
  ] as const)(
    "emailTrust $emailTrust with email_verified $emailVerified links an existing member: $linked",
    async ({ emailTrust, emailVerified, linked }) => {
      const workspace = await workspaceWithSso({ emailTrust });
      const mia = await addUser(workspace, "mia");
      idp.signInAs({
        sub: "idp-mia",
        email: "mia@example.com",
        email_verified: emailVerified,
      });
      const attempt = await ssoRoundTrip(workspace.app);
      if (linked) {
        expect((await signedInUser(workspace.app, attempt)).id).toBe(mia.id);
      } else {
        expectDenied(attempt, "invite-required");
        expect(await rowCount(workspace, "user_identity")).toBe(0);
      }
    },
  );

  test.each([
    { emailTrust: "claim", emailVerified: true, linked: true },
    { emailTrust: "claim", emailVerified: false, linked: false },
    { emailTrust: "always", emailVerified: false, linked: true },
    { emailTrust: "never", emailVerified: true, linked: false },
  ] as const)(
    "a trusted email at a second provider links an account that JIT created under emailTrust $emailTrust with email_verified $emailVerified: $linked",
    async ({ emailTrust, emailVerified, linked }) => {
      const workspace = await workspaceWithSso({ ...jitForAll, emailTrust });
      await addProvider(workspace, "corp-two", jitForAll);
      idp.signInAs({ ...nora, email_verified: emailVerified });
      const created = await signedInUser(
        workspace.app,
        await ssoRoundTrip(workspace.app),
      );
      const before = await accountRowCounts(workspace);
      idp.signInAs({ ...nora, sub: "idp-nora-two" });
      const attempt = await ssoRoundTrip(workspace.app, { slug: "corp-two" });
      if (linked) {
        expect((await signedInUser(workspace.app, attempt)).id).toBe(
          created.id,
        );
        return;
      }
      expectDenied(attempt, "email-in-use");
      expect(await accountRowCounts(workspace)).toEqual(before);
      expect((await ssoAttempts(workspace)).at(-1)).toEqual({
        action: "ssoLogin",
        outcome: "denied",
        user_id: created.id,
        provider_id: await providerIdOf(workspace, "corp-two"),
        detail: {
          subject: "idp-nora-two",
          email: "nora@example.com",
          reason: "email-in-use",
        },
      });
    },
  );

  test("a trusted email at a second provider links a member whose invite was accepted through SSO", async () => {
    const workspace = await workspaceWithSso();
    await addProvider(workspace, "corp-two");
    await invite(workspace, "nora@example.com", "member");
    idp.signInAs(nora);
    const accepted = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    idp.signInAs({ ...nora, sub: "idp-nora-two" });
    const linked = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app, { slug: "corp-two" }),
    );
    expect(linked.id).toBe(accepted.id);
  });

  test("emailTrust never ignores a pending invite but still lets JIT create new people", async () => {
    const workspace = await workspaceWithSso({ emailTrust: "never" });
    await invite(workspace, "ivy@example.com", "member");
    idp.signInAs({
      sub: "idp-ivy",
      email: "ivy@example.com",
      email_verified: true,
    });
    expectDenied(await ssoRoundTrip(workspace.app), "invite-required");

    const jitWorkspace = await workspaceWithSso({
      ...jitForAll,
      emailTrust: "never",
    });
    idp.signInAs(nora);
    const user = await signedInUser(
      jitWorkspace.app,
      await ssoRoundTrip(jitWorkspace.app),
    );
    expect(user.email).toBe("nora@example.com");
  });

  test("a deactivated user is refused", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    const user = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    const deactivated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${user.id}`,
      { as: workspace.admin, body: { deactivated: true } },
    );
    expect(deactivated.status).toBe(200);
    expectDenied(await ssoRoundTrip(workspace.app), "deactivated");
  });

  test("claims missing from the ID token are read from userinfo", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    idp.idTokenCarriesProfile = false;
    const before = idp.userinfoRequests;
    try {
      const user = await signedInUser(
        workspace.app,
        await ssoRoundTrip(workspace.app),
      );
      expect(user).toMatchObject({
        email: "nora@example.com",
        handle: "nora",
        displayName: "Nora North",
      });
    } finally {
      idp.idTokenCarriesProfile = true;
    }
    expect(idp.userinfoRequests).toBe(before + 1);
  });

  test("a person the provider sends without groups signs in from the ID token alone", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    const { groups: _groups, ...withoutGroups } = nora;
    idp.signInAs(withoutGroups);
    const before = idp.userinfoRequests;
    const user = await signedInUser(
      workspace.app,
      await ssoRoundTrip(workspace.app),
    );
    expect(user).toMatchObject({
      email: "nora@example.com",
      handle: "nora",
      displayName: "Nora North",
    });
    expect(idp.userinfoRequests).toBe(before);
  });

  test("discovery is fetched once per provider, again after 10 minutes, and again when the provider changes", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    const before = idp.discoveryRequests;
    const fetched = () => idp.discoveryRequests - before;
    const signIn = async () =>
      signedInUser(workspace.app, await ssoRoundTrip(workspace.app));

    await signIn();
    await signIn();
    expect(fetched()).toBe(1);

    const rotated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${await providerIdOf(workspace, "corp")}`,
      {
        as: workspace.admin,
        body: { config: { clientSecret: idp.clientSecret } },
      },
    );
    expect(rotated.status).toBe(200);
    await signIn();
    expect(fetched()).toBe(2);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 9 * 60 * 1000);
      await signIn();
      expect(fetched()).toBe(2);
      vi.setSystemTime(Date.now() + 2 * 60 * 1000);
      await signIn();
      expect(fetched()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("an account without a password cannot unlink its only identity, one with a password can", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    idp.signInAs(nora);
    const noraSession = (await ssoRoundTrip(workspace.app))
      .credentials as Credentials;
    const [noraIdentity] = await identitiesOf(workspace, noraSession);
    const refused = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${noraIdentity?.id}`,
      { as: noraSession },
    );
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:last-sign-in-method",
    });
    expect(await identitiesOf(workspace, noraSession)).toHaveLength(1);

    await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    const miaSession = (await ssoRoundTrip(workspace.app))
      .credentials as Credentials;
    const [miaIdentity] = await identitiesOf(workspace, miaSession);
    const unlinked = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${miaIdentity?.id}`,
      { as: miaSession },
    );
    expect(unlinked.status).toBe(204);
    expect(await identitiesOf(workspace, miaSession)).toEqual([]);
    const someoneElses = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${noraIdentity?.id}`,
      { as: miaSession },
    );
    expect(someoneElses.status).toBe(404);
  });

  test("unlinking an identity needs a browser session, not a token", async () => {
    const workspace = await workspaceWithSso();
    const mia = await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    const miaSession = (await ssoRoundTrip(workspace.app))
      .credentials as Credentials;
    const [identity] = await identitiesOf(workspace, miaSession);
    const token = await personalToken(workspace, mia.credentials, ["read"]);
    const sent = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${identity?.id}`,
      { as: token },
    );
    expect(sent.status).toBe(403);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:session-required",
    });
    expect(await identitiesOf(workspace, miaSession)).toHaveLength(1);
  });

  test("while password sign-in is off, neither a member's nor an admin's password is another way to sign in", async () => {
    const workspace = await workspaceWithSso();
    await addUser(workspace, "mia");
    await addUser(workspace, "ada", "admin");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    const miaSession = (await ssoRoundTrip(workspace.app))
      .credentials as Credentials;
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    idp.signInAs({ sub: "idp-ada", email: "ada@example.com" });
    await ssoRoundTrip(workspace.app, { as: adaSession, link: true });
    await setPasswordSignIn(workspace, false);

    const [miaIdentity] = await identitiesOf(workspace, miaSession);
    const refused = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${miaIdentity?.id}`,
      { as: miaSession },
    );
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:last-sign-in-method",
    });
    expect(await identitiesOf(workspace, miaSession)).toHaveLength(1);

    const [adaIdentity] = await identitiesOf(workspace, adaSession);
    const refusedAda = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${adaIdentity?.id}`,
      { as: adaSession },
    );
    expect(refusedAda.status).toBe(409);
    expect(refusedAda.body).toMatchObject({
      type: "urn:resolay:problem:last-sign-in-method",
    });
    expect(await identitiesOf(workspace, adaSession)).toHaveLength(1);
  });

  test("while password sign-in is off, a person with identities at two providers unlinks one but not the last, and both outcomes are audited", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    await addProvider(workspace, "corp-two");
    idp.signInAs(nora);
    const noraAttempt = await ssoRoundTrip(workspace.app);
    const noraUser = await signedInUser(workspace.app, noraAttempt);
    const noraSession = noraAttempt.credentials as Credentials;
    await ssoRoundTrip(workspace.app, {
      as: noraSession,
      link: true,
      slug: "corp-two",
    });
    await setPasswordSignIn(workspace, false);
    const [first, second] = await identitiesOf(workspace, noraSession);
    const unlink = (id: string | undefined) =>
      send(workspace.app, "DELETE", `/api/v1/me/identities/${id}`, {
        as: noraSession,
      });

    expect((await unlink(first?.id)).status).toBe(204);
    const refused = await unlink(second?.id);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:last-sign-in-method",
    });
    expect(await identitiesOf(workspace, noraSession)).toMatchObject([
      { id: second?.id },
    ]);
    expect(await auditRows(workspace, "ssoUnlink")).toEqual([
      {
        outcome: "success",
        user_id: noraUser.id,
        reason: null,
        decision: null,
      },
      {
        outcome: "denied",
        user_id: noraUser.id,
        reason: "last-sign-in-method",
        decision: null,
      },
    ]);
  });

  async function memberWithIdentitiesAtTwoProviders() {
    const workspace = await workspaceWithSso();
    await addProvider(workspace, "corp-two");
    const mia = await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    const miaSession = (await ssoRoundTrip(workspace.app))
      .credentials as Credentials;
    await ssoRoundTrip(workspace.app, {
      as: miaSession,
      link: true,
      slug: "corp-two",
    });
    const atCorp = (await identitiesOf(workspace, miaSession)).find(
      (identity) => identity.provider.slug === "corp",
    );
    const unlinkAtCorp = () =>
      send(workspace.app, "DELETE", `/api/v1/me/identities/${atCorp?.id}`, {
        as: miaSession,
      });
    return { workspace, mia, unlinkAtCorp };
  }

  test("while password sign-in is off, an identity at a disabled provider is not another way to sign in, so unlinking the last identity at an enabled provider is refused and audited", async () => {
    const { workspace, mia, unlinkAtCorp } =
      await memberWithIdentitiesAtTwoProviders();
    await setPasswordSignIn(workspace, false);
    await setProviderEnabled(workspace, "corp-two", false);

    const refused = await unlinkAtCorp();
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:last-sign-in-method",
    });
    expect(await rowCount(workspace, identitiesOfPeople)).toBe(2);
    expect(await auditRows(workspace, "ssoUnlink")).toEqual([
      {
        outcome: "denied",
        user_id: mia.id,
        reason: "last-sign-in-method",
        decision: null,
      },
    ]);
  });

  test("while password sign-in is on, a password lets a person unlink their last identity at an enabled provider when their other identity is at a disabled provider", async () => {
    const { workspace, unlinkAtCorp } =
      await memberWithIdentitiesAtTwoProviders();
    await setProviderEnabled(workspace, "corp-two", false);

    expect((await unlinkAtCorp()).status).toBe(204);
    expect(await rowCount(workspace, identitiesOfPeople)).toBe(1);
  });

  test("deleting a provider is refused while it is someone's only way to sign in", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    await addProvider(workspace, "corp-two");
    idp.signInAs(nora);
    const noraAttempt = await ssoRoundTrip(workspace.app);
    const noraUser = await signedInUser(workspace.app, noraAttempt);
    await ssoRoundTrip(workspace.app, {
      as: noraAttempt.credentials as Credentials,
      link: true,
      slug: "corp-two",
    });
    expect(await rowCount(workspace, identitiesOfPeople)).toBe(2);

    expect((await deleteProvider(workspace, "corp")).status).toBe(204);
    expectProviderInUse(await deleteProvider(workspace, "corp-two"));
    expect(await rowCount(workspace, identitiesOfPeople)).toBe(1);

    const deactivated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${noraUser.id}`,
      { as: workspace.admin, body: { deactivated: true } },
    );
    expect(deactivated.status).toBe(200);
    expect((await deleteProvider(workspace, "corp-two")).status).toBe(204);
    expect(await rowCount(workspace, identitiesOfPeople)).toBe(0);
  });

  test("deleting a provider counts a member's password only while password sign-in is on", async () => {
    const workspace = await workspaceWithSso();
    await addProvider(workspace, "corp-two");
    await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
    });
    await signedInUser(workspace.app, await ssoRoundTrip(workspace.app));
    await setPasswordSignIn(workspace, false);
    expectProviderInUse(await deleteProvider(workspace, "corp"));
    expect(await rowCount(workspace, identitiesOfPeople)).toBe(1);

    await setPasswordSignIn(workspace, true);
    expect((await deleteProvider(workspace, "corp")).status).toBe(204);
    const login = await send(workspace.app, "POST", "/api/v1/auth/login", {
      body: { email: "mia@example.com", password: memberPassword },
    });
    expect(login.status).toBe(200);
  });

  test("deleting a provider counts an admin's password only while password sign-in is on", async () => {
    const workspace = await workspaceWithSso();
    await addProvider(workspace, "corp-two");
    await addUser(workspace, "ada", "admin");
    const adaSession = await passwordSession(
      workspace,
      "ada@example.com",
      memberPassword,
    );
    idp.signInAs({ sub: "idp-ada", email: "ada@example.com" });
    await ssoRoundTrip(workspace.app, { as: adaSession, link: true });

    await setPasswordSignIn(workspace, false);
    expectProviderInUse(await deleteProvider(workspace, "corp"));
    await setPasswordSignIn(workspace, true);
    expect((await deleteProvider(workspace, "corp")).status).toBe(204);
  });

  test("deleting a provider is refused while it would leave someone only an identity at a disabled provider", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    await addProvider(workspace, "corp-two");
    idp.signInAs(nora);
    const noraSession = (await ssoRoundTrip(workspace.app))
      .credentials as Credentials;
    await ssoRoundTrip(workspace.app, {
      as: noraSession,
      link: true,
      slug: "corp-two",
    });
    await setProviderEnabled(workspace, "corp-two", false);

    expectProviderInUse(await deleteProvider(workspace, "corp"));
    expect(await rowCount(workspace, identitiesOfPeople)).toBe(2);

    await setProviderEnabled(workspace, "corp-two", true);
    expect((await deleteProvider(workspace, "corp")).status).toBe(204);
  });

  test("the instance lists enabled providers, and a disabled one cannot start a sign-in", async () => {
    const workspace = await workspaceWithSso();
    const instance = await send(workspace.app, "GET", "/api/v1/instance");
    expect(instance.body).toMatchObject({
      ssoProviders: [{ slug: "corp", displayName: "Corp" }],
    });
    const listed = await send(
      workspace.app,
      "GET",
      "/api/v1/admin/identity-providers",
      { as: workspace.admin },
    );
    const id = (listed.body as { data: { id: string }[] }).data[0]?.id;
    await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${id}`,
      {
        as: workspace.admin,
        body: { enabled: false },
      },
    );
    const after = await send(workspace.app, "GET", "/api/v1/instance");
    expect(after.body).toMatchObject({ ssoProviders: [] });
    const start = await send(
      workspace.app,
      "GET",
      "/api/v1/auth/sso/corp/start",
    );
    expect(start.status).toBe(404);
  });

  test("sign-in never changes a role, and the break-glass admin's password works only while password sign-in is on", async () => {
    const workspace = await workspaceWithSso(jitForAll);
    const mia = await addUser(workspace, "mia");
    idp.signInAs({
      sub: "idp-mia",
      email: "mia@example.com",
      email_verified: true,
      groups: ["admins"],
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const user = await signedInUser(
        workspace.app,
        await ssoRoundTrip(workspace.app),
      );
      expect(user).toMatchObject({ id: mia.id, role: "member" });
    }
    const rootLogin = () =>
      send(workspace.app, "POST", "/api/v1/auth/login", {
        body: { email: "root@example.com", password: adminPassword },
      });
    expect((await rootLogin()).status).toBe(200);
    await setPasswordSignIn(workspace, false);
    expect((await rootLogin()).status).toBe(401);
  });
});
