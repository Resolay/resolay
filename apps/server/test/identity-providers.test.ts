import {
  IdentityProvider,
  IdentityProviderPresetList,
  ValidationProblem,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { send } from "./client.ts";
import {
  addIdentityProvider,
  addUser,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

const clientSecret = "very-secret-client-value";

const authentik = {
  preset: "authentik-oidc",
  slug: "authentik",
  displayName: "Authentik",
  fields: {
    baseUrl: "https://auth.example.com/",
    applicationSlug: "resolay",
    clientId: "resolay-client",
    clientSecret,
  },
};

function genericWithIssuer(issuer: string) {
  return {
    preset: "generic-oidc",
    slug: "generic",
    displayName: "Generic",
    fields: { issuer, clientId: "resolay-client", clientSecret },
  };
}

async function createProvider(workspace: Workspace, body: unknown) {
  return send(workspace.app, "POST", "/api/v1/admin/identity-providers", {
    as: workspace.admin,
    body,
  });
}

async function storedConfig(workspace: Workspace): Promise<string> {
  const { rows } = await workspace.pool.query(
    "SELECT config::text AS config FROM identity_provider",
  );
  return rows[0].config;
}

describe("identity provider administration", () => {
  test("admins read the Authentik and Generic OIDC presets as data; members cannot", async () => {
    const workspace = await setUpWorkspace();
    const sent = await send(
      workspace.app,
      "GET",
      "/api/v1/admin/identity-provider-presets",
      { as: workspace.admin },
    );
    expect(sent.status).toBe(200);
    const { data } = IdentityProviderPresetList.parse(sent.body);
    expect(
      data.map((preset) => ({
        id: preset.id,
        fields: preset.fields.map((field) => field.name),
        secrets: preset.fields
          .filter((field) => field.secret)
          .map((field) => field.name),
        emailTrust: preset.defaults.emailTrust,
        groups: preset.defaults.claims.groups,
      })),
    ).toEqual([
      {
        id: "authentik-oidc",
        fields: ["baseUrl", "applicationSlug", "clientId", "clientSecret"],
        secrets: ["clientSecret"],
        emailTrust: "claim",
        groups: null,
      },
      {
        id: "generic-oidc",
        fields: ["issuer", "clientId", "clientSecret"],
        secrets: ["clientSecret"],
        emailTrust: "claim",
        groups: null,
      },
    ]);
    expect(data[0]?.notes).toMatch(/email_verified/);

    const mia = await addUser(workspace, "mia");
    const asMember = await send(
      workspace.app,
      "GET",
      "/api/v1/admin/identity-provider-presets",
      { as: mia.credentials },
    );
    expect(asMember.status).toBe(403);
    const create = await send(
      workspace.app,
      "POST",
      "/api/v1/admin/identity-providers",
      { as: mia.credentials, body: authentik },
    );
    expect(create.status).toBe(403);
  });

  test("the Authentik preset derives the issuer, and the client secret is stored encrypted and never returned", async () => {
    const workspace = await setUpWorkspace();
    const created = await createProvider(workspace, authentik);
    expect(created.status).toBe(201);
    const provider = IdentityProvider.parse(created.body);
    expect(provider).toMatchObject({
      slug: "authentik",
      preset: "authentik-oidc",
      protocol: "oidc",
      enabled: true,
      emailTrust: "claim",
      jit: { enabled: false, allowedDomains: [] },
      redirectUri: "https://resolay.test/api/v1/auth/sso/authentik/callback",
      config: {
        issuer: "https://auth.example.com/application/o/resolay/",
        clientId: "resolay-client",
        scopes: ["openid", "email", "profile"],
        claims: {
          email: "email",
          emailVerified: "email_verified",
          username: "preferred_username",
          groups: null,
        },
      },
    });
    expect(JSON.stringify(created.body)).not.toContain(clientSecret);
    const listed = await send(
      workspace.app,
      "GET",
      "/api/v1/admin/identity-providers",
      { as: workspace.admin },
    );
    expect(JSON.stringify(listed.body)).not.toContain(clientSecret);
    expect(await storedConfig(workspace)).not.toContain(clientSecret);
  });

  test.each([
    { issuer: "http://auth.example.com/", accepted: false },
    { issuer: "http://10.0.0.5/application/o/resolay/", accepted: false },
    { issuer: "https://auth.example.com/?tenant=1", accepted: false },
    { issuer: "ftp://auth.example.com/", accepted: false },
    { issuer: "http://127.0.0.1:9000/", accepted: true },
    { issuer: "http://localhost:9000/realms/main", accepted: true },
    { issuer: "https://auth.example.com/realms/main", accepted: true },
  ])("issuer $issuer is accepted: $accepted", async ({ issuer, accepted }) => {
    const workspace = await setUpWorkspace();
    const created = await createProvider(workspace, genericWithIssuer(issuer));
    if (accepted) {
      expect(created.status).toBe(201);
      return;
    }
    expect(created.status).toBe(400);
    const pointers = ValidationProblem.parse(created.body).errors.map(
      (issue) => issue.pointer,
    );
    expect(new Set(pointers)).toEqual(new Set(["/fields/issuer"]));
  });

  test("an http issuer outside loopback is refused on update too", async () => {
    const workspace = await setUpWorkspace();
    const created = IdentityProvider.parse(
      (await createProvider(workspace, authentik)).body,
    );
    const sent = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${created.id}`,
      {
        as: workspace.admin,
        body: { config: { issuer: "http://auth.example.com/" } },
      },
    );
    expect(sent.status).toBe(400);
    expect(ValidationProblem.parse(sent.body).errors).toMatchObject([
      { pointer: "/config/issuer" },
    ]);
  });

  test("missing and unknown preset fields are refused with pointers into fields", async () => {
    const workspace = await setUpWorkspace();
    const sent = await createProvider(workspace, {
      ...authentik,
      fields: { baseUrl: "https://auth.example.com", issuer: "x" },
    });
    expect(sent.status).toBe(400);
    const pointers = ValidationProblem.parse(sent.body).errors.map(
      (issue) => issue.pointer,
    );
    expect(pointers).toEqual(
      expect.arrayContaining([
        "/fields/applicationSlug",
        "/fields/clientId",
        "/fields/clientSecret",
        "/fields",
      ]),
    );
  });

  test("a second provider with the same slug is refused", async () => {
    const workspace = await setUpWorkspace();
    expect((await createProvider(workspace, authentik)).status).toBe(201);
    const again = await createProvider(workspace, authentik);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({
      type: "urn:resolay:problem:slug-taken",
    });
  });

  test("an update changes settings and re-encrypts a new client secret without returning it", async () => {
    const workspace = await setUpWorkspace();
    const created = IdentityProvider.parse(
      (await createProvider(workspace, authentik)).body,
    );
    const before = await storedConfig(workspace);
    const rotated = "rotated-client-secret-value";
    const sent = await send(
      workspace.app,
      "PATCH",
      `/api/v1/admin/identity-providers/${created.id}`,
      {
        as: workspace.admin,
        body: {
          displayName: "Company login",
          emailTrust: "always",
          jit: { enabled: true, allowedDomains: ["Example.COM"] },
          config: { clientSecret: rotated, claims: { groups: null } },
        },
      },
    );
    expect(sent.status).toBe(200);
    expect(IdentityProvider.parse(sent.body)).toMatchObject({
      displayName: "Company login",
      emailTrust: "always",
      jit: { enabled: true, allowedDomains: ["example.com"] },
      config: {
        issuer: created.config.issuer,
        claims: { email: "email", groups: null },
      },
    });
    expect(JSON.stringify(sent.body)).not.toContain(rotated);
    const after = await storedConfig(workspace);
    expect(after).not.toBe(before);
    expect(after).not.toContain(rotated);
  });

  test("the issuer cannot change while identities are linked to the provider", async () => {
    const workspace = await setUpWorkspace();
    const created = IdentityProvider.parse(
      (await createProvider(workspace, authentik)).body,
    );
    const mia = await addUser(workspace, "mia");
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'idp-mia')",
      [mia.id, created.id],
    );
    const path = `/api/v1/admin/identity-providers/${created.id}`;
    const otherIssuer = "https://other.example.com/application/o/resolay/";
    const update = (config: Record<string, string>) =>
      send(workspace.app, "PATCH", path, {
        as: workspace.admin,
        body: { config },
      });

    const moved = await update({ issuer: otherIssuer });
    expect(moved.status).toBe(409);
    expect(moved.body).toMatchObject({
      type: "urn:resolay:problem:identity-provider-in-use",
    });
    const listed = await send(
      workspace.app,
      "GET",
      "/api/v1/admin/identity-providers",
      { as: workspace.admin },
    );
    expect(listed.body).toMatchObject({
      data: [{ config: { issuer: created.config.issuer } }],
    });

    const kept = await update({
      issuer: created.config.issuer,
      clientId: "rotated-client",
    });
    expect(kept.status).toBe(200);

    await workspace.pool.query("DELETE FROM user_identity");
    const movedLater = await update({ issuer: otherIssuer });
    expect(movedLater.status).toBe(200);
    expect(IdentityProvider.parse(movedLater.body).config.issuer).toBe(
      otherIssuer,
    );
  });

  test("deleting a provider removes it and every identity linked to it", async () => {
    const workspace = await setUpWorkspace();
    const created = IdentityProvider.parse(
      (await createProvider(workspace, authentik)).body,
    );
    const mia = await addUser(workspace, "mia");
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'idp-mia')",
      [mia.id, created.id],
    );
    const path = `/api/v1/admin/identity-providers/${created.id}`;
    const deleted = await send(workspace.app, "DELETE", path, {
      as: workspace.admin,
    });
    expect(deleted.status).toBe(204);
    const { rows } = await workspace.pool.query(
      "SELECT count(*)::int AS n FROM user_identity",
    );
    expect(rows[0].n).toBe(0);
    const again = await send(workspace.app, "DELETE", path, {
      as: workspace.admin,
    });
    expect(again.status).toBe(404);
  });
});

function setLocalLogin(workspace: Workspace, localLogin: "all" | "admins") {
  return send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
    as: workspace.admin,
    body: { localLogin },
  });
}

function setEnabled(workspace: Workspace, id: string, enabled: boolean) {
  return send(
    workspace.app,
    "PATCH",
    `/api/v1/admin/identity-providers/${id}`,
    { as: workspace.admin, body: { enabled } },
  );
}

function deleteProvider(workspace: Workspace, id: string) {
  return send(
    workspace.app,
    "DELETE",
    `/api/v1/admin/identity-providers/${id}`,
    { as: workspace.admin },
  );
}

function expectLockout(
  sent: { status: number; body: unknown },
  detail: string,
): void {
  expect(sent.status).toBe(409);
  expect(sent.body).toMatchObject({
    type: "urn:resolay:problem:sign-in-lockout",
    title: "Members would have no way to sign in",
    detail,
  });
}

const noProviderEnabled =
  "No identity provider is enabled, so members could not sign in. Enable one first.";
const disablesLast =
  "Disabling this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is limited to admins.";
const deletesLast =
  "Deleting this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is limited to admins.";

async function localLoginNow(workspace: Workspace): Promise<unknown> {
  const instance = await send(workspace.app, "GET", "/api/v1/instance");
  return (instance.body as { localLogin: unknown }).localLogin;
}

async function enabledProviderCount(workspace: Workspace): Promise<number> {
  const { rows } = await workspace.pool.query(
    "SELECT count(*)::int AS n FROM identity_provider WHERE enabled",
  );
  return rows[0].n;
}

describe("sign-in lockout", () => {
  test("admins-only password sign-in is refused while no identity provider exists", async () => {
    const workspace = await setUpWorkspace();
    expectLockout(await setLocalLogin(workspace, "admins"), noProviderEnabled);
    expect(await localLoginNow(workspace)).toBe("all");
  });

  test("admins-only password sign-in is refused when the only provider is disabled", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace, "corp", false);
    expectLockout(await setLocalLogin(workspace, "admins"), noProviderEnabled);
    expect(await localLoginNow(workspace)).toBe("all");
  });

  test("admins-only password sign-in is accepted with one enabled provider", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace);
    const sent = await setLocalLogin(workspace, "admins");
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ localLogin: "admins" });
  });

  test("setting admins again when it is already admins is refused once no provider is enabled", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    expect((await setLocalLogin(workspace, "admins")).status).toBe(200);
    await workspace.pool.query(
      "UPDATE identity_provider SET enabled = false WHERE id = $1",
      [id],
    );
    expectLockout(await setLocalLogin(workspace, "admins"), noProviderEnabled);
  });

  test("password sign-in for everyone is always accepted, even with no provider", async () => {
    const workspace = await setUpWorkspace();
    const sent = await setLocalLogin(workspace, "all");
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ localLogin: "all" });
  });

  test("under admins-only, disabling the last enabled provider is refused and it stays enabled", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    await setLocalLogin(workspace, "admins");
    expectLockout(await setEnabled(workspace, id, false), disablesLast);
    expect(await enabledProviderCount(workspace)).toBe(1);
  });

  test("under admins-only, deleting the last enabled provider is refused and it stays", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    await setLocalLogin(workspace, "admins");
    expectLockout(await deleteProvider(workspace, id), deletesLast);
    expect(await enabledProviderCount(workspace)).toBe(1);
  });

  test("under password sign-in for everyone, the last enabled provider can be disabled and deleted", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    expect((await setEnabled(workspace, id, false)).status).toBe(200);
    expect((await setEnabled(workspace, id, true)).status).toBe(200);
    expect((await deleteProvider(workspace, id)).status).toBe(204);
  });

  test("under admins-only, a provider can be disabled or deleted while another enabled provider remains", async () => {
    const workspace = await setUpWorkspace();
    const first = await addIdentityProvider(workspace, "corp");
    const second = await addIdentityProvider(workspace, "other");
    const third = await addIdentityProvider(workspace, "third");
    await setLocalLogin(workspace, "admins");
    expect((await setEnabled(workspace, first, false)).status).toBe(200);
    expect((await deleteProvider(workspace, second)).status).toBe(204);
    expectLockout(await setEnabled(workspace, third, false), disablesLast);
    expect((await deleteProvider(workspace, first)).status).toBe(204);
  });

  test("deleting the last enabled provider under admins-only is refused as sign-in-lockout before the per-person check counts stranded people", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    const mia = await addUser(workspace, "mia");
    await workspace.pool.query(
      "UPDATE app_user SET password_hash = NULL WHERE actor_id = $1",
      [mia.id],
    );
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'idp-mia')",
      [mia.id, id],
    );
    await setLocalLogin(workspace, "admins");
    expectLockout(await deleteProvider(workspace, id), deletesLast);
  });

  test("racing the admins-only policy against disabling the last provider lets exactly one through", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    for (let round = 0; round < 10; round++) {
      await setLocalLogin(workspace, "all");
      await setEnabled(workspace, id, true);
      const [policy, disable] = await Promise.all([
        setLocalLogin(workspace, "admins"),
        setEnabled(workspace, id, false),
      ]);
      expect([policy.status, disable.status].sort()).toEqual([200, 409]);
      const lockedOut =
        (await localLoginNow(workspace)) === "admins" &&
        (await enabledProviderCount(workspace)) === 0;
      expect(lockedOut).toBe(false);
    }
  });

  test("racing the admins-only policy against deleting the last provider lets exactly one through", async () => {
    const workspace = await setUpWorkspace();
    for (let round = 0; round < 10; round++) {
      await setLocalLogin(workspace, "all");
      const id = await addIdentityProvider(workspace, `corp-${round}`);
      const [policy, deleted] = await Promise.all([
        setLocalLogin(workspace, "admins"),
        deleteProvider(workspace, id),
      ]);
      expect([policy.status, deleted.status].sort()).toEqual(
        deleted.status === 204 ? [204, 409] : [200, 409],
      );
      if (deleted.status === 409) {
        await setLocalLogin(workspace, "all");
        expect((await deleteProvider(workspace, id)).status).toBe(204);
      }
    }
  });
});
