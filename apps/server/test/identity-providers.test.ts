import {
  IdentityProviderPresetList,
  OidcIdentityProvider,
  ValidationProblem,
} from "@resolay/schema";
import { describe, expect, onTestFinished, test } from "vitest";
import { parseProviderRow } from "../src/auth/sso/providers.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import { appFor, send } from "./client.ts";
import { closePool } from "./database.ts";
import { stubLookup } from "./dns.ts";
import {
  addIdentityProvider,
  addUser,
  linkOwner,
  passwordSignInNow,
  setUpWorkspace,
  turnPasswordSignInOff,
  type Workspace,
  withSessionsThatStay,
} from "./fixtures.ts";

const clientSecret = "very-secret-client-value";

const authentik = {
  preset: "authentik-oidc",
  slug: "authentik",
  displayName: "Authentik",
  fields: {
    baseUrl: "https://203.0.113.10/",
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

test("a stored OIDC config without a token endpoint auth method reads as client_secret_post", () => {
  const provider = parseProviderRow({
    id: "0e8f2b4c-6f8a-4d7e-9a51-3c2d1b0a9f8e",
    slug: "okta",
    displayName: "Okta",
    enabled: true,
    preset: "okta-oidc",
    protocol: "oidc",
    config: {
      issuer: "https://acme.okta.example.test",
      clientId: "resolay-client",
      clientSecret: "c2VhbGVk",
      scopes: ["openid", "email", "profile"],
      claims: {
        email: "email",
        emailVerified: "email_verified",
        name: "name",
        username: "preferred_username",
        groups: null,
      },
    },
    emailTrust: "never",
    jit: { enabled: false, allowedDomains: [] },
  });
  expect(provider).toMatchObject({
    protocol: "oidc",
    config: { tokenEndpointAuthMethod: "client_secret_post" },
  });
});

describe("identity provider administration", () => {
  test("OIDC provider creation accepts its field limits and refuses each one above its limit with 400", async () => {
    const workspace = await setUpWorkspace();
    onTestFinished(() => closePool(workspace.pool));
    const issuerPrefix = "https://203.0.113.10/";
    const issuer = issuerPrefix.padEnd(2048, "x");
    const domain = [63, 63, 63, 61]
      .map((length) => "a".repeat(length))
      .join(".");
    const scopes = ["openid", ...Array<string>(19).fill("x".repeat(256))];
    const jit = {
      enabled: true,
      allowedDomains: Array<string>(100).fill(domain),
    };
    const fields = {
      issuer,
      clientId: "x".repeat(500),
      clientSecret: "x".repeat(2000),
    };
    const provider = {
      ...genericWithIssuer(issuer),
      slug: "x".repeat(63),
      displayName: "x".repeat(100),
      fields,
      jit,
      scopes,
      claims: { email: "x".repeat(100) },
    };
    const accepted = await createProvider(workspace, provider);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    const invalidBodies = [
      {
        changes: {
          slug: `${provider.slug}x`,
          displayName: `${provider.displayName}x`,
          claims: { email: `${provider.claims.email}x` },
          scopes: [...scopes, "email"],
          jit: {
            ...jit,
            allowedDomains: [...jit.allowedDomains, domain],
          },
        },
        pointers: [
          "/slug",
          "/displayName",
          "/claims/email",
          "/scopes",
          "/jit/allowedDomains",
        ],
      },
      {
        changes: {
          scopes: ["openid", "x".repeat(257)],
          jit: { ...jit, allowedDomains: [`${domain}x`] },
        },
        pointers: ["/scopes/1", "/jit/allowedDomains/0"],
      },
      {
        changes: {
          fields: {
            issuer: `${issuer}x`,
            clientId: `${fields.clientId}x`,
            clientSecret: `${fields.clientSecret}x`,
          },
        },
        pointers: [
          "/fields/issuer",
          "/fields/clientId",
          "/fields/clientSecret",
        ],
      },
    ];
    await Promise.all(
      invalidBodies.map(async ({ changes, pointers }) => {
        const refused = await createProvider(workspace, {
          ...provider,
          ...changes,
        });
        expect(refused.status, JSON.stringify(refused.body)).toBe(400);
        expect(refused.body).toMatchObject({
          type: "urn:resolay:problem:validation",
          errors: expect.arrayContaining(
            pointers.map((pointer) => expect.objectContaining({ pointer })),
          ),
        });
      }),
    );

    const { id } = OidcIdentityProvider.parse(accepted.body);
    const update = (body: unknown) =>
      send(workspace.app, "PATCH", `/api/v1/admin/identity-providers/${id}`, {
        as: workspace.admin,
        body,
      });
    expect(
      (
        await update({
          config: { issuer: issuerPrefix.padEnd(2048, "y") },
          jit,
        })
      ).status,
    ).toBe(200);
    const refused = await update({
      config: { issuer: `${issuer}x` },
      jit: { ...jit, allowedDomains: [`${domain}a`] },
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:validation",
      errors: expect.arrayContaining([
        expect.objectContaining({ pointer: "/config/issuer" }),
        expect.objectContaining({ pointer: "/jit/allowedDomains/0" }),
      ]),
    });
  });

  test("the application preset accepts a 2048-character derived issuer and reports either field one character over its limit", async () => {
    const workspace = await setUpWorkspace();
    onTestFinished(() => closePool(workspace.pool));
    const baseUrl = "https://203.0.113.10/".padEnd(1932, "x");
    const applicationSlug = "a".repeat(100);
    const body = {
      ...authentik,
      fields: { ...authentik.fields, baseUrl, applicationSlug },
    };
    const accepted = await createProvider(workspace, body);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    const issuer = OidcIdentityProvider.parse(accepted.body).config.issuer;
    expect(issuer).toBe(`${baseUrl}/application/o/${applicationSlug}/`);
    expect(issuer).toHaveLength(2048);

    for (const name of ["baseUrl", "applicationSlug"] as const) {
      const refused = await createProvider(workspace, {
        ...body,
        fields: { ...body.fields, [name]: `${body.fields[name]}x` },
      });
      expect(refused.status).toBe(400);
      expect(ValidationProblem.parse(refused.body).errors).toEqual([
        expect.objectContaining({ pointer: `/fields/${name}` }),
      ]);
    }
  });

  test("OIDC presets accept 100-character application slugs and authorization server IDs and refuse 101 with 400", async () => {
    const workspace = await setUpWorkspace();
    onTestFinished(() => closePool(workspace.pool));
    const value = "a".repeat(100);
    const cases = [
      {
        ...authentik,
        fields: { ...authentik.fields, applicationSlug: value },
        field: "applicationSlug",
      },
      {
        preset: "okta-oidc",
        slug: "okta",
        displayName: "OIDC",
        fields: {
          domain: "public.example.test",
          authorizationServerId: value,
          clientId: "id",
          clientSecret,
        },
        field: "authorizationServerId",
      },
    ];
    stubLookup("public.example.test", () => [
      { address: "203.0.113.10", family: 4 },
    ]);
    for (const { field, ...provider } of cases) {
      const create = (value: string) =>
        createProvider(workspace, {
          ...provider,
          fields: { ...provider.fields, [field]: value },
        });
      expect((await create(value)).status).toBe(201);
      const refused = await create(`${value}x`);
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({
        type: "urn:resolay:problem:validation",
        errors: expect.arrayContaining([
          expect.objectContaining({ pointer: `/fields/${field}` }),
        ]),
      });
    }
  });

  test("admins read the Authentik, Okta and Generic OIDC presets as data, each with its fields, optional fields and defaults; members cannot", async () => {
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
        label: preset.label,
        fields: preset.fields.map((field) => field.name),
        secrets: preset.fields
          .filter((field) => field.secret)
          .map((field) => field.name),
        optional: preset.fields
          .filter((field) => !field.required)
          .map((field) => field.name),
        emailTrust: preset.defaults.emailTrust,
        ...(preset.protocol === "saml"
          ? { groups: preset.defaults.attributes.groups }
          : {
              tokenEndpointAuthMethod: preset.defaults.tokenEndpointAuthMethod,
              scopes: preset.defaults.scopes,
              groups: preset.defaults.claims.groups,
            }),
      })),
    ).toEqual([
      {
        id: "authentik-oidc",
        label: "Authentik",
        fields: ["baseUrl", "applicationSlug", "clientId", "clientSecret"],
        secrets: ["clientSecret"],
        optional: [],
        emailTrust: "claim",
        tokenEndpointAuthMethod: "client_secret_post",
        scopes: ["openid", "email", "profile"],
        groups: null,
      },
      {
        id: "okta-oidc",
        label: "Okta",
        fields: ["domain", "authorizationServerId", "clientId", "clientSecret"],
        secrets: ["clientSecret"],
        optional: ["authorizationServerId"],
        emailTrust: "never",
        tokenEndpointAuthMethod: "client_secret_basic",
        scopes: ["openid", "email", "profile"],
        groups: null,
      },
      {
        id: "generic-oidc",
        label: "OpenID Connect",
        fields: ["issuer", "clientId", "clientSecret"],
        secrets: ["clientSecret"],
        optional: [],
        emailTrust: "claim",
        tokenEndpointAuthMethod: "client_secret_post",
        scopes: ["openid", "email", "profile"],
        groups: null,
      },
      {
        id: "generic-saml",
        label: "SAML",
        fields: ["metadata"],
        secrets: [],
        optional: [],
        emailTrust: "never",
        groups: null,
      },
    ]);
    expect(data[0]?.notes).toMatch(/email_verified/);
    expect(data[3]?.notes).toMatch(
      /must sign both the response and the assertion/,
    );
    expect(data[1]?.notes).toMatch(/OIDC - OpenID Connect/);
    expect(data[1]?.notes).toMatch(/API Access Management/);
    expect(data[1]?.notes).toMatch(/email_verified/);
    expect(data[1]?.notes).toMatch(/Email trust starts at never/);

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
    const provider = OidcIdentityProvider.parse(created.body);
    expect(provider).toMatchObject({
      slug: "authentik",
      preset: "authentik-oidc",
      protocol: "oidc",
      enabled: true,
      emailTrust: "claim",
      jit: { enabled: false, allowedDomains: [] },
      redirectUri: "https://resolay.test/api/v1/auth/sso/authentik/callback",
      config: {
        issuer: "https://203.0.113.10/application/o/resolay/",
        clientId: "resolay-client",
        tokenEndpointAuthMethod: "client_secret_post",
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

  test("creating a provider can override the preset's token endpoint auth method", async () => {
    const workspace = await setUpWorkspace();
    const created = await createProvider(workspace, {
      ...authentik,
      tokenEndpointAuthMethod: "client_secret_basic",
    });
    expect(created.status).toBe(201);
    expect(
      OidcIdentityProvider.parse(created.body).config.tokenEndpointAuthMethod,
    ).toBe("client_secret_basic");
  });

  test.each([
    { issuer: "http://auth.example.com/", accepted: false },
    { issuer: "http://10.0.0.5/application/o/resolay/", accepted: false },
    { issuer: "https://203.0.113.10/?tenant=1", accepted: false },
    { issuer: "ftp://auth.example.com/", accepted: false },
    { issuer: "http://127.0.0.1:9000/", accepted: true },
    { issuer: "http://localhost:9000/realms/main", accepted: true },
    { issuer: "https://203.0.113.10/realms/main", accepted: true },
  ])("issuer $issuer is accepted: $accepted", async ({ issuer, accepted }) => {
    const workspace = await setUpWorkspace();
    const loopbackByNameOrAddress = appFor(workspace, {
      egressAllow: parseEgressAllow("127.0.0.1,localhost"),
    });
    const created = await send(
      loopbackByNameOrAddress,
      "POST",
      "/api/v1/admin/identity-providers",
      { as: workspace.admin, body: genericWithIssuer(issuer) },
    );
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
    const created = OidcIdentityProvider.parse(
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

  test("saving an identity provider whose issuer is a private address is refused unless RESOLAY_EGRESS_ALLOW lists it", async () => {
    const workspace = await setUpWorkspace();
    const strict = appFor(workspace, {
      egressAllow: parseEgressAllow(undefined),
    });
    const expectBlocked = (sent: { status: number; body: unknown }) => {
      expect(sent.status).toBe(422);
      expect(sent.body).toMatchObject({
        type: "urn:resolay:problem:egress-blocked",
      });
    };
    for (const issuer of [
      "https://127.0.0.1/realms/main",
      "https://10.0.0.5/realms/main",
      "https://0177.0.0.1/realms/main",
      "https://[::7f00:1]/realms/main",
      "https://[64:ff9b::a00:5]/realms/main",
      "http://127.0.0.1:9000/",
      "http://localhost:9000/",
    ]) {
      expectBlocked(
        await send(strict, "POST", "/api/v1/admin/identity-providers", {
          as: workspace.admin,
          body: genericWithIssuer(issuer),
        }),
      );
    }
    expectBlocked(
      await createProvider(workspace, genericWithIssuer("http://localhost/")),
    );
    const { rows } = await workspace.pool.query(
      "SELECT count(*)::int AS providers FROM identity_provider",
    );
    expect(rows).toEqual([{ providers: 0 }]);

    const created = OidcIdentityProvider.parse(
      (await createProvider(workspace, authentik)).body,
    );
    const update = (body: unknown) =>
      send(strict, "PATCH", `/api/v1/admin/identity-providers/${created.id}`, {
        as: workspace.admin,
        body,
      });
    expectBlocked(
      await update({ config: { issuer: "https://127.0.0.1/realms/other" } }),
    );
    const renamed = await update({ displayName: "Renamed" });
    expect(renamed.status).toBe(200);
    expect(OidcIdentityProvider.parse(renamed.body).config.issuer).toBe(
      created.config.issuer,
    );
  });

  test("missing and unknown preset fields are refused with pointers into fields", async () => {
    const workspace = await setUpWorkspace();
    const sent = await createProvider(workspace, {
      ...authentik,
      fields: { baseUrl: "https://203.0.113.10", issuer: "x" },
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

  test.each([
    [
      "an Okta domain with a port",
      {
        preset: "okta-oidc",
        fields: {
          domain: "acme.okta.example.test:8443",
          authorizationServerId: "default",
          clientId: "resolay-client",
          clientSecret,
        },
      },
      "/fields/domain",
    ],
    [
      "an Okta domain with an invalid encoded label",
      {
        preset: "okta-oidc",
        fields: {
          domain: "xn--a.com",
          authorizationServerId: "default",
          clientId: "resolay-client",
          clientSecret,
        },
      },
      "/fields/domain",
    ],
    [
      "an Okta authorization server ID with a slash",
      {
        preset: "okta-oidc",
        fields: {
          domain: "acme.okta.example.test",
          authorizationServerId: "default/v1",
          clientId: "resolay-client",
          clientSecret,
        },
      },
      "/fields/authorizationServerId",
    ],
    [
      "a Generic OIDC issuer that is not a URL",
      {
        preset: "generic-oidc",
        fields: {
          issuer: "https://not a host",
          clientId: "resolay-client",
          clientSecret,
        },
      },
      "/fields/issuer",
    ],
  ])(
    "%s is refused as a validation error at its field, not answered with a server error",
    async (_, provider, pointer) => {
      const workspace = await setUpWorkspace();
      const sent = await createProvider(workspace, {
        slug: "corp",
        displayName: "Corp",
        ...provider,
      });
      expect(sent.status).toBe(400);
      expect(ValidationProblem.parse(sent.body).errors).toMatchObject([
        { pointer },
      ]);
    },
  );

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
    const created = OidcIdentityProvider.parse(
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
    expect(OidcIdentityProvider.parse(sent.body)).toMatchObject({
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

  test("linked identities prevent issuer changes but allow token endpoint auth method changes", async () => {
    const workspace = await setUpWorkspace();
    const created = OidcIdentityProvider.parse(
      (await createProvider(workspace, authentik)).body,
    );
    const mia = await addUser(workspace, "mia");
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'idp-mia')",
      [mia.id, created.id],
    );
    const path = `/api/v1/admin/identity-providers/${created.id}`;
    const otherIssuer = "https://203.0.113.11/application/o/resolay/";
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
      tokenEndpointAuthMethod: "client_secret_basic",
    });
    expect(kept.status).toBe(200);
    expect(
      OidcIdentityProvider.parse(kept.body).config.tokenEndpointAuthMethod,
    ).toBe("client_secret_basic");

    await workspace.pool.query("DELETE FROM user_identity");
    const movedLater = await update({ issuer: otherIssuer });
    expect(movedLater.status).toBe(200);
    expect(OidcIdentityProvider.parse(movedLater.body).config.issuer).toBe(
      otherIssuer,
    );
  });

  test("deleting a provider removes it and every identity linked to it", async () => {
    const workspace = await setUpWorkspace();
    const created = OidcIdentityProvider.parse(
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

async function setPasswordSignIn(
  workspace: Workspace,
  passwordSignIn: boolean,
) {
  if (!passwordSignIn) await withSessionsThatStay(workspace);
  return sendPasswordSignIn(workspace, passwordSignIn);
}

function sendPasswordSignIn(workspace: Workspace, passwordSignIn: boolean) {
  return send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
    as: workspace.admin,
    body: { passwordSignIn },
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
  "No identity provider is enabled, so with password sign-in off members could not sign in. Enable one first.";
const ownerNotLinked =
  "No active workspace owner has an identity at an enabled identity provider, so with password sign-in off no owner could sign in again without the server's shell. Link an owner's account to an enabled provider first.";
const disablesLast =
  "Disabling this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is off.";
const deletesLast =
  "Deleting this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is off.";

function addProviderWithPasswordSignIn(
  workspace: Workspace,
  { enabled, passwordSignIn }: { enabled: boolean; passwordSignIn: boolean },
) {
  return send(workspace.app, "POST", "/api/v1/admin/identity-providers", {
    as: workspace.admin,
    body: {
      preset: "generic-oidc",
      slug: "corp",
      displayName: "Corp",
      enabled,
      passwordSignIn,
      fields: {
        issuer: "https://203.0.113.12/",
        clientId: "resolay-client",
        clientSecret: "client-secret-value",
      },
    },
  });
}

async function enabledProviderCount(workspace: Workspace): Promise<number> {
  const { rows } = await workspace.pool.query(
    "SELECT count(*)::int AS n FROM identity_provider WHERE enabled",
  );
  return rows[0].n;
}

async function sessionCount(workspace: Workspace): Promise<number> {
  const { rows } = await workspace.pool.query(
    "SELECT count(*)::int AS n FROM web_session",
  );
  return rows[0].n;
}

describe("sign-in lockout", () => {
  test("turning password sign-in off is refused while no identity provider exists", async () => {
    const workspace = await setUpWorkspace();
    expectLockout(await setPasswordSignIn(workspace, false), noProviderEnabled);
    expect(await passwordSignInNow(workspace)).toBe(true);
  });

  test("turning password sign-in off is refused when the only provider is disabled", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace, "corp", false);
    expectLockout(await setPasswordSignIn(workspace, false), noProviderEnabled);
    expect(await passwordSignInNow(workspace)).toBe(true);
  });

  test("turning password sign-in off is accepted with an enabled provider that an owner has an identity at", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace);
    const sent = await setPasswordSignIn(workspace, false);
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ passwordSignIn: false });
  });

  test("adding the first provider with password sign-in off is refused because no owner has an identity yet, and neither the provider nor the switch changes", async () => {
    const workspace = await setUpWorkspace();
    expectLockout(
      await addProviderWithPasswordSignIn(workspace, {
        enabled: true,
        passwordSignIn: false,
      }),
      ownerNotLinked,
    );
    expect(await passwordSignInNow(workspace)).toBe(true);
    expect(await enabledProviderCount(workspace)).toBe(0);
    expect(await sessionCount(workspace)).toBe(1);
  });

  test("adding a second provider with password sign-in off applies both in one step for an owner linked to the first, ends the password sessions, and is audited as both", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace, "first");
    await linkOwner(workspace);
    const sent = await addProviderWithPasswordSignIn(workspace, {
      enabled: true,
      passwordSignIn: false,
    });
    expect(sent.status).toBe(201);
    expect(sent.body).not.toHaveProperty("sessionsEnded");
    expect(await sessionCount(workspace)).toBe(0);
    const { rows } = await workspace.pool.query(
      "SELECT action, detail FROM auth_audit WHERE action = 'setPolicy' OR detail->>'slug' = 'corp' ORDER BY id",
    );
    expect(rows).toEqual([
      {
        action: "identityProviderChange",
        detail: { change: "create", slug: "corp" },
      },
      {
        action: "setPolicy",
        detail: { passwordSignIn: false, sessionsEnded: 1 },
      },
    ]);
    const { rows: stored } = await workspace.pool.query(
      "SELECT settings->'passwordSignIn' AS on FROM workspace",
    );
    expect(stored).toEqual([{ on: false }]);
  });

  test("adding a provider with password sign-in off while it is already off asks for no linked owner and ends no session", async () => {
    const workspace = await setUpWorkspace();
    await turnPasswordSignInOff(workspace);
    await workspace.pool.query("DELETE FROM user_identity");
    await workspace.pool.query(
      "UPDATE web_session SET opened_with = 'password'",
    );
    const sent = await addProviderWithPasswordSignIn(workspace, {
      enabled: true,
      passwordSignIn: false,
    });
    expect(sent.status).toBe(201);
    expect(await sessionCount(workspace)).toBe(1);
  });

  test("adding a disabled provider with password sign-in off is refused, and neither the provider nor the switch changes", async () => {
    const workspace = await setUpWorkspace();
    expectLockout(
      await addProviderWithPasswordSignIn(workspace, {
        enabled: false,
        passwordSignIn: false,
      }),
      noProviderEnabled,
    );
    expect(await passwordSignInNow(workspace)).toBe(true);
    const { rows } = await workspace.pool.query(
      "SELECT count(*)::int AS n FROM identity_provider",
    );
    expect(rows[0].n).toBe(0);
  });

  test("adding a provider with password sign-in on turns a switch that is off back on", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace, "first");
    await setPasswordSignIn(workspace, false);
    const sent = await addProviderWithPasswordSignIn(workspace, {
      enabled: false,
      passwordSignIn: true,
    });
    expect(sent.status).toBe(201);
    expect(await passwordSignInNow(workspace)).toBe(true);
  });

  test("adding a provider without passwordSignIn leaves the switch as it is", async () => {
    const workspace = await setUpWorkspace();
    await addIdentityProvider(workspace);
    await setPasswordSignIn(workspace, false);
    await addIdentityProvider(workspace, "other", false);
    expect(await passwordSignInNow(workspace)).toBe(false);
  });

  test("turning password sign-in off again is refused once no provider is enabled", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    expect((await setPasswordSignIn(workspace, false)).status).toBe(200);
    await workspace.pool.query(
      "UPDATE identity_provider SET enabled = false WHERE id = $1",
      [id],
    );
    expectLockout(await setPasswordSignIn(workspace, false), noProviderEnabled);
  });

  test("turning password sign-in on is always accepted, even with no provider", async () => {
    const workspace = await setUpWorkspace();
    const sent = await setPasswordSignIn(workspace, true);
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({ passwordSignIn: true, sessionsEnded: 0 });
  });

  test("while password sign-in is off, disabling the last enabled provider is refused and it stays enabled", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    await setPasswordSignIn(workspace, false);
    expectLockout(await setEnabled(workspace, id, false), disablesLast);
    expect(await enabledProviderCount(workspace)).toBe(1);
  });

  test("while password sign-in is off, deleting the last enabled provider is refused and it stays", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    await setPasswordSignIn(workspace, false);
    expectLockout(await deleteProvider(workspace, id), deletesLast);
    expect(await enabledProviderCount(workspace)).toBe(1);
  });

  test("while password sign-in is on, the last enabled provider can be disabled and deleted", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    expect((await setEnabled(workspace, id, false)).status).toBe(200);
    expect((await setEnabled(workspace, id, true)).status).toBe(200);
    expect((await deleteProvider(workspace, id)).status).toBe(204);
  });

  test("while password sign-in is off, a provider can be disabled or deleted while another enabled provider remains", async () => {
    const workspace = await setUpWorkspace();
    const first = await addIdentityProvider(workspace, "corp");
    const second = await addIdentityProvider(workspace, "other");
    const third = await addIdentityProvider(workspace, "third");
    await setPasswordSignIn(workspace, false);
    expect((await setEnabled(workspace, first, false)).status).toBe(200);
    expect((await deleteProvider(workspace, second)).status).toBe(204);
    expectLockout(await setEnabled(workspace, third, false), disablesLast);
    expect((await deleteProvider(workspace, first)).status).toBe(204);
  });

  test("deleting the last enabled provider while password sign-in is off is refused as sign-in-lockout before the per-person check counts stranded people", async () => {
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
    await setPasswordSignIn(workspace, false);
    expectLockout(await deleteProvider(workspace, id), deletesLast);
  });

  test("while password sign-in is off, deleting a provider that holds someone's last way to sign in is refused for any case of its ID, and nothing is deleted", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace, "corp");
    await addIdentityProvider(workspace, "other");
    const mia = await addUser(workspace, "mia");
    await workspace.pool.query(
      "UPDATE app_user SET password_hash = NULL WHERE actor_id = $1",
      [mia.id],
    );
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'idp-mia')",
      [mia.id, id],
    );
    await setPasswordSignIn(workspace, false);
    for (const sentId of [id, id.toUpperCase()]) {
      const sent = await deleteProvider(workspace, sentId);
      expect([sentId, sent.status, sent.body]).toMatchObject([
        sentId,
        409,
        {
          type: "urn:resolay:problem:identity-provider-in-use",
          detail:
            "Deleting this provider would leave 1 person with no way to sign in.",
        },
      ]);
      expect(await enabledProviderCount(workspace)).toBe(2);
      const { rows } = await workspace.pool.query(
        "SELECT user_id, provider_id FROM user_identity WHERE subject = 'idp-mia'",
      );
      expect(rows).toEqual([{ user_id: mia.id, provider_id: id }]);
    }
  });

  test("racing password sign-in off against disabling the last provider lets exactly one through", async () => {
    const workspace = await setUpWorkspace();
    const id = await addIdentityProvider(workspace);
    for (let round = 0; round < 10; round++) {
      await setPasswordSignIn(workspace, true);
      await setEnabled(workspace, id, true);
      await withSessionsThatStay(workspace);
      const [policy, disable] = await Promise.all([
        sendPasswordSignIn(workspace, false),
        setEnabled(workspace, id, false),
      ]);
      expect([policy.status, disable.status].sort()).toEqual([200, 409]);
      const lockedOut =
        (await passwordSignInNow(workspace)) === false &&
        (await enabledProviderCount(workspace)) === 0;
      expect(lockedOut).toBe(false);
    }
  });

  test("racing password sign-in off against deleting the last provider lets exactly one through", async () => {
    const workspace = await setUpWorkspace();
    for (let round = 0; round < 10; round++) {
      await setPasswordSignIn(workspace, true);
      const id = await addIdentityProvider(workspace, `corp-${round}`);
      await withSessionsThatStay(workspace);
      const [policy, deleted] = await Promise.all([
        sendPasswordSignIn(workspace, false),
        deleteProvider(workspace, id),
      ]);
      expect([policy.status, deleted.status].sort()).toEqual(
        deleted.status === 204 ? [204, 409] : [200, 409],
      );
      if (deleted.status === 409) {
        await setPasswordSignIn(workspace, true);
        expect((await deleteProvider(workspace, id)).status).toBe(204);
      }
    }
  });
});
