import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inflateRawSync } from "node:zlib";
import {
  BodyTooLargeProblem,
  Instance,
  LinkedIdentity,
  Problem,
  page,
  SamlIdentityProvider,
  SamlSigningCertificate,
  samlFlowCookieName,
  samlLinkCookieName,
  sessionCookieName,
  signInReturnParameter,
  User,
  ValidationProblem,
} from "@resolay/schema";
import { eq, sql } from "drizzle-orm";
import { describe, expect, onTestFinished, test } from "vitest";
import { identityProvider } from "../src/db/schema.ts";
import { pruneExpired } from "../src/events/dispatcher.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import {
  appFor,
  type Credentials,
  dispatcherFor,
  publicUrl,
  send,
  type TestApp,
} from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  emailNameIdFormat,
  encoded,
  type FakeSamlIdp,
  fakeSamlIdp,
  persistentNameIdFormat,
  type ResponseParts,
  sha1Algorithms,
  sha256Algorithms,
  signingKey,
  subjectConfirmation,
} from "./fake-saml-idp.ts";
import {
  addIdentityProvider,
  addUser,
  adminPassword,
  longestAuthorizationRequest,
  memberPassword,
  setUpWorkspace,
  type Workspace,
  withSessionsThatStay,
} from "./fixtures.ts";
import {
  deviceOf,
  subscribe,
  subscriptionsOf,
  withPush,
} from "./push-fixtures.ts";
import { identitiesOf } from "./sso-round-trip.ts";

const slug = "corp";
const acsPathOf = (providerSlug: string) =>
  `/api/v1/auth/saml/${providerSlug}/acs`;
const spEntityIdOf = (providerSlug: string) =>
  `${publicUrl.origin}/api/v1/auth/saml/${providerSlug}/metadata`;
const acsPath = acsPathOf(slug);
const acsUrl = `${publicUrl.origin}${acsPath}`;
const spEntityId = spEntityIdOf(slug);
const idpOrigin = "https://idp.example.test";

type SamlWorkspace = Workspace & { idp: FakeSamlIdp; providerId: string };

type Posted = {
  status: number;
  location: string | null;
  sessionId: string | null;
  setCookie: string;
};

async function addSamlProvider(
  workspace: Workspace,
  idp: FakeSamlIdp,
  settings: Record<string, unknown> = {},
): Promise<SamlIdentityProvider> {
  const sent = await send(
    workspace.app,
    "POST",
    "/api/v1/admin/identity-providers",
    {
      as: workspace.admin,
      body: {
        preset: "generic-saml",
        slug,
        displayName: "Corp",
        fields: { metadata: idp.metadata() },
        jit: { enabled: true, allowedDomains: [] },
        ...settings,
      },
    },
  );
  expect(sent.status).toBe(201);
  return SamlIdentityProvider.parse(sent.body);
}

async function workspaceWithSaml(
  settings: Record<string, unknown> = {},
): Promise<SamlWorkspace> {
  const workspace = await setUpWorkspace();
  const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
  const provider = await addSamlProvider(workspace, idp, settings);
  return { ...workspace, idp, providerId: provider.id };
}

function cookieOf(setCookie: string, name: string): string | null {
  const value = new RegExp(`${name}=([^;,]*)`).exec(setCookie)?.[1];
  return value ? `${name}=${value}` : null;
}

async function startSignIn(
  app: TestApp,
  query = "",
  providerSlug = slug,
  as?: Credentials & { kind: "session" },
) {
  const response = await app.request(
    `/api/v1/auth/saml/${providerSlug}/start${query}`,
    as && { headers: { cookie: `${sessionCookieName}=${as.sessionId}` } },
  );
  expect(response.status).toBe(302);
  const setCookie = response.headers.get("set-cookie") ?? "";
  const redirect = new URL(response.headers.get("location") ?? "");
  const request = inflateRawSync(
    Buffer.from(redirect.searchParams.get("SAMLRequest") ?? "", "base64"),
  ).toString("utf8");
  return {
    redirect,
    request,
    setCookie,
    requestId: / ID="([^"]+)"/.exec(request)?.[1] as string,
    flowCookie: cookieOf(setCookie, samlFlowCookieName) as string,
  };
}

async function postResponse(
  app: TestApp,
  samlResponse: string,
  cookies: (string | null)[] = [],
  path = acsPath,
): Promise<Posted> {
  const sent = cookies.filter((cookie) => cookie !== null);
  const response = await app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: idpOrigin,
      ...(sent.length === 0 ? {} : { cookie: sent.join("; ") }),
    },
    body: new URLSearchParams({ SAMLResponse: samlResponse }).toString(),
  });
  const setCookie = response.headers.get("set-cookie") ?? "";
  return {
    status: response.status,
    location: response.headers.get("location"),
    sessionId: cookieOf(setCookie, sessionCookieName)?.split("=")[1] ?? null,
    setCookie,
  };
}

function expectSignedIn(posted: Posted): Credentials & { kind: "session" } {
  expect(posted.status).toBe(302);
  expect(posted.location).toBe(`${publicUrl.origin}/`);
  expect(posted.sessionId).not.toBeNull();
  return { kind: "session", sessionId: posted.sessionId as string };
}

function expectDenied(posted: Posted, reason: string): void {
  expect(posted.status).toBe(302);
  expect(posted.location).toBe(`${publicUrl.origin}/sign-in?denied=${reason}`);
  expect(posted.sessionId).toBeNull();
}

async function me(app: TestApp, as: Credentials): Promise<User> {
  const sent = await send(app, "GET", "/api/v1/me", { as });
  expect(sent.status).toBe(200);
  return User.parse(sent.body);
}

async function rowCount(workspace: Workspace, table: string): Promise<number> {
  const { rows } = await workspace.pool.query(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  return rows[0].n;
}

async function accountRows(workspace: Workspace) {
  return {
    users: await rowCount(workspace, "app_user"),
    identities: await rowCount(workspace, "user_identity"),
    sessions: await rowCount(workspace, "web_session"),
  };
}

async function lastAttempt(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    "SELECT action, outcome, user_id, provider_id, detail FROM auth_audit WHERE action IN ('ssoLogin', 'ssoLink') ORDER BY at DESC, id DESC LIMIT 1",
  );
  return rows[0];
}

const nora = {
  nameId: "nora@example.com",
  attributes: { email: "nora@example.com", name: "Nora Quinn" },
};

async function signInThroughStart(
  workspace: SamlWorkspace,
  parts: Partial<ResponseParts> = {},
) {
  const flow = await startSignIn(workspace.app);
  const response = workspace.idp.response({
    ...nora,
    inResponseTo: flow.requestId,
    ...parts,
  });
  const posted = await postResponse(workspace.app, response, [flow.flowCookie]);
  return { flow, response, posted };
}

describe("SAML sign-in started from Resolay", () => {
  test("a SAML sign-in started with a return path to /oauth/authorize ends there, and an absolute or protocol-relative return path is ignored for the app's start page", async () => {
    const workspace = await workspaceWithSaml();
    const returnTo = "/oauth/authorize?response_type=code&client_id=abc";
    for (const [redirect, location] of [
      [returnTo, `${publicUrl.origin}${returnTo}`],
      ["https://attacker.example.test/", `${publicUrl.origin}/`],
      ["//attacker.example.test/", `${publicUrl.origin}/`],
      ["/\\attacker.example.test/", `${publicUrl.origin}/`],
    ] as const) {
      const flow = await startSignIn(
        workspace.app,
        `?${new URLSearchParams({ [signInReturnParameter]: redirect })}`,
      );
      const posted = await postResponse(
        workspace.app,
        workspace.idp.response({ ...nora, inResponseTo: flow.requestId }),
        [flow.flowCookie],
      );
      expect([redirect, posted.status, posted.location]).toEqual([
        redirect,
        302,
        location,
      ]);
      expect(posted.sessionId).not.toBeNull();
    }
  });

  test("the longest authorization request /oauth/authorize accepts, 1,280 characters ending in backslashes, signs in through SAML with a 63-character provider slug: the flow cookie stays under 4,000 bytes and the sign-in returns to the request, which reaches the consent page", async () => {
    const longSlug = "s".repeat(63);
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({
      acsUrl: `${publicUrl.origin}${acsPathOf(longSlug)}`,
      entityId: spEntityIdOf(longSlug),
    });
    await addSamlProvider(workspace, idp, { slug: longSlug });
    const longest = await longestAuthorizationRequest(workspace);
    const toSignIn = await workspace.app.request(longest);
    expect(toSignIn.status).toBe(302);
    expect(
      new URL(toSignIn.headers.get("location") ?? "").searchParams.get(
        signInReturnParameter,
      ),
    ).toBe(longest);
    const flow = await startSignIn(
      workspace.app,
      `?${new URLSearchParams({ [signInReturnParameter]: longest })}`,
      longSlug,
    );
    expect(flow.flowCookie.replace("=", "").length).toBeLessThan(4000);
    const posted = await postResponse(
      workspace.app,
      idp.response({ ...nora, inResponseTo: flow.requestId }),
      [flow.flowCookie],
      acsPathOf(longSlug),
    );
    expect([posted.status, posted.location]).toEqual([
      302,
      `${publicUrl.origin}${longest}`,
    ]);
    const consent = await workspace.app.request(longest, {
      headers: { cookie: `${sessionCookieName}=${posted.sessionId}` },
    });
    expect(consent.status).toBe(302);
    expect(new URL(consent.headers.get("location") ?? "").pathname).toBe(
      "/oauth/consent",
    );
  });

  test("the start route sends an unsigned request to the provider's redirect endpoint and sets a sealed flow cookie scoped to the ACS", async () => {
    const workspace = await workspaceWithSaml();
    const flow = await startSignIn(workspace.app);
    expect(`${flow.redirect.origin}${flow.redirect.pathname}`).toBe(
      workspace.idp.ssoUrl,
    );
    expect(flow.redirect.searchParams.has("Signature")).toBe(false);
    expect(flow.request).toContain(`AssertionConsumerServiceURL="${acsUrl}"`);
    expect(flow.request).toContain(`>${spEntityId}</saml:Issuer>`);
    expect(flow.request).not.toMatch(/NameIDPolicy[^>]*Format/);
    expect(flow.request).not.toContain("RequestedAuthnContext");
    expect(flow.setCookie).toMatch(/HttpOnly/i);
    expect(flow.setCookie).toMatch(/Secure/i);
    expect(flow.setCookie).toMatch(/SameSite=None/i);
    expect(flow.setCookie).toContain(`Path=${acsPath}`);
    expect(flow.setCookie).toContain("Max-Age=600");
    expect(flow.flowCookie).not.toContain(flow.requestId);
    const { rows } = await workspace.pool.query(
      "SELECT provider_id, expires_at > now() + interval '9 minutes' AS fresh FROM saml_request WHERE id = $1",
      [flow.requestId],
    );
    expect(rows).toEqual([{ provider_id: workspace.providerId, fresh: true }]);
  });

  test("a signed response to this browser's request creates the account by JIT, signs in, and clears the flow cookie", async () => {
    const workspace = await workspaceWithSaml();
    const { posted, flow } = await signInThroughStart(workspace);
    const user = await me(workspace.app, expectSignedIn(posted));
    expect(user).toMatchObject({
      email: "nora@example.com",
      displayName: "Nora Quinn",
      role: "member",
    });
    expect(posted.setCookie).toMatch(
      new RegExp(`${samlFlowCookieName}=;.*Max-Age=0`),
    );
    expect(await rowCount(workspace, "saml_request")).toBe(0);
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLogin",
      outcome: "success",
      user_id: user.id,
      provider_id: workspace.providerId,
      detail: { subject: "nora@example.com", decision: "provision" },
    });
    expect(flow.requestId).toMatch(/^_[0-9a-f]{32}$/);
  });

  test("the identity is the NameID, so a second sign-in with the same NameID reaches the same account", async () => {
    const workspace = await workspaceWithSaml();
    const person = {
      nameId: "u-7f3a",
      nameIdFormat: persistentNameIdFormat,
      attributes: { email: "nora@example.com", name: "Nora Quinn" },
    };
    const first = await signInThroughStart(workspace, person);
    const second = await signInThroughStart(workspace, {
      ...person,
      attributes: { email: "renamed@example.com", name: "Nora Q" },
    });
    const firstUser = await me(workspace.app, expectSignedIn(first.posted));
    const secondUser = await me(workspace.app, expectSignedIn(second.posted));
    expect(secondUser.id).toBe(firstUser.id);
    expect(await rowCount(workspace, "user_identity")).toBe(1);
  });

  test("the email comes from an emailAddress NameID when the mapped attribute is absent, and from no other NameID format", async () => {
    const workspace = await workspaceWithSaml();
    const fromNameId = await signInThroughStart(workspace, {
      nameId: "kai@example.com",
      attributes: {},
    });
    expect(
      (await me(workspace.app, expectSignedIn(fromNameId.posted))).email,
    ).toBe("kai@example.com");
    const opaque = await signInThroughStart(workspace, {
      nameId: "lee@example.com",
      nameIdFormat: persistentNameIdFormat,
      attributes: {},
    });
    expectDenied(opaque.posted, "email-missing");
  });

  test("with emailTrust always, a member is linked by email", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const member = await addUser(workspace, "nora", "member", nora.nameId);
    const { posted } = await signInThroughStart(workspace);
    expect((await me(workspace.app, expectSignedIn(posted))).id).toBe(
      member.id,
    );
    expect(await lastAttempt(workspace)).toMatchObject({
      outcome: "success",
      detail: { decision: "link-by-email" },
    });
  });

  test("with emailTrust never, the default, an existing member's email is not linked", async () => {
    const workspace = await workspaceWithSaml();
    await addUser(workspace, "nora", "member", nora.nameId);
    const before = await accountRows(workspace);
    const { posted } = await signInThroughStart(workspace);
    expectDenied(posted, "email-in-use");
    expect(await accountRows(workspace)).toEqual(before);
  });

  test("with emailTrust always, an account that JIT created under emailTrust never is not linked by email", async () => {
    const workspace = await workspaceWithSaml();
    const created = await me(
      workspace.app,
      expectSignedIn((await signInThroughStart(workspace)).posted),
    );
    const second = "corp-two";
    const path = acsPathOf(second);
    const idp = fakeSamlIdp({
      acsUrl: `${publicUrl.origin}${path}`,
      entityId: spEntityIdOf(second),
    });
    await addSamlProvider(workspace, idp, {
      slug: second,
      emailTrust: "always",
    });
    const before = await accountRows(workspace);
    const flow = await startSignIn(workspace.app, "", second);
    const posted = await postResponse(
      workspace.app,
      idp.response({ ...nora, inResponseTo: flow.requestId }),
      [flow.flowCookie],
      path,
    );
    expectDenied(posted, "email-in-use");
    expect(await accountRows(workspace)).toEqual(before);
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLogin",
      outcome: "denied",
      user_id: created.id,
      detail: { reason: "email-in-use" },
    });
  });

  test("an admin is refused linking by email even with emailTrust always", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    await addUser(workspace, "nora", "admin", nora.nameId);
    const before = await accountRows(workspace);
    const { posted } = await signInThroughStart(workspace);
    expectDenied(posted, "link-from-settings");
    expect(await accountRows(workspace)).toEqual(before);
  });

  test("the break-glass admin is refused even with emailTrust always", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const before = await accountRows(workspace);
    const { posted } = await signInThroughStart(workspace, {
      nameId: "root@example.com",
      attributes: { email: "root@example.com", name: "Root" },
    });
    expectDenied(posted, "password-only");
    expect(await accountRows(workspace)).toEqual(before);
  });
});

describe("a SAML response is accepted once", () => {
  test("a replayed response is refused: the same response posted twice with its flow cookie signs in once", async () => {
    const workspace = await workspaceWithSaml();
    const { posted, response, flow } = await signInThroughStart(workspace);
    expectSignedIn(posted);
    const before = await accountRows(workspace);
    const replayed = await postResponse(workspace.app, response, [
      flow.flowCookie,
    ]);
    expectDenied(replayed, "response-refused");
    expect(await accountRows(workspace)).toEqual(before);
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLogin",
      outcome: "denied",
      user_id: null,
      detail: { reason: "response-refused" },
    });
  });

  test("the single-use request row alone refuses a replay whose assertion ID was forgotten", async () => {
    const workspace = await workspaceWithSaml();
    const { posted, response, flow } = await signInThroughStart(workspace);
    expectSignedIn(posted);
    await workspace.pool.query("DELETE FROM saml_assertion");
    const before = await accountRows(workspace);
    const replayed = await postResponse(workspace.app, response, [
      flow.flowCookie,
    ]);
    expectDenied(replayed, "response-refused");
    expect(await accountRows(workspace)).toEqual(before);
    expect((await lastAttempt(workspace)).detail.error).toMatch(
      /InResponseTo is not valid/,
    );
  });

  test("the recorded assertion ID alone refuses a replay whose request row is still there", async () => {
    const workspace = await workspaceWithSaml();
    const { posted, response, flow } = await signInThroughStart(workspace);
    expectSignedIn(posted);
    await workspace.pool.query(
      "INSERT INTO saml_request (id, provider_id, expires_at) VALUES ($1, $2, now() + interval '10 minutes')",
      [flow.requestId, workspace.providerId],
    );
    const before = await accountRows(workspace);
    const replayed = await postResponse(workspace.app, response, [
      flow.flowCookie,
    ]);
    expectDenied(replayed, "response-refused");
    expect(await accountRows(workspace)).toEqual(before);
    expect((await lastAttempt(workspace)).detail.error).toMatch(
      /already been received/,
    );
  });

  test("a response and its flow cookie learned after use sign nobody in from the attacker's browser, whose own sign-in still reaches only its own account", async () => {
    const workspace = await workspaceWithSaml();
    const victim = await signInThroughStart(workspace);
    const victimUser = await me(workspace.app, expectSignedIn(victim.posted));
    const attackerFlow = await startSignIn(workspace.app);
    const before = await accountRows(workspace);
    const stolen = await postResponse(workspace.app, victim.response, [
      victim.flow.flowCookie,
    ]);
    expectDenied(stolen, "response-refused");
    expect(await accountRows(workspace)).toEqual(before);
    const own = await postResponse(
      workspace.app,
      workspace.idp.response({
        nameId: "kai@example.com",
        inResponseTo: attackerFlow.requestId,
      }),
      [attackerFlow.flowCookie],
    );
    const attackerUser = await me(workspace.app, expectSignedIn(own));
    expect(attackerUser.email).toBe("kai@example.com");
    expect(attackerUser.id).not.toBe(victimUser.id);
  });

  test("two responses with different response IDs that carry the same assertion ID sign in once", async () => {
    const workspace = await workspaceWithSaml();
    const assertionId = "_shared-assertion";
    const first = workspace.idp.response({
      ...nora,
      inResponseTo: null,
      assertionId,
    });
    const second = workspace.idp.response({
      ...nora,
      inResponseTo: null,
      assertionId,
    });
    expect(second).not.toBe(first);
    expectSignedIn(await postResponse(workspace.app, first));
    const before = await accountRows(workspace);
    expectDenied(await postResponse(workspace.app, second), "response-refused");
    expect(await accountRows(workspace)).toEqual(before);
    expect((await lastAttempt(workspace)).detail.error).toMatch(
      /already been received/,
    );
  });

  test("a signed assertion with no ID attribute is refused, because it cannot be remembered against replay", async () => {
    const workspace = await workspaceWithSaml();
    const xml = workspace.idp.responseXml({
      ...nora,
      inResponseTo: null,
      assertionId: null,
    });
    const assertionTag = /<saml:Assertion [^>]*>/.exec(xml)?.[0] as string;
    expect(assertionTag).not.toMatch(/ ID="/);
    expect(/<saml:Assertion .*<\/saml:Assertion>/s.exec(xml)?.[0]).toContain(
      "SignatureValue",
    );
    const before = await accountRows(workspace);
    const posted = await postResponse(workspace.app, encoded(xml));
    expectDenied(posted, "response-refused");
    expect(await accountRows(workspace)).toEqual(before);
    expect(await rowCount(workspace, "saml_assertion")).toBe(0);
    expect((await lastAttempt(workspace)).detail.error).toBe(
      "The assertion has no ID, so it cannot be checked for replay",
    );
  });

  test("the assertion ID is kept until NotOnOrAfter plus the 60 second clock skew, and 60 seconds more for the database clock", async () => {
    const workspace = await workspaceWithSaml();
    const notOnOrAfter = new Date(Date.now() + 90_000);
    const { posted } = await signInThroughStart(workspace, { notOnOrAfter });
    expectSignedIn(posted);
    const { rows } = await workspace.pool.query(
      "SELECT provider_id, expires_at FROM saml_assertion",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].provider_id).toBe(workspace.providerId);
    expect(rows[0].expires_at.getTime()).toBe(notOnOrAfter.getTime() + 120_000);
    expect(await rowCount(workspace, "saml_request")).toBe(0);
  });

  test("expired request and assertion rows are pruned, and live ones are kept", async () => {
    const workspace = await workspaceWithSaml();
    const pending = await startSignIn(workspace.app);
    await workspace.pool.query(
      "INSERT INTO saml_request (id, provider_id, expires_at) VALUES ('_old', $1, now() - interval '1 minute')",
      [workspace.providerId],
    );
    await workspace.pool.query(
      "INSERT INTO saml_assertion (provider_id, assertion_id, expires_at) VALUES ($1, 'old', now() - interval '1 minute'), ($1, 'live', now() + interval '1 minute')",
      [workspace.providerId],
    );
    await pruneExpired(dispatcherFor(workspace).db);
    const requests = await workspace.pool.query("SELECT id FROM saml_request");
    expect(requests.rows).toEqual([{ id: pending.requestId }]);
    const { rows } = await workspace.pool.query(
      "SELECT assertion_id FROM saml_assertion",
    );
    expect(rows).toEqual([{ assertion_id: "live" }]);
  });
});

describe("a SAML response belongs to the browser that started it", () => {
  test("a response posted from another browser is refused: without the flow cookie nobody is signed in", async () => {
    const workspace = await workspaceWithSaml();
    const attacker = await startSignIn(workspace.app);
    const response = workspace.idp.response({
      ...nora,
      inResponseTo: attacker.requestId,
    });
    const before = await accountRows(workspace);
    const posted = await postResponse(workspace.app, response);
    expectDenied(posted, "state-mismatch");
    expect(await accountRows(workspace)).toEqual(before);
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLogin",
      outcome: "denied",
      provider_id: workspace.providerId,
      detail: { reason: "state-mismatch" },
    });
  });

  test("a response posted from another browser is refused: a flow cookie holding a different request ID signs nobody in", async () => {
    const workspace = await workspaceWithSaml();
    const attacker = await startSignIn(workspace.app);
    const victim = await startSignIn(workspace.app);
    const response = workspace.idp.response({
      ...nora,
      inResponseTo: attacker.requestId,
    });
    const before = await accountRows(workspace);
    const posted = await postResponse(workspace.app, response, [
      victim.flowCookie,
    ]);
    expectDenied(posted, "state-mismatch");
    expect(await accountRows(workspace)).toEqual(before);
  });

  test("a flow cookie that was altered counts as no flow cookie", async () => {
    const workspace = await workspaceWithSaml();
    const flow = await startSignIn(workspace.app);
    const response = workspace.idp.response({
      ...nora,
      inResponseTo: flow.requestId,
    });
    const tampered = flow.flowCookie.replace(/=./, (first) =>
      first === "=A" ? "=B" : "=A",
    );
    expectDenied(
      await postResponse(workspace.app, response, [tampered]),
      "state-mismatch",
    );
  });
});

describe("a SAML sign-in in a browser that has a session", () => {
  async function noraWithPush() {
    const workspace = await withPush(await workspaceWithSaml());
    const had = expectSignedIn((await signInThroughStart(workspace)).posted);
    const subscription = await subscribe(
      workspace,
      had,
      deviceOf(workspace.pushService, "laptop"),
    );
    return { workspace, had, subscription };
  }

  test("started from Resolay, it ends the session that the flow cookie names and moves its push subscription to the new session", async () => {
    const { workspace, had, subscription } = await noraWithPush();
    const flow = await startSignIn(workspace.app, "", slug, had);
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({ ...nora, inResponseTo: flow.requestId }),
      [flow.flowCookie],
    );
    const again = expectSignedIn(posted);
    const before = await send(workspace.app, "GET", "/api/v1/me", { as: had });
    expect(before.status).toBe(401);
    expect(await subscriptionsOf(workspace, again)).toEqual([subscription]);
  });

  test("started at the identity provider, it starts a new session, and the session that the browser sent stays with its push subscription", async () => {
    const { workspace, had, subscription } = await noraWithPush();
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({ ...nora, inResponseTo: null }),
      [`${sessionCookieName}=${had.sessionId}`],
    );
    const again = expectSignedIn(posted);
    expect(await subscriptionsOf(workspace, had)).toEqual([subscription]);
    expect(await subscriptionsOf(workspace, again)).toEqual([
      { ...subscription, current: false },
    ]);
  });
});

describe("sign-in started at the identity provider", () => {
  const unsolicited = { ...nora, inResponseTo: null };

  test("is accepted while the provider allows it, the default", async () => {
    const workspace = await workspaceWithSaml();
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response(unsolicited),
    );
    expect((await me(workspace.app, expectSignedIn(posted))).email).toBe(
      "nora@example.com",
    );
  });

  test("is accepted once: the same unsolicited response is refused the second time", async () => {
    const workspace = await workspaceWithSaml();
    const response = workspace.idp.response(unsolicited);
    expectSignedIn(await postResponse(workspace.app, response));
    expectDenied(
      await postResponse(workspace.app, response),
      "response-refused",
    );
  });

  test("is refused with the switch off, before any account is created", async () => {
    const workspace = await workspaceWithSaml({ allowIdpInitiated: false });
    const before = await accountRows(workspace);
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response(unsolicited),
    );
    expectDenied(posted, "unsolicited-response");
    expect(await accountRows(workspace)).toEqual(before);
  });

  test("with the switch off, sign-in started from Resolay still works", async () => {
    const workspace = await workspaceWithSaml({ allowIdpInitiated: false });
    expectSignedIn((await signInThroughStart(workspace)).posted);
  });
});

describe("every check on a SAML response refuses before account resolution", () => {
  test("a SAML Destination mismatch audits only the received URL's origin and path", async () => {
    const workspace = await workspaceWithSaml();
    const destination = "https://idp.example.test/other/acs";
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({
        ...nora,
        inResponseTo: null,
        destination: `${destination}?state=example#return`,
      }),
    );
    expectDenied(posted, "response-refused");
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLogin",
      provider_id: workspace.providerId,
      detail: {
        reason: "response-refused",
        error: `The response's Destination is ${destination}, not ${acsUrl}.`,
      },
    });
  });

  const minutes = (count: number) => new Date(Date.now() + count * 60_000);
  const noTimelyConfirmation =
    /^No valid subject confirmation found among those available in the SAML assertion$/;
  const refusals: [string, () => Partial<ResponseParts>, RegExp][] = [
    [
      "a Destination that is not the ACS URL",
      () => ({ destination: `${publicUrl.origin}/api/v1/auth/saml/other/acs` }),
      /^The response's Destination is https:\/\/resolay\.test\/api\/v1\/auth\/saml\/other\/acs, not /,
    ],
    [
      "a missing Destination",
      () => ({ destination: null }),
      /^The response's Destination is missing, not /,
    ],
    [
      "a Recipient that is not the ACS URL",
      () => ({ recipient: "https://other.example.test/acs" }),
      /^The assertion has no bearer subject confirmation/,
    ],
    [
      "a missing Recipient",
      () => ({ recipient: null }),
      /^The assertion has no bearer subject confirmation/,
    ],
    [
      "an audience that is not the SP entity ID",
      () => ({ audience: "https://other.example.test/metadata" }),
      /^SAML assertion audience mismatch\. Expected: /,
    ],
    [
      "an expired assertion",
      () => ({ notBefore: minutes(-10), notOnOrAfter: minutes(-2) }),
      noTimelyConfirmation,
    ],
    [
      "an assertion that is not valid yet",
      () => ({ notBefore: minutes(2), notOnOrAfter: minutes(10) }),
      /^SAML assertion not yet valid$/,
    ],
    [
      "an assertion issued more than 5 minutes ago with its window still open",
      () => ({ issuedAt: minutes(-7), notBefore: minutes(-7) }),
      noTimelyConfirmation,
    ],
    [
      "an unsigned response around a signed assertion",
      () => ({ signed: { response: false, assertion: true } }),
      /^Invalid document signature$/,
    ],
    [
      "a signed response around an unsigned assertion",
      () => ({ signed: { response: true, assertion: false } }),
      /^Invalid signature$/,
    ],
    [
      "a response with no signature at all",
      () => ({ signed: { response: false, assertion: false } }),
      /^Invalid document signature$/,
    ],
    [
      "a response signed by another key",
      () => ({ signedWith: signingKey() }),
      /^Invalid document signature$/,
    ],
    [
      "an issuer that is not the provider's entity ID",
      () => ({ issuer: "https://rogue.example.test/saml" }),
      /^Unknown SAML issuer\. Expected: https:\/\/idp\.example\.test\/saml Received: https:\/\/rogue\.example\.test\/saml$/,
    ],
  ];

  test.each(refusals)("%s is refused", async (_rule, parts, error) => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const before = await accountRows(workspace);
    const { posted } = await signInThroughStart(workspace, parts());
    expectDenied(posted, "response-refused");
    expect(await accountRows(workspace)).toEqual(before);
    const attempt = await lastAttempt(workspace);
    expect(attempt).toMatchObject({
      action: "ssoLogin",
      outcome: "denied",
      user_id: null,
      provider_id: workspace.providerId,
      detail: { reason: "response-refused" },
    });
    expect(attempt.detail.error).toMatch(error);
  });

  async function refusedFor(
    parts: (requestId: string) => Partial<ResponseParts>,
    error: RegExp,
  ): Promise<void> {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const flow = await startSignIn(workspace.app);
    const before = await accountRows(workspace);
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({
        ...nora,
        inResponseTo: flow.requestId,
        ...parts(flow.requestId),
      }),
      [flow.flowCookie],
    );
    expectDenied(posted, "response-refused");
    expect(await accountRows(workspace)).toEqual(before);
    expect((await lastAttempt(workspace)).detail.error).toMatch(error);
  }

  const inSeconds = (count: number) =>
    new Date(Date.now() + count * 1000).toISOString();
  const noBearerConfirmation = /no bearer subject confirmation/;

  test("an expired bearer confirmation naming the ACS beside a timely confirmation of another method is refused", () =>
    refusedFor(
      (requestId) => ({
        subjectConfirmations:
          subjectConfirmation("bearer", {
            NotOnOrAfter: inSeconds(-600),
            Recipient: acsUrl,
            InResponseTo: requestId,
          }) +
          subjectConfirmation("holder-of-key", {
            NotOnOrAfter: inSeconds(120),
            InResponseTo: requestId,
          }),
      }),
      noBearerConfirmation,
    ));

  test("a timely bearer confirmation without a Recipient beside an expired one naming the ACS is refused", () =>
    refusedFor(
      (requestId) => ({
        subjectConfirmations:
          subjectConfirmation("bearer", {
            NotOnOrAfter: inSeconds(120),
            InResponseTo: requestId,
          }) +
          subjectConfirmation("bearer", {
            NotOnOrAfter: inSeconds(-600),
            Recipient: acsUrl,
            InResponseTo: requestId,
          }),
      }),
      noBearerConfirmation,
    ));

  test("a bearer confirmation with no NotOnOrAfter is refused", () =>
    refusedFor(
      (requestId) => ({
        subjectConfirmations: subjectConfirmation("bearer", {
          Recipient: acsUrl,
          InResponseTo: requestId,
        }),
      }),
      /^Error parsing NotOnOrAfter: 'undefined' is not a valid date$/,
    ));

  test("a bearer confirmation that names no request on a response that answers one is refused", () =>
    refusedFor(
      () => ({
        subjectConfirmations: subjectConfirmation("bearer", {
          NotOnOrAfter: inSeconds(120),
          Recipient: acsUrl,
        }),
      }),
      noBearerConfirmation,
    ));

  test("a bearer confirmation that answers another request than the response is refused", () =>
    refusedFor(
      () => ({
        subjectConfirmations: subjectConfirmation("bearer", {
          NotOnOrAfter: inSeconds(120),
          Recipient: acsUrl,
          InResponseTo: "_another-request",
        }),
      }),
      /^InResponseTo does not match subjectInResponseTo$/,
    ));

  test("a response signed with RSA-SHA1 over SHA-256 digests is refused for its signature algorithm", () =>
    refusedFor(
      () => ({
        signedUsing: {
          signature: sha1Algorithms.signature,
          digest: sha256Algorithms.digest,
        },
      }),
      /^The response uses the signature algorithm http:\/\/www\.w3\.org\/2000\/09\/xmldsig#rsa-sha1\. Accepted are RSA-SHA256, RSA-SHA512 and RSA-PSS with SHA-256\.$/,
    ));

  test("a response signed with RSA-SHA256 over SHA-1 digests is refused for its digest algorithm", () =>
    refusedFor(
      () => ({
        signedUsing: {
          signature: sha256Algorithms.signature,
          digest: sha1Algorithms.digest,
        },
      }),
      /^The response uses the digest algorithm http:\/\/www\.w3\.org\/2000\/09\/xmldsig#sha1\. Accepted are SHA-256 and SHA-512\.$/,
    ));

  test("an assertion with two Subject elements is refused", () =>
    refusedFor(
      (requestId) => ({
        extraSubject: `<saml:Subject><saml:NameID Format="${persistentNameIdFormat}">root@example.com</saml:NameID>${subjectConfirmation(
          "bearer",
          {
            NotOnOrAfter: inSeconds(120),
            Recipient: acsUrl,
            InResponseTo: requestId,
          },
        )}</saml:Subject>`,
      }),
      /^The assertion has 2 Subject elements\. Exactly one is accepted\.$/,
    ));

  test("an assertion without an AuthnStatement is refused", () =>
    refusedFor(
      () => ({ omitAuthnStatement: true }),
      /^The assertion has no AuthnStatement\. At least one is required\.$/,
    ));

  test("a refusal text cut beside a character outside the basic plane is cut between characters, so its audit row is written", async () => {
    const workspace = await workspaceWithSaml();
    const algorithm = `${"a".repeat(78)}😀${"b".repeat(200)}`;
    const xml = workspace.idp
      .responseXml({ ...nora, inResponseTo: null })
      .replace(sha256Algorithms.signature, algorithm);
    const attemptsBefore = await rowCount(workspace, "auth_audit");
    expectDenied(
      await postResponse(workspace.app, encoded(xml)),
      "response-refused",
    );
    expect(await rowCount(workspace, "auth_audit")).toBe(attemptsBefore + 1);
    expect((await lastAttempt(workspace)).detail.error).toBe(
      `The response uses the signature algorithm ${"a".repeat(78)}😀…. Accepted are RSA-SHA256, RSA-SHA512 and RSA-PSS with SHA-256.`,
    );
  });

  test("a library refusal that echoes an unverified value keeps at most 80 characters of it", async () => {
    const workspace = await workspaceWithSaml();
    const canonicalization = `urn:example:${"c".repeat(150_000)}`;
    const xml = workspace.idp
      .responseXml({ ...nora, inResponseTo: null })
      .replace(
        /CanonicalizationMethod Algorithm="[^"]+"/,
        `CanonicalizationMethod Algorithm="${canonicalization}"`,
      );
    expectDenied(
      await postResponse(workspace.app, encoded(xml)),
      "response-refused",
    );
    const { error } = (await lastAttempt(workspace)).detail;
    expect(error).toBe(
      `canonicalization algorithm '${canonicalization.slice(0, 78)}… is not supported`,
    );
    expect(error).not.toMatch(/\S{81,}/u);
    expect(Array.from(error).length).toBeLessThanOrEqual(300);
  });

  test("a response whose check fails on a query stores the statement, code and constraint without the values or a stack", async () => {
    const workspace = await workspaceWithSaml();
    await workspace.pool.query(
      "ALTER TABLE saml_assertion ADD CONSTRAINT refuse_assertions CHECK (false)",
    );
    const { posted } = await signInThroughStart(workspace, {
      assertionId: "_recognizable-value",
    });
    expectDenied(posted, "response-refused");
    const { error } = (await lastAttempt(workspace)).detail;
    expect(error).toMatch(
      /^Failed query: insert into "saml_assertion" .*\$1.*\ncode: 23514\nconstraint: refuse_assertions$/,
    );
    expect(error).not.toContain("recognizable-value");
  });

  test("the stored refusal text is capped at 300 characters and echoes at most 80 of an unverified value", async () => {
    const workspace = await workspaceWithSaml();
    const longAlgorithm = `urn:example:${"a".repeat(150_000)}`;
    const xml = workspace.idp
      .responseXml({ ...nora, inResponseTo: null })
      .replace(sha256Algorithms.signature, longAlgorithm);
    expectDenied(
      await postResponse(workspace.app, encoded(xml)),
      "response-refused",
    );
    const { error } = (await lastAttempt(workspace)).detail;
    expect(error.length).toBeLessThanOrEqual(300);
    expect(error).toBe(
      `The response uses the signature algorithm ${longAlgorithm.slice(0, 79)}…. Accepted are RSA-SHA256, RSA-SHA512 and RSA-PSS with SHA-256.`,
    );
    const longDestination = `https://other.example.test/${"b".repeat(150_000)}`;
    const elsewhere = await postResponse(
      workspace.app,
      workspace.idp.response({
        ...nora,
        inResponseTo: null,
        destination: longDestination,
      }),
    );
    expectDenied(elsewhere, "response-refused");
    expect((await lastAttempt(workspace)).detail.error).toBe(
      `The response's Destination is ${longDestination.slice(0, 79)}…, not ${acsUrl}.`,
    );
  });

  test("a response signed with RSA-SHA512 over SHA-512 digests is accepted", async () => {
    const workspace = await workspaceWithSaml();
    const { posted } = await signInThroughStart(workspace, {
      signedUsing: {
        signature: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512",
        digest: "http://www.w3.org/2001/04/xmlenc#sha512",
      },
    });
    expectSignedIn(posted);
  });

  test("a NameID of only whitespace is refused", () =>
    refusedFor(
      () => ({ nameId: "  ", attributes: nora.attributes }),
      /NameID/,
    ));

  test("the subject is the exact NameID: the same name with surrounding spaces is another identity", async () => {
    const workspace = await workspaceWithSaml();
    const person = (nameId: string, email: string) => ({
      nameId,
      nameIdFormat: persistentNameIdFormat,
      attributes: { email, name: "Nora Quinn" },
    });
    const plain = await signInThroughStart(
      workspace,
      person("u-7f3a", "nora@example.com"),
    );
    const padded = await signInThroughStart(
      workspace,
      person(" u-7f3a ", "other@example.com"),
    );
    const plainUser = await me(workspace.app, expectSignedIn(plain.posted));
    const paddedUser = await me(workspace.app, expectSignedIn(padded.posted));
    expect(paddedUser.id).not.toBe(plainUser.id);
    const { rows } = await workspace.pool.query(
      "SELECT subject FROM user_identity ORDER BY subject",
    );
    expect(rows.map((row) => row.subject).sort()).toEqual(
      [" u-7f3a ", "u-7f3a"].sort(),
    );
  });

  test("an assertion within the 60 second clock skew is accepted", async () => {
    const workspace = await workspaceWithSaml();
    const { posted } = await signInThroughStart(workspace, {
      notBefore: new Date(Date.now() + 30_000),
    });
    expectSignedIn(posted);
  });

  async function expectWrappingRefused(
    workspace: SamlWorkspace,
    flowCookie: string,
    xml: string,
    error: RegExp,
  ): Promise<void> {
    const before = await accountRows(workspace);
    expectDenied(
      await postResponse(workspace.app, encoded(xml), [flowCookie]),
      "response-refused",
    );
    expect(await accountRows(workspace)).toEqual(before);
    expect((await lastAttempt(workspace)).detail.error).toMatch(error);
  }

  test("an assertion without a NameID is refused even when an attribute is named nameID", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const flow = await startSignIn(workspace.app);
    const xml = workspace.idp.responseXml({
      nameId: null,
      attributes: { nameID: "root@example.com", email: "root@example.com" },
      inResponseTo: flow.requestId,
    });
    expect(xml).not.toContain("<saml:NameID");
    await expectWrappingRefused(
      workspace,
      flow.flowCookie,
      xml,
      /^The assertion's subject has no NameID, or more than one\.$/,
    );
  });

  test("a response that answers no request is not bound to one by an attribute named inResponseTo", async () => {
    const workspace = await workspaceWithSaml();
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({
        ...nora,
        attributes: { ...nora.attributes, inResponseTo: "_forged-request" },
        inResponseTo: null,
      }),
    );
    expectSignedIn(posted);
  });

  test("a signature-wrapping attempt is refused: a forged assertion beside the signed one", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const flow = await startSignIn(workspace.app);
    const genuine = workspace.idp.responseXml({
      ...nora,
      inResponseTo: flow.requestId,
    });
    const forged = workspace.idp
      .responseXml({
        nameId: "root@example.com",
        attributes: { email: "root@example.com" },
        inResponseTo: flow.requestId,
        signed: { response: false, assertion: false },
      })
      .replace(/^.*?(<saml:Assertion .*<\/saml:Assertion>).*$/s, "$1");
    const wrapped = genuine.replace(
      "<saml:Assertion ",
      `${forged}<saml:Assertion `,
    );
    await expectWrappingRefused(
      workspace,
      flow.flowCookie,
      wrapped,
      /^Invalid document signature$/,
    );
  });

  const forgedAdminAssertion = (idp: FakeSamlIdp, requestId: string) =>
    idp
      .responseXml({
        nameId: "root@example.com",
        attributes: { email: "root@example.com" },
        inResponseTo: requestId,
        signed: { response: false, assertion: false },
      })
      .replace(/^.*?(<saml:Assertion .*<\/saml:Assertion>).*$/s, "$1");

  const signedAssertionOf = (xml: string) =>
    /<saml:Assertion .*<\/saml:Assertion>/s.exec(xml)?.[0] as string;

  test("a signature-wrapping attempt is refused under a valid response signature: a forged assertion beside the signed one", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const flow = await startSignIn(workspace.app);
    const withSignedAssertion = workspace.idp.responseXml({
      ...nora,
      inResponseTo: flow.requestId,
      signed: { response: false, assertion: true },
    });
    const twoAssertions = withSignedAssertion.replace(
      "<saml:Assertion ",
      `${forgedAdminAssertion(workspace.idp, flow.requestId)}<saml:Assertion `,
    );
    await expectWrappingRefused(
      workspace,
      flow.flowCookie,
      workspace.idp.signRoot(twoAssertions),
      /^Invalid signature: multiple assertions$/,
    );
  });

  test("a signature-wrapping attempt is refused under a valid response signature: a forged assertion that borrows the signature of the signed one inside it", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const flow = await startSignIn(workspace.app);
    const signedAssertion = signedAssertionOf(
      workspace.idp.responseXml({
        ...nora,
        inResponseTo: flow.requestId,
        signed: { response: false, assertion: true },
      }),
    );
    const borrowedSignature =
      /<(?:ds:)?Signature .*<\/(?:ds:)?Signature>/s.exec(
        signedAssertion,
      )?.[0] as string;
    const forged = forgedAdminAssertion(workspace.idp, flow.requestId)
      .replace("</saml:Issuer>", `</saml:Issuer>${borrowedSignature}`)
      .replace(
        "</saml:Assertion>",
        `<saml:Advice>${signedAssertion}</saml:Advice></saml:Assertion>`,
      );
    const response = workspace.idp
      .responseXml({
        ...nora,
        inResponseTo: flow.requestId,
        signed: { response: false, assertion: false },
      })
      .replace(/<saml:Assertion .*<\/saml:Assertion>/s, forged);
    await expectWrappingRefused(
      workspace,
      flow.flowCookie,
      workspace.idp.signRoot(response),
      /^Invalid signature: Referenced node does not refer to its parent element$/,
    );
  });

  test("a signature-wrapping attempt is refused: the signed assertion moved into a wrapper under a forged one", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const flow = await startSignIn(workspace.app);
    const genuine = workspace.idp.responseXml({
      ...nora,
      inResponseTo: flow.requestId,
      signed: { response: false, assertion: true },
    });
    const signedAssertion = /<saml:Assertion .*<\/saml:Assertion>/s.exec(
      genuine,
    )?.[0] as string;
    const forged = workspace.idp
      .responseXml({
        nameId: "root@example.com",
        attributes: { email: "root@example.com" },
        inResponseTo: flow.requestId,
        signed: { response: false, assertion: false },
      })
      .replace(
        "</saml:Assertion>",
        `<saml:Advice>${signedAssertion}</saml:Advice></saml:Assertion>`,
      );
    await expectWrappingRefused(
      workspace,
      flow.flowCookie,
      forged,
      /^Invalid document signature$/,
    );
  });

  test("a signature-wrapping attempt is refused: a signed response nested inside a forged response", async () => {
    const workspace = await workspaceWithSaml({ emailTrust: "always" });
    const flow = await startSignIn(workspace.app);
    const genuine = workspace.idp.responseXml({
      ...nora,
      inResponseTo: flow.requestId,
    });
    const forged = workspace.idp
      .responseXml({
        nameId: "root@example.com",
        attributes: { email: "root@example.com" },
        inResponseTo: flow.requestId,
        signed: { response: false, assertion: false },
      })
      .replace(
        "</samlp:Response>",
        `<samlp:Extensions>${genuine}</samlp:Extensions></samlp:Response>`,
      );
    await expectWrappingRefused(
      workspace,
      flow.flowCookie,
      forged,
      /^Invalid document signature$/,
    );
  });

  test("a response that is not XML, or carries a document type, is refused", async () => {
    const workspace = await workspaceWithSaml();
    expectDenied(
      await postResponse(workspace.app, encoded("not xml")),
      "response-refused",
    );
    const flow = await startSignIn(workspace.app);
    const withDoctype = `<!DOCTYPE r [<!ENTITY e "x">]>${workspace.idp.responseXml({ ...nora, inResponseTo: flow.requestId })}`;
    expectDenied(
      await postResponse(workspace.app, encoded(withDoctype), [
        flow.flowCookie,
      ]),
      "response-refused",
    );
  });

  test("a response for a disabled provider is refused as provider-disabled", async () => {
    const workspace = await workspaceWithSaml();
    const flow = await startSignIn(workspace.app);
    const response = workspace.idp.response({
      ...nora,
      inResponseTo: flow.requestId,
    });
    const disabled = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${workspace.providerId}`,
      { as: workspace.admin, body: { enabled: false } },
    );
    expect(disabled.status).toBe(200);
    expectDenied(
      await postResponse(workspace.app, response, [flow.flowCookie]),
      "provider-disabled",
    );
  });

  test.each([
    {
      change: "disabled",
      set: { enabled: false },
      denied: "provider-disabled",
      audited: "provider-disabled",
    },
    {
      change: "given another IdP entity ID",
      set: {
        config: sql`jsonb_set(${identityProvider.config}, '{idpEntityId}', '"https://other-idp.example.test/saml"')`,
      },
      denied: "response-refused",
      audited: "provider-changed",
    },
  ])(
    "a sign-in whose provider is $change after its response was checked is refused, and stores nothing",
    async ({ set, denied, audited }) => {
      const workspace = await workspaceWithSaml();
      const before = await accountRows(workspace);
      const flow = await startSignIn(workspace.app);
      const response = workspace.idp.response({
        ...nora,
        inResponseTo: flow.requestId,
      });
      const provider = eq(identityProvider.id, workspace.providerId);
      const posted = await requestDuringChange(workspace, {
        lock: (tx) =>
          tx
            .select({ id: identityProvider.id })
            .from(identityProvider)
            .where(provider)
            .for("no key update"),
        request: () => postResponse(workspace.app, response, [flow.flowCookie]),
        beforeCommit: (tx) =>
          tx.update(identityProvider).set(set).where(provider),
      });
      expectDenied(posted, denied);
      expect(await accountRows(workspace)).toEqual(before);
      expect(await lastAttempt(workspace)).toMatchObject({
        action: "ssoLogin",
        outcome: "denied",
        detail: { reason: audited },
      });
    },
  );
});

describe("the Origin check and the ACS", () => {
  test("the ACS accepts a post from the identity provider's origin, and only the ACS does", async () => {
    const workspace = await workspaceWithSaml();
    const { posted } = await signInThroughStart(workspace);
    const signedIn = expectSignedIn(posted);
    const elsewhere = await send(workspace.app, "POST", "/api/v1/auth/logout", {
      as: signedIn,
      origin: idpOrigin,
    });
    expect(elsewhere.status).toBe(403);
    expect(Problem.parse(elsewhere.body).type).toMatch(/origin-mismatch$/);
    const linkStart = await send(
      workspace.app,
      "POST",
      `/api/v1/me/identities/${slug}/link`,
      { as: signedIn, origin: idpOrigin },
    );
    expect(linkStart.status).toBe(403);
  });

  test("the ACS returns a validation problem for a missing SAMLResponse and a 413 problem for a body over 256 KiB", async () => {
    const workspace = await workspaceWithSaml();
    const empty = await workspace.app.request(acsPath, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    expect(empty.status).toBe(400);
    expect(ValidationProblem.parse(await empty.json()).errors).toEqual([
      expect.objectContaining({ in: "body", pointer: "/SAMLResponse" }),
    ]);
    const huge = await workspace.app.request(acsPath, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `SAMLResponse=${"A".repeat(300 * 1024)}`,
    });
    expect(huge.status).toBe(413);
    expect(BodyTooLargeProblem.parse(await huge.json()).maxBytes).toBe(
      256 * 1024,
    );
  });

  test("a valid streamed SAML form just below 256 KiB still signs in", async () => {
    const workspace = await workspaceWithSaml();
    const samlResponse = workspace.idp.response({
      ...nora,
      inResponseTo: null,
    });
    const form = new URLSearchParams({
      SAMLResponse: samlResponse,
      RelayState: "",
    });
    form.set("RelayState", "a".repeat(256 * 1024 - 1 - form.toString().length));
    const bytes = new TextEncoder().encode(form.toString());
    const response = await workspace.app.request(acsPath, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: idpOrigin,
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 64 * 1024));
          controller.enqueue(bytes.subarray(64 * 1024));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${publicUrl.origin}/`);
    expect(response.headers.get("set-cookie")).toContain(
      `${sessionCookieName}=`,
    );
  });
});

describe("linking a SAML identity from Security & access", () => {
  const IdentityPage = page(LinkedIdentity);

  async function startLink(app: TestApp, as: Credentials) {
    const sent = await send(app, "POST", `/api/v1/me/identities/${slug}/link`, {
      as,
    });
    const setCookie = sent.headers.get("set-cookie") ?? "";
    const request =
      sent.status === 200
        ? inflateRawSync(
            Buffer.from(
              new URL(
                (sent.body as { authorizationUrl: string }).authorizationUrl,
              ).searchParams.get("SAMLRequest") ?? "",
              "base64",
            ),
          ).toString("utf8")
        : "";
    return {
      sent,
      requestId: / ID="([^"]+)"/.exec(request)?.[1] as string,
      flowCookie: cookieOf(setCookie, samlFlowCookieName),
    };
  }

  const linkPath = `/api/v1/auth/saml/${slug}/link`;

  async function finishLink(
    app: TestApp,
    accepted: Posted,
    as: Credentials | null,
  ): Promise<Posted> {
    const cookies = [
      cookieOf(accepted.setCookie, samlLinkCookieName),
      as?.kind === "session" ? `${sessionCookieName}=${as.sessionId}` : null,
    ].filter((cookie) => cookie !== null);
    const response = await app.request(linkPath, {
      headers: cookies.length === 0 ? {} : { cookie: cookies.join("; ") },
    });
    return {
      status: response.status,
      location: response.headers.get("location"),
      sessionId: null,
      setCookie: response.headers.get("set-cookie") ?? "",
    };
  }

  async function acceptedLink(workspace: SamlWorkspace, as: Credentials) {
    const link = await startLink(workspace.app, as);
    const accepted = await postResponse(
      workspace.app,
      workspace.idp.response({ ...nora, inResponseTo: link.requestId }),
      [link.flowCookie],
    );
    expect(accepted.location).toBe(`${publicUrl.origin}${linkPath}`);
    return accepted;
  }

  async function changeMetadata(workspace: SamlWorkspace, metadata: string) {
    const updated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${workspace.providerId}`,
      { as: workspace.admin, body: { config: { metadata } } },
    );
    expect(updated.status).toBe(200);
  }

  function expectFlowRefused(posted: Posted) {
    expect(posted.status).toBe(400);
    expect(posted.location).toBeNull();
  }

  test("a link whose provider changed its IdP entity ID after the response was accepted is refused, and links nothing", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const accepted = await acceptedLink(workspace, mia.credentials);
    const other = fakeSamlIdp(
      { acsUrl, entityId: spEntityId },
      "https://other-idp.example.test/saml",
    );
    await changeMetadata(workspace, other.metadata());
    const response = await workspace.app.request(linkPath, {
      headers: {
        cookie: [
          cookieOf(accepted.setCookie, samlLinkCookieName),
          `${sessionCookieName}=${(mia.credentials as { sessionId: string }).sessionId}`,
        ].join("; "),
      },
    });
    expect(response.status).toBe(400);
    const body = Problem.parse(await response.json());
    expect(body.type).toBe("urn:resolay:problem:sso-flow-missing");
    expect(body.detail).toMatch(/issuer changed/);
    expect(await rowCount(workspace, "user_identity")).toBe(0);
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLink",
      outcome: "denied",
      user_id: mia.id,
      detail: { reason: "provider-changed" },
    });
  });

  test("a link whose provider kept its IdP entity ID and rotated its certificate after the response was accepted still links", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const accepted = await acceptedLink(workspace, mia.credentials);
    await changeMetadata(workspace, workspace.idp.metadata(signingKey()));
    const finished = await finishLink(workspace.app, accepted, mia.credentials);
    expect(finished.location).toBe(
      `${publicUrl.origin}/settings/account/security?link=${slug}&result=linked`,
    );
    expect(await identitiesOf(workspace, mia.credentials)).toMatchObject([
      { subject: nora.nameId },
    ]);
  });

  test("an accepted response links once: finishing it again is refused, also after the link was removed, and links nothing", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const accepted = await acceptedLink(workspace, mia.credentials);
    const first = await finishLink(workspace.app, accepted, mia.credentials);
    expect(first.location).toBe(
      `${publicUrl.origin}/settings/account/security?link=${slug}&result=linked`,
    );
    expectFlowRefused(
      await finishLink(workspace.app, accepted, mia.credentials),
    );
    const [identity] = await identitiesOf(workspace, mia.credentials);
    const unlinked = await send(
      workspace.app,
      "DELETE",
      `/api/v1/me/identities/${identity?.id}`,
      { as: mia.credentials },
    );
    expect(unlinked.status).toBe(204);
    expectFlowRefused(
      await finishLink(workspace.app, accepted, mia.credentials),
    );
    expect(await rowCount(workspace, "user_identity")).toBe(0);
  });

  test("an accepted response refused while its provider is disabled stays used after the provider is enabled again", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const accepted = await acceptedLink(workspace, mia.credentials);
    const setEnabled = async (enabled: boolean) => {
      const sent = await send(
        workspace.app,
        "PATCH",
        `/api/v1/admin/identity-providers/${workspace.providerId}`,
        { as: workspace.admin, body: { enabled } },
      );
      expect(sent.status).toBe(200);
    };
    await setEnabled(false);
    const refused = await finishLink(workspace.app, accepted, mia.credentials);
    expect(refused.location).toBe(
      `${publicUrl.origin}/settings/account/security?link=${slug}&result=provider-disabled`,
    );
    await setEnabled(true);
    expectFlowRefused(
      await finishLink(workspace.app, accepted, mia.credentials),
    );
    expect(await rowCount(workspace, "user_identity")).toBe(0);
  });

  test("a link started in one session and finished with a different live session in the browser is refused and links nothing", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const kai = await addUser(workspace, "kai");
    const accepted = await acceptedLink(workspace, mia.credentials);
    const finished = await finishLink(workspace.app, accepted, kai.credentials);
    expectDenied(finished, "session-changed");
    expect(await rowCount(workspace, "user_identity")).toBe(0);
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLink",
      outcome: "denied",
      user_id: mia.id,
      detail: { reason: "session-changed" },
    });
  });

  test("a link finished with another session of the same person is refused, because the link belongs to the session that started it", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const accepted = await acceptedLink(workspace, mia.credentials);
    const second = await send(workspace.app, "POST", "/api/v1/auth/login", {
      body: { email: "mia@example.com", password: memberPassword },
    });
    expect(second.sessionId).not.toBeNull();
    const finished = await finishLink(workspace.app, accepted, {
      kind: "session",
      sessionId: second.sessionId as string,
    });
    expectDenied(finished, "session-changed");
    expect(await rowCount(workspace, "user_identity")).toBe(0);
  });

  test("a link finished without a session, or after the session ended, is refused and links nothing", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const accepted = await acceptedLink(workspace, mia.credentials);
    expectDenied(
      await finishLink(workspace.app, accepted, null),
      "session-changed",
    );
    await send(workspace.app, "POST", "/api/v1/auth/logout", {
      as: mia.credentials,
    });
    expectDenied(
      await finishLink(workspace.app, accepted, mia.credentials),
      "session-changed",
    );
    expect(await rowCount(workspace, "user_identity")).toBe(0);
  });

  test("the link route without an accepted response in this browser answers sso-flow-missing", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const sent = await send(workspace.app, "GET", linkPath, {
      as: mia.credentials,
    });
    expect(sent.status).toBe(400);
    expect(Problem.parse(sent.body).type).toMatch(/sso-flow-missing$/);
  });

  test("the link intent links the identity to the account whose session started it, with only the flow cookie at the ACS", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia", "admin");
    const link = await startLink(workspace.app, mia.credentials);
    expect(link.sent.status).toBe(200);
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({ ...nora, inResponseTo: link.requestId }),
      [link.flowCookie],
    );
    expect(posted.status).toBe(302);
    expect(posted.location).toBe(`${publicUrl.origin}${linkPath}`);
    expect(posted.sessionId).toBeNull();
    expect(posted.setCookie).toMatch(
      new RegExp(
        `${samlLinkCookieName}=[^;]+; Max-Age=60; Path=${linkPath}; HttpOnly; Secure; SameSite=Lax`,
      ),
    );
    expect(await rowCount(workspace, "user_identity")).toBe(0);
    const finished = await finishLink(workspace.app, posted, mia.credentials);
    expect(finished.location).toBe(
      `${publicUrl.origin}/settings/account/security?link=${slug}&result=linked`,
    );
    const listed = await send(workspace.app, "GET", "/api/v1/me/identities", {
      as: mia.credentials,
    });
    expect(IdentityPage.parse(listed.body).data).toMatchObject([
      { subject: "nora@example.com", provider: { slug } },
    ]);
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLink",
      outcome: "success",
      user_id: mia.id,
      detail: { decision: "link-to-caller" },
    });
    const signIn = await signInThroughStart(workspace);
    expect((await me(workspace.app, expectSignedIn(signIn.posted))).id).toBe(
      mia.id,
    );
  });

  test("a link whose starting session has ended is refused as session-changed and links nothing", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const link = await startLink(workspace.app, mia.credentials);
    const loggedOut = await send(workspace.app, "POST", "/api/v1/auth/logout", {
      as: mia.credentials,
    });
    expect(loggedOut.status).toBe(204);
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({ ...nora, inResponseTo: link.requestId }),
      [link.flowCookie],
    );
    expectDenied(posted, "session-changed");
    expect(await rowCount(workspace, "user_identity")).toBe(0);
    expect(await lastAttempt(workspace)).toMatchObject({
      action: "ssoLink",
      outcome: "denied",
      user_id: mia.id,
      detail: { reason: "session-changed" },
    });
  });

  test("a link refused by a response check shows the reason on Security & access and links nothing", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const link = await startLink(workspace.app, mia.credentials);
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({
        ...nora,
        inResponseTo: link.requestId,
        destination: "https://other.example.test/acs",
      }),
      [link.flowCookie],
    );
    expect(posted.location).toBe(
      `${publicUrl.origin}/settings/account/security?link=${slug}&result=response-refused`,
    );
    expect(await rowCount(workspace, "user_identity")).toBe(0);
  });

  test("a response started at the identity provider never completes a pending link", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const link = await startLink(workspace.app, mia.credentials);
    const posted = await postResponse(
      workspace.app,
      workspace.idp.response({ ...nora, inResponseTo: null }),
      [link.flowCookie],
    );
    const signedIn = await me(workspace.app, expectSignedIn(posted));
    expect(signedIn.id).not.toBe(mia.id);
  });

  test("the break-glass admin cannot start a link", async () => {
    const workspace = await workspaceWithSaml();
    const link = await startLink(workspace.app, workspace.admin);
    expect(link.sent.status).toBe(403);
    expect(link.sent.body).toMatchObject({ reason: "password-only" });
    expect(link.flowCookie).toBeNull();
    expect(await rowCount(workspace, "saml_request")).toBe(0);
  });
});

describe("a SAML provider's configuration", () => {
  async function serveMetadata(
    body: () => string | Promise<string>,
    status = 200,
  ) {
    const server = createServer(async (_request, response) => {
      response.writeHead(status, { "content-type": "application/xml" });
      response.end(await body());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    return (server.address() as AddressInfo).port;
  }

  async function create(
    workspace: Workspace,
    body: Record<string, unknown>,
    app: TestApp = workspace.app,
  ) {
    return send(app, "POST", "/api/v1/admin/identity-providers", {
      as: workspace.admin,
      body: {
        preset: "generic-saml",
        slug,
        displayName: "Corp",
        ...body,
      },
    });
  }

  test("SAML metadata accepts a 2048-character source URL, entity ID and sign-on URL, and 100-character attribute names, and refuses the next character with 400", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const entityId = "urn:example:".padEnd(2048, "e");
    const ssoUrl = idp.ssoUrl.padEnd(2048, "s");
    const metadata = idp
      .metadata()
      .replace(idp.entityId, entityId)
      .replace(`Location="${idp.ssoUrl}"`, `Location="${ssoUrl}"`);
    const port = await serveMetadata(() => metadata);
    const metadataUrl = `http://127.0.0.1:${port}/`.padEnd(2048, "m");
    const attributes = {
      email: "a".repeat(100),
      name: "b".repeat(100),
      groups: "c".repeat(100),
    };
    const accepted = await create(workspace, {
      fields: { metadata: metadataUrl },
      attributes,
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect(SamlIdentityProvider.parse(accepted.body).config).toMatchObject({
      idpEntityId: entityId,
      idpSsoUrl: ssoUrl,
      attributes,
    });

    const cases = [
      { fields: { metadata: `${metadataUrl}m` } },
      { fields: { metadata: metadata.replace(entityId, `${entityId}e`) } },
      { fields: { metadata: metadata.replace(ssoUrl, `${ssoUrl}s`) } },
      {
        fields: { metadata },
        attributes: { ...attributes, email: `${attributes.email}a` },
      },
    ];
    for (const [index, body] of cases.entries()) {
      const refused = await create(workspace, {
        ...body,
        slug: `invalid-${index}`,
      });
      expect(refused.status, JSON.stringify(refused.body)).toBe(400);
      expect(refused.body).toMatchObject({
        type: "urn:resolay:problem:validation",
        errors: [
          {
            pointer:
              "attributes" in body ? "/attributes/email" : "/fields/metadata",
          },
        ],
      });
    }
  });

  test("SAML metadata accepts eight signing certificates and a 16 KiB certificate and refuses excess with 400", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const normalCertBytes = Buffer.from(idp.key.certificate, "base64").length;
    const longCommonNameLength =
      Math.floor((12288 - normalCertBytes - 16) / 2) +
      "idp.example.test".length;
    const largest = signingKey("a".repeat(longCommonNameLength));
    const oversized = signingKey("a".repeat(longCommonNameLength + 1));
    expect(largest.certificate).toHaveLength(16 * 1024);
    expect(oversized.certificate.length).toBeGreaterThan(16 * 1024);
    expect(
      SamlSigningCertificate.safeParse("a".repeat(16 * 1024 + 1)).success,
    ).toBe(false);

    const certificates = [
      largest.certificate,
      ...Array<string>(7).fill(idp.key.certificate),
    ];
    const keyDescriptor = (certificate: string) =>
      `<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`;
    const metadata = idp
      .metadata()
      .replace(
        keyDescriptor(idp.key.certificate),
        certificates.map(keyDescriptor).join(""),
      );
    const accepted = await create(workspace, { fields: { metadata } });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect(SamlIdentityProvider.parse(accepted.body).config.idpCerts).toEqual([
      largest.certificate,
      idp.key.certificate,
    ]);
    for (const [index, xml] of [
      metadata.replace(largest.certificate, oversized.certificate),
      metadata.replace(
        "</md:IDPSSODescriptor>",
        `${keyDescriptor(idp.key.certificate)}</md:IDPSSODescriptor>`,
      ),
    ].entries()) {
      const refused = await create(workspace, {
        slug: `invalid-${index}`,
        fields: { metadata: xml },
      });
      expect(refused.status, JSON.stringify(refused.body)).toBe(400);
      expect(refused.body).toMatchObject({
        type: "urn:resolay:problem:validation",
        errors: [{ pointer: "/fields/metadata" }],
      });
    }
  });

  test("SAML provider creation accepts 256 KiB of inline metadata and refuses one more character with 400", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const xml = idp.metadata();
    const padding = "x".repeat(256 * 1024 - xml.length - "<!---->".length);
    expect(
      (
        await create(workspace, {
          fields: { metadata: `${xml}<!--${padding}-->` },
        })
      ).status,
    ).toBe(201);
    const refused = await create(workspace, {
      slug: "over-limit",
      fields: { metadata: `${xml}<!--${padding}x-->` },
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:validation",
      errors: [{ pointer: "/fields/metadata" }],
    });
  });

  test("pasted metadata XML is parsed into the entity ID, certificates, and redirect sign-on URL, with the SP values to register", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const provider = await addSamlProvider(workspace, idp);
    expect(provider).toMatchObject({
      protocol: "saml",
      preset: "generic-saml",
      emailTrust: "never",
      acsUrl,
      metadataUrl: spEntityId,
      config: {
        idpMetadata: { xml: idp.metadata() },
        spEntityId,
        attributes: { email: "email", name: "name", groups: null },
        allowIdpInitiated: true,
        idpEntityId: idp.entityId,
        idpCerts: [idp.key.certificate],
        idpSsoUrl: idp.ssoUrl,
      },
    });
  });

  test("a SAML provider cannot be enabled while the public URL is plain http outside localhost, because the flow cookie is Secure", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const plainHttp = appFor(workspace, {
      publicUrl: new URL("http://resolay.example.test"),
    });
    const asAdmin = (method: string, path: string, body: unknown) =>
      send(plainHttp, method, path, {
        as: workspace.admin,
        origin: "http://resolay.example.test",
        body,
      });
    const provider = {
      preset: "generic-saml",
      slug,
      displayName: "Corp",
      fields: { metadata: idp.metadata() },
    };
    const enabled = await asAdmin(
      "POST",
      "/api/v1/admin/identity-providers",
      provider,
    );
    expect(enabled.status).toBe(400);
    expect(ValidationProblem.parse(enabled.body).errors).toMatchObject([
      {
        pointer: "/enabled",
        detail: expect.stringMatching(/https public URL/),
      },
    ]);
    const disabled = await asAdmin("POST", "/api/v1/admin/identity-providers", {
      ...provider,
      enabled: false,
    });
    expect(disabled.status).toBe(201);
    const { id } = SamlIdentityProvider.parse(disabled.body);
    const turnedOn = await asAdmin(
      "PATCH",
      `/api/v1/admin/identity-providers/${id}`,
      { enabled: true },
    );
    expect(turnedOn.status).toBe(400);
    expect(await rowCount(workspace, "identity_provider WHERE enabled")).toBe(
      0,
    );
  });

  test("a key descriptor with no use, or an empty one, is a signing certificate, and an encryption key is not", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    for (const [index, use] of ["", ' use=""'].entries()) {
      const metadata = idp
        .metadata()
        .replace(
          '<md:KeyDescriptor use="signing">',
          `<md:KeyDescriptor${use}>`,
        );
      expect(metadata).not.toContain('use="signing"');
      const sent = await create(workspace, {
        slug: `unmarked-${index}`,
        fields: { metadata },
      });
      expect(sent.status).toBe(201);
      expect(SamlIdentityProvider.parse(sent.body).config.idpCerts).toEqual([
        idp.key.certificate,
      ]);
    }
    const encryptionOnly = await create(workspace, {
      slug: "encryption-only",
      fields: {
        metadata: idp.metadata().replace('use="signing"', 'use="encryption"'),
      },
    });
    expect(encryptionOnly.status).toBe(422);
  });

  test("a metadata URL is fetched when the provider is saved", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const port = await serveMetadata(() => idp.metadata());
    const url = `http://127.0.0.1:${port}/metadata?download`;
    const sent = await create(workspace, { fields: { metadata: url } });
    expect(sent.status).toBe(201);
    expect(SamlIdentityProvider.parse(sent.body).config).toMatchObject({
      idpMetadata: { url },
      idpCerts: [idp.key.certificate],
    });
  });

  test("a metadata URL on a private address is refused by the outbound address rule, and nothing is stored", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const port = await serveMetadata(() => idp.metadata());
    const closed = appFor(workspace, { egressAllow: parseEgressAllow("") });
    for (const host of ["localhost", "127.0.0.1"]) {
      const sent = await create(
        workspace,
        { fields: { metadata: `http://${host}:${port}/metadata` } },
        closed,
      );
      expect(sent.status).toBe(422);
      expect(Problem.parse(sent.body)).toMatchObject({
        type: expect.stringMatching(/saml-metadata-invalid$/),
        detail: expect.stringMatching(/not an allowed destination/),
      });
    }
    expect(await rowCount(workspace, "identity_provider")).toBe(0);
  });

  test("a metadata URL must be https outside the loopback, and a redirect is not followed", async () => {
    const workspace = await setUpWorkspace();
    const plain = await create(workspace, {
      fields: { metadata: "http://idp.example.test/metadata" },
    });
    expect(plain.status).toBe(422);
    const port = await serveMetadata(() => "", 302);
    const redirected = await create(workspace, {
      fields: { metadata: `http://127.0.0.1:${port}/metadata` },
    });
    expect(redirected.status).toBe(422);
    expect(Problem.parse(redirected.body).detail).toMatch(/answered 302/);
  });

  test("metadata over 256 KB, with a document type, without a signing certificate, or without a redirect sign-on service is refused", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const port = await serveMetadata(
      () => `${idp.metadata()}<!--${"x".repeat(300 * 1024)}-->`,
    );
    const invalid = [
      `http://127.0.0.1:${port}/metadata`,
      `<!DOCTYPE md [<!ENTITY e "x">]>${idp.metadata()}`,
      idp.metadata().replace(/<md:KeyDescriptor.*<\/md:KeyDescriptor>/, ""),
      idp
        .metadata()
        .replace(
          idp.key.certificate,
          Buffer.from("no cert").toString("base64"),
        ),
      idp.metadata().replace(/HTTP-Redirect/, "HTTP-Artifact"),
      "<html>Sign in</html>",
    ];
    for (const metadata of invalid) {
      const sent = await create(workspace, { fields: { metadata } });
      expect(sent.status).toBe(422);
    }
    expect(await rowCount(workspace, "identity_provider")).toBe(0);
  });

  test("emailTrust claim is refused for a SAML provider, on create and on update", async () => {
    const workspace = await workspaceWithSaml();
    const created = await create(workspace, {
      slug: "second",
      fields: { metadata: workspace.idp.metadata() },
      emailTrust: "claim",
    });
    expect(created.status).toBe(400);
    expect(ValidationProblem.parse(created.body).errors).toMatchObject([
      { pointer: "/emailTrust" },
    ]);
    const updated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${workspace.providerId}`,
      { as: workspace.admin, body: { emailTrust: "claim" } },
    );
    expect(updated.status).toBe(400);
  });

  test("a field of the other protocol is refused", async () => {
    const workspace = await workspaceWithSaml();
    const oidcId = await addIdentityProvider(workspace, "oidc");
    const patch = (id: string, config: Record<string, unknown>) =>
      send(workspace.app, "PATCH", `/api/v1/admin/identity-providers/${id}`, {
        as: workspace.admin,
        body: { config },
      });
    expect(
      (await patch(workspace.providerId, { clientId: "client" })).status,
    ).toBe(400);
    expect((await patch(oidcId, { allowIdpInitiated: false })).status).toBe(
      400,
    );
    const samlWithScopes = await create(workspace, {
      slug: "third",
      fields: { metadata: workspace.idp.metadata() },
      scopes: ["openid"],
    });
    expect(samlWithScopes.status).toBe(400);
  });

  test("the attribute mapping and the IdP-initiated switch can be changed", async () => {
    const workspace = await workspaceWithSaml();
    const sent = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${workspace.providerId}`,
      {
        as: workspace.admin,
        body: {
          config: {
            attributes: { email: "urn:oid:0.9.2342.19200300.100.1.3" },
            allowIdpInitiated: false,
          },
        },
      },
    );
    expect(SamlIdentityProvider.parse(sent.body).config).toMatchObject({
      attributes: { email: "urn:oid:0.9.2342.19200300.100.1.3", name: "name" },
      allowIdpInitiated: false,
    });
    const { posted } = await signInThroughStart(workspace, {
      nameId: "u-1",
      nameIdFormat: persistentNameIdFormat,
      attributes: {
        "urn:oid:0.9.2342.19200300.100.1.3": "nora@example.com",
        name: "Nora Quinn",
      },
    });
    expect((await me(workspace.app, expectSignedIn(posted))).email).toBe(
      "nora@example.com",
    );
  });

  test("refreshing the metadata picks up a rotated certificate: the new key is refused before the refresh and accepted after", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    let current = idp.key;
    const port = await serveMetadata(() => idp.metadata(current));
    const created = await create(workspace, {
      fields: { metadata: `http://127.0.0.1:${port}/metadata` },
      jit: { enabled: true, allowedDomains: [] },
    });
    const providerId = SamlIdentityProvider.parse(created.body).id;
    const saml = { ...workspace, idp, providerId };
    const rotated = signingKey();
    current = rotated;

    const early = await signInThroughStart(saml, { signedWith: rotated });
    expectDenied(early.posted, "response-refused");

    const refreshed = await send(
      workspace.app,
      "POST",
      `/api/v1/admin/identity-providers/${providerId}/refresh-metadata`,
      { as: workspace.admin },
    );
    expect(refreshed.status).toBe(200);
    expect(SamlIdentityProvider.parse(refreshed.body).config.idpCerts).toEqual([
      rotated.certificate,
    ]);
    const later = await signInThroughStart(saml, { signedWith: rotated });
    expectSignedIn(later.posted);
    const old = await signInThroughStart(saml, { signedWith: idp.key });
    expectDenied(old.posted, "response-refused");
  });

  test.each([
    {
      name: "a stale SAML metadata refresh cannot replace the certificates committed by a concurrent refresh",
      staleWrite: "refresh",
      newerWrite: "refresh",
    },
    {
      name: "a stale SAML metadata settings save cannot replace the certificates committed by a concurrent refresh",
      staleWrite: "save",
      newerWrite: "refresh",
    },
    {
      name: "a stale SAML settings save that disables the last provider reports saml-metadata-changed before sign-in-lockout",
      staleWrite: "disable",
      newerWrite: "refresh",
    },
    {
      name: "a stale SAML metadata refresh is refused without writes or a success audit entry after a settings save",
      staleWrite: "refresh",
      newerWrite: "save",
    },
  ])("$name", async ({ staleWrite, newerWrite }) => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const rotated = signingKey();
    const staleFetchStarted = Promise.withResolvers<void>();
    const releaseStaleFetch = Promise.withResolvers<void>();
    let holdNextFetch = false;
    let current = idp.key;
    const port = await serveMetadata(async () => {
      const snapshot = idp.metadata(current);
      if (holdNextFetch) {
        holdNextFetch = false;
        staleFetchStarted.resolve();
        await releaseStaleFetch.promise;
      }
      return snapshot;
    });
    const metadata = `http://127.0.0.1:${port}/metadata`;
    const created = await create(workspace, {
      fields: { metadata },
      ...(staleWrite === "disable" && { enabled: true }),
    });
    const { id } = SamlIdentityProvider.parse(created.body);
    if (staleWrite === "disable") {
      await withSessionsThatStay(workspace);
      const off = await send(
        workspace.app,
        "PATCH",
        "/api/v1/admin/auth-policy",
        { as: workspace.admin, body: { passwordSignIn: false } },
      );
      expect(off.status).toBe(200);
    }
    const providerPath = `/api/v1/admin/identity-providers/${id}`;
    const as = workspace.admin;
    const refresh = () =>
      send(workspace.app, "POST", `${providerPath}/refresh-metadata`, { as });
    const save = (change: Record<string, unknown> = {}) =>
      send(workspace.app, "PATCH", providerPath, {
        as,
        body: { config: { metadata }, ...change },
      });
    const storedProvider = async () =>
      (
        await workspace.pool.query(
          "SELECT * FROM identity_provider WHERE id = $1",
          [id],
        )
      ).rows;
    const auditEntries = async () =>
      (
        await workspace.pool.query(
          "SELECT * FROM auth_audit WHERE provider_id = $1 ORDER BY id",
          [id],
        )
      ).rows;

    holdNextFetch = true;
    const stale =
      staleWrite === "refresh"
        ? refresh()
        : save(staleWrite === "disable" ? { enabled: false } : {});
    let committedProvider: Awaited<ReturnType<typeof storedProvider>>;
    let committedAudit: Awaited<ReturnType<typeof auditEntries>>;
    try {
      await Promise.race([
        staleFetchStarted.promise,
        stale.then(({ status }) => {
          throw new Error(
            `Metadata request ended before the fetch with ${status}`,
          );
        }),
      ]);
      current = rotated;
      const newer = newerWrite === "refresh" ? await refresh() : await save();
      expect(newer.status).toBe(200);
      expect(SamlIdentityProvider.parse(newer.body).config.idpCerts).toEqual([
        rotated.certificate,
      ]);
      committedProvider = await storedProvider();
      committedAudit = await auditEntries();
    } finally {
      releaseStaleFetch.resolve();
      await stale;
    }

    const refused = await stale;
    expect(refused.status).toBe(409);
    expect(Problem.parse(refused.body)).toMatchObject({
      type: "urn:resolay:problem:saml-metadata-changed",
      detail: expect.stringMatching(/try again/i),
    });
    const afterRefusal = await storedProvider();
    expect(afterRefusal).toMatchObject([
      { config: { idpCerts: [rotated.certificate] } },
    ]);
    expect(afterRefusal).toEqual(committedProvider);
    expect(await auditEntries()).toEqual(committedAudit);
    if (staleWrite === "disable") {
      const lockout = await save({ enabled: false });
      expect(lockout.status).toBe(409);
      expect(Problem.parse(lockout.body).type).toBe(
        "urn:resolay:problem:sign-in-lockout",
      );
    }
    expect((await refresh()).status).toBe(200);
  });

  test("a metadata refresh that now names another IdP entity ID is refused while identities are linked, and keeps the stored certificates", async () => {
    const workspace = await setUpWorkspace();
    const idp = fakeSamlIdp({ acsUrl, entityId: spEntityId });
    const other = fakeSamlIdp(
      { acsUrl, entityId: spEntityId },
      "https://other-idp.example.test/saml",
    );
    let served = idp;
    const port = await serveMetadata(() => served.metadata());
    const created = await create(workspace, {
      fields: { metadata: `http://127.0.0.1:${port}/metadata` },
      jit: { enabled: true, allowedDomains: [] },
    });
    const providerId = SamlIdentityProvider.parse(created.body).id;
    expectSignedIn(
      (await signInThroughStart({ ...workspace, idp, providerId })).posted,
    );
    served = other;
    const refresh = () =>
      send(
        workspace.app,
        "POST",
        `/api/v1/admin/identity-providers/${providerId}/refresh-metadata`,
        { as: workspace.admin },
      );
    const refused = await refresh();
    expect(refused.status).toBe(409);
    expect(Problem.parse(refused.body).type).toMatch(
      /identity-provider-in-use$/,
    );
    const { rows } = await workspace.pool.query(
      "SELECT config->>'idpEntityId' AS entity, config->'idpCerts' AS certs FROM identity_provider WHERE id = $1",
      [providerId],
    );
    expect(rows).toEqual([
      { entity: idp.entityId, certs: [idp.key.certificate] },
    ]);
    await workspace.pool.query("DELETE FROM user_identity");
    const afterUnlink = await refresh();
    expect(afterUnlink.status).toBe(200);
    expect(SamlIdentityProvider.parse(afterUnlink.body).config).toMatchObject({
      idpEntityId: other.entityId,
      idpCerts: [other.key.certificate],
    });
  });

  test("an update that changes the IdP entity ID is refused while identities are linked", async () => {
    const workspace = await workspaceWithSaml();
    expectSignedIn((await signInThroughStart(workspace)).posted);
    const other = fakeSamlIdp(
      { acsUrl, entityId: spEntityId },
      "https://other-idp.example.test/saml",
    );
    const updated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${workspace.providerId}`,
      { as: workspace.admin, body: { config: { metadata: other.metadata() } } },
    );
    expect(updated.status).toBe(409);
    expect(Problem.parse(updated.body).type).toMatch(
      /identity-provider-in-use$/,
    );
    const sameIdp = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${workspace.providerId}`,
      {
        as: workspace.admin,
        body: { config: { metadata: workspace.idp.metadata(signingKey()) } },
      },
    );
    expect(sameIdp.status).toBe(200);
  });

  test("only an admin refreshes metadata, and only a SAML provider has any", async () => {
    const workspace = await workspaceWithSaml();
    const mia = await addUser(workspace, "mia");
    const path = (id: string) =>
      `/api/v1/admin/identity-providers/${id}/refresh-metadata`;
    const asMember = await send(
      workspace.app,
      "POST",
      path(workspace.providerId),
      { as: mia.credentials },
    );
    expect(asMember.status).toBe(403);
    const oidcId = await addIdentityProvider(workspace, "oidc");
    const oidc = await send(workspace.app, "POST", path(oidcId), {
      as: workspace.admin,
    });
    expect(oidc.status).toBe(400);
    const pasted = await send(
      workspace.app,
      "POST",
      path(workspace.providerId),
      {
        as: workspace.admin,
      },
    );
    expect(pasted.status).toBe(200);
  });

  test("the SP metadata advertises the persistent NameID format and not emailAddress", async () => {
    const workspace = await workspaceWithSaml();
    const response = await workspace.app.request(
      `/api/v1/auth/saml/${slug}/metadata`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/samlmetadata+xml",
    );
    const xml = await response.text();
    expect(xml).toContain(`entityID="${spEntityId}"`);
    expect(xml).toMatch(
      new RegExp(
        `<AssertionConsumerService[^>]*Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"[^>]*Location="${acsUrl}"`,
      ),
    );
    expect(xml).toContain(
      `<NameIDFormat>${persistentNameIdFormat}</NameIDFormat>`,
    );
    expect(xml).not.toContain(emailNameIdFormat);
    expect(xml).toContain('WantAssertionsSigned="true"');
    expect(xml).not.toContain("Signature");
    expect(xml).not.toContain("KeyDescriptor");
  });

  test("each protocol's routes answer not found for a provider of the other, and the instance lists the protocol", async () => {
    const workspace = await workspaceWithSaml();
    await addIdentityProvider(workspace, "oidc");
    const paths = [
      `/api/v1/auth/sso/${slug}/start`,
      "/api/v1/auth/saml/oidc/start",
      "/api/v1/auth/saml/oidc/metadata",
      "/api/v1/auth/saml/unknown/start",
    ];
    for (const path of paths) {
      expect((await workspace.app.request(path)).status).toBe(404);
    }
    const instance = await send(workspace.app, "GET", "/api/v1/instance");
    expect(Instance.parse(instance.body).ssoProviders).toEqual([
      { slug, displayName: "Corp", protocol: "saml" },
      { slug: "oidc", displayName: "oidc", protocol: "oidc" },
    ]);
  });

  test("the break-glass admin still signs in with the password beside a SAML provider", async () => {
    const workspace = await workspaceWithSaml();
    const sent = await send(workspace.app, "POST", "/api/v1/auth/login", {
      body: { email: "root@example.com", password: adminPassword },
    });
    expect(sent.status).toBe(200);
  });
});
