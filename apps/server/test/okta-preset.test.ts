import dns from "node:dns";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { IssuerUrl, OidcIdentityProvider } from "@resolay/schema";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import {
  type OidcPreset,
  oidcEndpointOf,
  presetFieldValues,
  presets,
} from "../src/auth/sso/presets.ts";
import { type Credentials, publicUrl, send } from "./client.ts";
import {
  type FakeOidcProvider,
  type FakeUser,
  startFakeOktaProvider,
} from "./fake-oidc-provider.ts";
import {
  addUser,
  invite,
  memberPassword,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { trustLoopbackCertificate } from "./loopback-tls.ts";
import {
  expectDenied,
  expectLinkResult,
  identitiesOf,
  passwordSession,
  signedInUser,
  ssoRoundTrip,
} from "./sso-round-trip.ts";

const domain = "acme.okta.example.test";

function oidcPreset(id: keyof typeof presets): OidcPreset {
  const preset = presets[id];
  if (preset.protocol !== "oidc") throw new Error(`${id} is not OIDC`);
  return preset;
}

function endpointFromFields(
  preset: OidcPreset,
  fields: Record<string, string>,
) {
  const parsed = presetFieldValues(preset, fields);
  return parsed.valid ? oidcEndpointOf(preset, parsed.values) : parsed;
}

function routeProviderToLoopback(provider: FakeOidcProvider) {
  const { hostname, port } = new URL(provider.listeningOrigin);
  trustLoopbackCertificate();
  const lookup = new Proxy(dns.lookup, {
    apply(target, receiver, [name, ...args]) {
      return Reflect.apply(target, receiver, [
        name === domain ? hostname : name,
        ...args,
      ]);
    },
  });
  const dnsStub = vi.spyOn(dns, "lookup").mockImplementation(lookup);
  syncBuiltinESMExports();
  const request = https.request;
  const requestStub = vi
    .spyOn(https, "request")
    .mockImplementation((url, options, callback) =>
      request(
        url,
        url instanceof URL && url.hostname === domain
          ? { ...options, port, servername: "localhost" }
          : options,
        callback,
      ),
    );
  onTestFinished(() => {
    requestStub.mockRestore();
    dnsStub.mockRestore();
    syncBuiltinESMExports();
  });
}

function oktaIssuer(fields: Record<string, string>) {
  const derived = endpointFromFields(oidcPreset("okta-oidc"), {
    clientId: "resolay-client",
    clientSecret: "client-secret-value",
    ...fields,
  });
  return derived.valid
    ? derived.endpoint.issuer
    : derived.error.issues.map((issue) => ({
        field: issue.path.join("/"),
        message: issue.message,
      }));
}

describe("the Okta preset derives the issuer from the Okta domain and the authorization server ID", () => {
  test.each([
    ["left out", {}],
    ["empty", { authorizationServerId: "" }],
    ["only spaces", { authorizationServerId: "  " }],
  ])(
    "an authorization server ID that is %s means the org authorization server, whose issuer is the domain over https",
    (_, id) => {
      expect(oktaIssuer({ domain, ...id })).toBe(
        "https://acme.okta.example.test",
      );
    },
  );

  test.each([
    ["default", "https://acme.okta.example.test/oauth2/default"],
    [
      "ausExample0123456789",
      "https://acme.okta.example.test/oauth2/ausExample0123456789",
    ],
    [" default ", "https://acme.okta.example.test/oauth2/default"],
  ])(
    "the authorization server ID %j means the custom authorization server at /oauth2/<id>, with its letter case kept",
    (authorizationServerId, issuer) => {
      expect(oktaIssuer({ domain, authorizationServerId })).toBe(issuer);
    },
  );

  test.each([
    ["an https URL", "https://acme.okta.example.test"],
    ["an https URL with a trailing slash", "https://acme.okta.example.test/"],
    ["uppercase letters", "ACME.Okta.Example.Test"],
    ["spaces around it", "  acme.okta.example.test "],
  ])("a domain typed with %s is the same hostname", (_, typed) => {
    expect(
      oktaIssuer({ domain: typed, authorizationServerId: "default" }),
    ).toBe("https://acme.okta.example.test/oauth2/default");
  });

  test.each([
    ["nothing", ""],
    ["plain http", "http://acme.okta.example.test"],
    ["a path", "acme.okta.example.test/oauth2/default"],
    ["a path after https", "https://acme.okta.example.test/app"],
    ["a port", "acme.okta.example.test:8443"],
    ["a query", "acme.okta.example.test?next=1"],
    ["credentials", "admin@acme.okta.example.test"],
    ["a single label", "okta"],
    ["an IP address", "127.0.0.1"],
    ["a space inside", "acme okta.example.test"],
  ])("a domain with %s is refused at the domain field", (_, typed) => {
    expect(oktaIssuer({ domain: typed })).toEqual([
      {
        field: "fields/domain",
        message:
          "Use a hostname such as sso.example.com, or its https URL, with no path and no port.",
      },
    ]);
  });

  test.each([
    ["a slash", "default/v1"],
    ["dots", ".."],
    ["a hyphen", "aus-example"],
    ["a space inside", "aus example"],
    ["a query", "default?x=1"],
    ["101 characters", "a".repeat(101)],
  ])(
    "an authorization server ID with %s is refused at its field",
    (_, authorizationServerId) => {
      expect(oktaIssuer({ domain, authorizationServerId })).toEqual([
        {
          field: "fields/authorizationServerId",
          message: "Use up to 100 letters and digits.",
        },
      ]);
    },
  );

  test("the client ID and client secret stay required", () => {
    expect(
      oktaIssuer({ domain, clientId: "", clientSecret: "" }),
    ).toMatchObject([
      { field: "fields/clientId" },
      { field: "fields/clientSecret" },
    ]);
  });
});

test("field values that pass their own checks but give an issuer that is not a valid URL are refused as a validation error at fields, not thrown", () => {
  const derived = endpointFromFields(
    {
      ...oidcPreset("generic-oidc"),
      fields: [{ name: "host", label: "Host", help: "", kind: "text" }],
      toConfig: ({ host }) => ({
        issuer: IssuerUrl.parse(`https://${host}`),
        clientId: "resolay-client",
        clientSecret: "client-secret-value",
      }),
    },
    { host: "not a host" },
  );
  expect(derived.valid).toBe(false);
  expect(
    derived.valid ? [] : derived.error.issues.map((issue) => issue.path),
  ).toEqual([["fields"]]);
});

const authorizationServers = [
  {
    server: "the org authorization server",
    authorizationServerId: null,
    issuer: "https://acme.okta.example.test",
  },
  {
    server: "the custom authorization server named default",
    authorizationServerId: "default",
    issuer: "https://acme.okta.example.test/oauth2/default",
  },
] as const;

const nora: FakeUser = {
  sub: "okta-nora",
  email: "nora@example.com",
  email_verified: true,
  name: "Nora North",
  preferred_username: "nora@example.com",
};

const trustingTheClaim = { emailTrust: "claim" };

test("the Okta preset sends the secret with HTTP Basic to a provider that only accepts Basic", async () => {
  const workspace = await setUpWorkspace();
  const okta = await startFakeOktaProvider(domain, null, {
    tokenEndpointAuthMethods: ["client_secret_basic"],
  });
  try {
    routeProviderToLoopback(okta);
    const created = await send(
      workspace.app,
      "POST",
      "/api/v1/admin/identity-providers",
      {
        as: workspace.admin,
        body: {
          preset: "okta-oidc",
          slug: "corp",
          displayName: "Corp",
          fields: {
            domain,
            clientId: okta.clientId,
            clientSecret: okta.clientSecret,
          },
          jit: { enabled: true, allowedDomains: [] },
        },
      },
    );
    expect(created.status).toBe(201);
    expect(
      OidcIdentityProvider.parse(created.body).config.tokenEndpointAuthMethod,
    ).toBe("client_secret_basic");
    okta.signInAs(nora);
    const attempt = await ssoRoundTrip(workspace.app, {
      browserFetch: okta.fetch,
    });
    expect((await signedInUser(workspace.app, attempt)).email).toBe(nora.email);
  } finally {
    await okta.close();
  }
});

async function ssoAudit(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    "SELECT action, outcome, detail->>'reason' AS reason, detail->>'decision' AS decision FROM auth_audit WHERE action IN ('ssoLogin', 'ssoLink') ORDER BY at, id",
  );
  return rows;
}

describe.each(authorizationServers)(
  "Okta with $server",
  ({ authorizationServerId, issuer }) => {
    let okta: FakeOidcProvider;
    beforeAll(async () => {
      okta = await startFakeOktaProvider(domain, authorizationServerId);
    });
    beforeEach(() => routeProviderToLoopback(okta));
    afterAll(() => okta.close());

    function roundTrip(
      app: Workspace["app"],
      options?: Parameters<typeof ssoRoundTrip>[1],
    ) {
      return ssoRoundTrip(app, { ...options, browserFetch: okta.fetch });
    }

    const presetsUnderTest = [
      {
        name: "the Okta preset",
        preset: "okta-oidc",
        defaultEmailTrust: "never",
        fields: () => ({
          domain,
          authorizationServerId: authorizationServerId ?? "",
          clientId: okta.clientId,
          clientSecret: okta.clientSecret,
        }),
      },
      {
        name: "Generic OIDC pointed at the same issuer",
        preset: "generic-oidc",
        defaultEmailTrust: "claim",
        fields: () => ({
          issuer: okta.issuer,
          clientId: okta.clientId,
          clientSecret: okta.clientSecret,
        }),
      },
    ] as const;

    describe.each(presetsUnderTest)("single sign-on with $name", (subject) => {
      async function workspaceWithSso(
        settings: Record<string, unknown> = {},
      ): Promise<Workspace & { provider: OidcIdentityProvider }> {
        const workspace = await setUpWorkspace();
        const created = await send(
          workspace.app,
          "POST",
          "/api/v1/admin/identity-providers",
          {
            as: workspace.admin,
            body: {
              preset: subject.preset,
              slug: "corp",
              displayName: "Corp",
              fields: subject.fields(),
              ...settings,
            },
          },
        );
        expect(created.status).toBe(201);
        return {
          ...workspace,
          provider: OidcIdentityProvider.parse(created.body),
        };
      }

      test("the provider is stored with the Okta issuer and the standard scopes and claims, with email trust never by default for the Okta preset and claim for Generic OIDC", async () => {
        const { provider } = await workspaceWithSso();
        expect(provider).toMatchObject({
          protocol: "oidc",
          emailTrust: subject.defaultEmailTrust,
          jit: { enabled: false, allowedDomains: [] },
          redirectUri: `${publicUrl.origin}/api/v1/auth/sso/corp/callback`,
          config: {
            issuer,
            clientId: okta.clientId,
            scopes: ["openid", "email", "profile"],
            claims: {
              email: "email",
              emailVerified: "email_verified",
              name: "name",
              username: "preferred_username",
              groups: null,
            },
          },
        });
      });

      test("a newcomer signs in at the Okta authorization endpoint and JIT creates a member with one linked identity", async () => {
        const workspace = await workspaceWithSso({
          jit: { enabled: true, allowedDomains: [] },
        });
        okta.signInAs(nora);
        const attempt = await roundTrip(workspace.app);
        expect(
          `${attempt.authorizeUrl.origin}${attempt.authorizeUrl.pathname}`,
        ).toBe(
          authorizationServerId === null
            ? "https://acme.okta.example.test/oauth2/v1/authorize"
            : "https://acme.okta.example.test/oauth2/default/v1/authorize",
        );
        expect(attempt.location).toBe(`${publicUrl.origin}/`);
        expect(await signedInUser(workspace.app, attempt)).toMatchObject({
          handle: "nora-example-com",
          displayName: "Nora North",
          email: "nora@example.com",
          role: "member",
        });
        expect(
          await identitiesOf(workspace, attempt.credentials as Credentials),
        ).toMatchObject([
          { subject: "okta-nora", emailAtLink: "nora@example.com" },
        ]);
        expect(await ssoAudit(workspace)).toEqual([
          {
            action: "ssoLogin",
            outcome: "success",
            reason: null,
            decision: "provision",
          },
        ]);
      });

      test("an ID token without profile claims is completed from the Okta userinfo endpoint", async () => {
        const workspace = await workspaceWithSso({
          ...trustingTheClaim,
          jit: { enabled: true, allowedDomains: ["example.com"] },
        });
        okta.signInAs(nora);
        okta.idTokenCarriesProfile = false;
        const before = okta.userinfoRequests;
        try {
          expect(
            await signedInUser(workspace.app, await roundTrip(workspace.app)),
          ).toMatchObject({
            email: "nora@example.com",
            displayName: "Nora North",
          });
          expect(okta.userinfoRequests).toBe(before + 1);
        } finally {
          okta.idTokenCarriesProfile = true;
        }
      });

      test("JIT without a domain list admits a newcomer whose email_verified is false", async () => {
        const workspace = await workspaceWithSso({
          jit: { enabled: true, allowedDomains: [] },
        });
        okta.signInAs({ ...nora, email_verified: false });
        expect(
          await signedInUser(workspace.app, await roundTrip(workspace.app)),
        ).toMatchObject({ email: "nora@example.com", role: "member" });
      });

      test("with email trust claim, JIT with a domain list admits a newcomer only when email_verified is true", async () => {
        const listed = await workspaceWithSso({
          ...trustingTheClaim,
          jit: { enabled: true, allowedDomains: ["example.com"] },
        });
        okta.signInAs({ ...nora, email_verified: false });
        expectDenied(await roundTrip(listed.app), "invite-required");
        okta.signInAs(nora);
        expect(
          await signedInUser(listed.app, await roundTrip(listed.app)),
        ).toMatchObject({ email: "nora@example.com", role: "member" });
        expect(await ssoAudit(listed)).toEqual([
          {
            action: "ssoLogin",
            outcome: "denied",
            reason: "invite-required",
            decision: null,
          },
          {
            action: "ssoLogin",
            outcome: "success",
            reason: null,
            decision: "provision",
          },
        ]);
      });

      test("left at the preset's default email trust, the Okta preset links no existing member by email even when email_verified is true, and Generic OIDC links that member", async () => {
        const workspace = await workspaceWithSso();
        const mia = await addUser(workspace, "mia");
        okta.signInAs({
          sub: "okta-mia",
          email: "mia@example.com",
          email_verified: true,
        });
        const attempt = await roundTrip(workspace.app);
        if (subject.defaultEmailTrust === "never") {
          expectDenied(attempt, "invite-required");
          expect(await identitiesOf(workspace, mia.credentials)).toEqual([]);
        } else {
          expect(await signedInUser(workspace.app, attempt)).toMatchObject({
            id: mia.id,
          });
          expect(await identitiesOf(workspace, mia.credentials)).toMatchObject([
            { subject: "okta-mia", emailAtLink: "mia@example.com" },
          ]);
        }
      });

      test("with email trust always, an existing member is linked by email even when email_verified is false", async () => {
        const workspace = await workspaceWithSso({ emailTrust: "always" });
        const mia = await addUser(workspace, "mia");
        okta.signInAs({
          sub: "okta-mia",
          email: "mia@example.com",
          email_verified: false,
        });
        expect(
          await signedInUser(workspace.app, await roundTrip(workspace.app)),
        ).toMatchObject({ id: mia.id, role: "member" });
        expect(await identitiesOf(workspace, mia.credentials)).toMatchObject([
          { subject: "okta-mia", emailAtLink: "mia@example.com" },
        ]);
      });

      test("with email trust claim, an existing member is linked by email when email_verified is true and refused when it is false", async () => {
        const workspace = await workspaceWithSso(trustingTheClaim);
        const mia = await addUser(workspace, "mia");
        okta.signInAs({
          sub: "okta-mia",
          email: "mia@example.com",
          email_verified: false,
        });
        expectDenied(await roundTrip(workspace.app), "invite-required");
        okta.signInAs({
          sub: "okta-mia",
          email: "mia@example.com",
          email_verified: true,
        });
        const user = await signedInUser(
          workspace.app,
          await roundTrip(workspace.app),
        );
        expect(user).toMatchObject({ id: mia.id, role: "member" });
        expect(await identitiesOf(workspace, mia.credentials)).toMatchObject([
          { subject: "okta-mia", emailAtLink: "mia@example.com" },
        ]);
        expect(await ssoAudit(workspace)).toEqual([
          {
            action: "ssoLogin",
            outcome: "denied",
            reason: "invite-required",
            decision: null,
          },
          {
            action: "ssoLogin",
            outcome: "success",
            reason: null,
            decision: "link-by-email",
          },
        ]);
      });

      test("with email trust claim, an invite is accepted with its role when email_verified is true and refused when it is false", async () => {
        const workspace = await workspaceWithSso(trustingTheClaim);
        await invite(workspace, "ivy@example.com", "admin");
        const ivy = { sub: "okta-ivy", email: "ivy@example.com" };
        okta.signInAs({ ...ivy, email_verified: false });
        expectDenied(await roundTrip(workspace.app), "invite-required");
        okta.signInAs({ ...ivy, email_verified: true });
        expect(
          await signedInUser(workspace.app, await roundTrip(workspace.app)),
        ).toMatchObject({ email: "ivy@example.com", role: "admin" });
      });

      test("with email trust claim, an admin is not linked by email even when email_verified is true, and is told to link from settings", async () => {
        const workspace = await workspaceWithSso(trustingTheClaim);
        await addUser(workspace, "ada", "admin");
        okta.signInAs({
          sub: "okta-ada",
          email: "ada@example.com",
          email_verified: true,
        });
        expectDenied(await roundTrip(workspace.app), "link-from-settings");
        expect(await ssoAudit(workspace)).toEqual([
          {
            action: "ssoLogin",
            outcome: "denied",
            reason: "link-from-settings",
            decision: null,
          },
        ]);
      });

      test.each([true, false])(
        "an admin signed in with a password links an Okta identity from settings when email_verified is %s, and then signs in with it",
        async (emailVerified) => {
          const workspace = await workspaceWithSso();
          const ada = await addUser(workspace, "ada", "admin");
          const adaSession = await passwordSession(
            workspace,
            "ada@example.com",
            memberPassword,
          );
          okta.signInAs({
            sub: "okta-ada",
            email: "ada.personal@elsewhere.example.com",
            email_verified: emailVerified,
          });
          expectLinkResult(
            await roundTrip(workspace.app, { as: adaSession, link: true }),
            "linked",
          );
          expect(await identitiesOf(workspace, adaSession)).toMatchObject([
            { subject: "okta-ada", provider: { slug: "corp" } },
          ]);
          const user = await signedInUser(
            workspace.app,
            await roundTrip(workspace.app),
          );
          expect(user).toMatchObject({ id: ada.id, role: "admin" });
          expect(await ssoAudit(workspace)).toEqual([
            {
              action: "ssoLink",
              outcome: "success",
              reason: null,
              decision: "link-to-caller",
            },
            {
              action: "ssoLogin",
              outcome: "success",
              reason: null,
              decision: "known-identity",
            },
          ]);
        },
      );
    });
  },
);
