import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AuditEntry,
  ProviderSlug,
  page,
  ssoFlowCookieName,
} from "@resolay/schema";
import { customFetch, enableNonRepudiationChecks } from "openid-client";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
} from "vitest";
import {
  authorizationRequest,
  claimsOfCallback,
  discoveryCache,
  providerRequestLimits,
} from "../src/auth/sso/oidc.ts";
import {
  callbackUrl,
  clientSecretOf,
  enabledWith,
  findProvider,
  type OidcProvider,
} from "../src/auth/sso/providers.ts";
import { database } from "../src/db/client.ts";
import { checkedFetch } from "../src/events/checked-request.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import {
  appFor,
  loopbackAllowed,
  publicUrl,
  secretKey,
  send,
} from "./client.ts";
import { closePool } from "./database.ts";
import {
  type FakeOidcProvider,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import { setUpWorkspace, type Workspace } from "./fixtures.ts";
import { trustLoopbackCertificate } from "./loopback-tls.ts";
import { startReceiver } from "./receiver.ts";

const nothingAllowed = parseEgressAllow(undefined);
const corp = ProviderSlug.parse("corp");
const AuditPage = page(AuditEntry);

let idp: FakeOidcProvider;
beforeAll(async () => {
  idp = await startFakeOidcProvider("resolay");
});
afterAll(() => idp.close());
afterEach(() => {
  idp.discoveryOverrides = {};
  idp.idTokenCarriesProfile = true;
});

async function providerAt(
  workspace: Workspace,
  issuer: string,
): Promise<{ provider: OidcProvider; clientSecret: string }> {
  const created = await send(
    workspace.app,
    "POST",
    "/api/v1/admin/identity-providers",
    {
      as: workspace.admin,
      body: {
        preset: "generic-oidc",
        slug: corp,
        displayName: "Corp",
        fields: {
          issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
      },
    },
  );
  expect(created.status).toBe(201);
  const provider = enabledWith(
    await findProvider(database(workspace.pool), corp),
    "oidc",
  );
  if (!provider) throw new Error("The provider was not stored");
  return { provider, clientSecret: clientSecretOf(provider, secretKey) };
}

async function ssoLoginEntries({ app, admin }: Workspace) {
  const sent = await send(app, "GET", "/api/v1/audit-entries?type=ssoLogin", {
    as: admin,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return AuditPage.parse(sent.body).data;
}

async function startOrigin(
  answer: (path: string) => {
    status: number;
    headers: Record<string, string>;
    body: string;
  },
): Promise<{ origin: string; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    const { status, headers, body } = answer(request.url ?? "");
    response.writeHead(status, headers);
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, requests };
}

describe("identity provider requests follow the outbound address rule", () => {
  test("oidc discovery refuses an issuer on a private address unless RESOLAY_EGRESS_ALLOW lists it", async () => {
    const workspace = await setUpWorkspace();
    const { provider } = await providerAt(workspace, idp.issuer);
    const strict = appFor(workspace, { egressAllow: nothingAllowed });
    const before = idp.discoveryRequests;

    const refused = await strict.request("/api/v1/auth/sso/corp/start");
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({
      type: "urn:resolay:problem:sso-provider-unavailable",
    });
    expect(idp.discoveryRequests).toBe(before);
    expect(await ssoLoginEntries(workspace)).toMatchObject([
      {
        type: "ssoLogin",
        actor: null,
        metadata: {
          outcome: "failure",
          providerId: provider.id,
          error: "egress-blocked",
        },
      },
    ]);

    const allowed = await workspace.app.request("/api/v1/auth/sso/corp/start");
    expect(allowed.status).toBe(302);
    expect(idp.discoveryRequests).toBe(before + 1);
  });

  test("SSO start redirects the browser to an authorization endpoint outside the allow list", async () => {
    const workspace = await setUpWorkspace();
    const receiver = await startReceiver();
    const authorizationEndpoint = new URL(receiver.url);
    authorizationEndpoint.hostname = "localhost";
    idp.discoveryOverrides = {
      authorization_endpoint: authorizationEndpoint.href,
    };
    await providerAt(workspace, idp.issuer);
    const before = idp.discoveryRequests;

    const response = await workspace.app.request("/api/v1/auth/sso/corp/start");

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(
      authorizationEndpoint.href,
    );
    expect(idp.discoveryRequests).toBe(before + 1);
    expect(receiver.received).toHaveLength(0);
  });

  test("an HTTPS issuer advertising an HTTP token endpoint records the library error in the auth audit log", async () => {
    const workspace = await setUpWorkspace();
    const discovery = await startReceiver(trustLoopbackCertificate());
    const token = await startReceiver();
    const issuer = new URL("/", discovery.url).href;
    discovery.respondWith([
      {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          issuer,
          authorization_endpoint: new URL("authorize", issuer).href,
          token_endpoint: token.url,
        }),
      },
    ]);
    const { provider } = await providerAt(workspace, issuer);

    const start = await workspace.app.request("/api/v1/auth/sso/corp/start");
    expect(start.status).toBe(302);
    const authorization = new URL(start.headers.get("location") ?? "");
    const flowCookie = start.headers
      .getSetCookie()
      .find((header) => header.startsWith(`${ssoFlowCookieName}=`))
      ?.split(";")[0];
    const callback = callbackUrl(publicUrl, corp);
    callback.searchParams.set(
      "state",
      authorization.searchParams.get("state") ?? "",
    );
    callback.searchParams.set("code", "test-code");
    const failed = await workspace.app.request(callback.href, {
      headers: { cookie: flowCookie ?? "" },
    });

    expect(await failed.json()).toMatchObject({
      type: "urn:resolay:problem:sso-failed",
    });
    expect(token.received).toHaveLength(0);
    expect(await ssoLoginEntries(workspace)).toMatchObject([
      {
        type: "ssoLogin",
        actor: null,
        metadata: {
          outcome: "failure",
          providerId: provider.id,
          error: "only requests to HTTPS are allowed",
        },
      },
    ]);
  });

  const endpointsNamedByDiscovery = [
    { field: "token_endpoint", path: "/application/o/token/" },
    { field: "jwks_uri", path: "/application/o/resolay/jwks/" },
    { field: "userinfo_endpoint", path: "/application/o/userinfo/" },
  ];
  const refusedOrigins = [
    {
      why: "a private address RESOLAY_EGRESS_ALLOW does not list",
      origin: (port: string) => `http://127.0.0.2:${port}`,
    },
    {
      why: "plain http to a host RESOLAY_EGRESS_ALLOW does not name",
      origin: (port: string) => `http://localhost:${port}`,
    },
  ];
  describe.each(refusedOrigins)("$why", ({ origin }) => {
    test.each(endpointsNamedByDiscovery)(
      "a discovery document cannot send the $field request there",
      async ({ field, path }) => {
        const workspace = await setUpWorkspace();
        const { provider, clientSecret } = await providerAt(
          workspace,
          idp.issuer,
        );
        idp.discoveryOverrides = {
          [field]: `${origin(new URL(idp.origin).port)}${path}`,
        };
        idp.idTokenCarriesProfile = false;
        idp.signInAs({ sub: "idp-nora", email: "nora@example.test" });
        const userinfoBefore = idp.userinfoRequests;

        const discovered = await discoveryCache(loopbackAllowed)(
          provider,
          clientSecret,
        );
        if (!discovered.ok) throw new Error(discovered.error);
        if (field === "jwks_uri") {
          enableNonRepudiationChecks(discovered.configuration);
        }
        const redirectUri = callbackUrl(publicUrl, corp);
        const { url, flow } = await authorizationRequest(
          discovered.configuration,
          provider,
          redirectUri,
        );
        const authorized = await fetch(url, { redirect: "manual" });
        const answer = await claimsOfCallback(
          discovered.configuration,
          provider,
          new URL(authorized.headers.get("location") ?? ""),
          flow,
        );

        expect(answer).toEqual({ ok: false, error: "egress-blocked" });
        expect(idp.userinfoRequests).toBe(userinfoBefore);
      },
    );
  });

  test.each([
    { allow: "", allowed: false },
    { allow: "127.0.0.1", allowed: true },
  ])(
    "an OIDC loopback JWKS fetch obeys RESOLAY_EGRESS_ALLOW='$allow'",
    async ({ allow, allowed }) => {
      const workspace = await setUpWorkspace();
      onTestFinished(() => closePool(workspace.pool));
      const { provider, clientSecret } = await providerAt(
        workspace,
        idp.issuer,
      );
      idp.signInAs({ sub: "idp-nora", email: "nora@example.test" });
      const egressAllow = parseEgressAllow("127.0.0.1");
      const discovered = await discoveryCache(egressAllow)(
        provider,
        clientSecret,
      );
      if (!discovered.ok) throw new Error(discovered.error);
      const { configuration } = discovered;
      const jwksUrl = configuration.serverMetadata().jwks_uri;
      expect(jwksUrl).toBe(`${idp.issuer}jwks/`);
      const configuredFetch = configuration[customFetch];
      if (!configuredFetch)
        throw new Error("The provider has no configured fetch");
      egressAllow.addresses = parseEgressAllow(allow).addresses;
      const tokenFetch = checkedFetch(loopbackAllowed, providerRequestLimits);
      configuration[customFetch] = (url, options) =>
        (url === configuration.serverMetadata().token_endpoint
          ? tokenFetch
          : configuredFetch)(url, options);
      enableNonRepudiationChecks(configuration);

      const { url, flow } = await authorizationRequest(
        configuration,
        provider,
        callbackUrl(publicUrl, corp),
      );
      const authorized = await fetch(url, { redirect: "manual" });
      const callback = new URL(authorized.headers.get("location") ?? "");
      const before = idp.jwksRequests;
      const result = await claimsOfCallback(
        configuration,
        provider,
        callback,
        flow,
      );

      expect(result).toMatchObject(
        allowed
          ? { ok: true, claims: { subject: "idp-nora" } }
          : { ok: false, error: "egress-blocked" },
      );
      expect(idp.jwksRequests - before).toBe(allowed ? 1 : 0);
    },
  );

  test("an identity provider's redirect is not followed", async () => {
    const workspace = await setUpWorkspace();
    const redirecting = await startOrigin(() => ({
      status: 302,
      headers: {
        location: `${idp.issuer}.well-known/openid-configuration`,
      },
      body: "",
    }));
    const { provider, clientSecret } = await providerAt(
      workspace,
      `${redirecting.origin}/`,
    );
    const before = idp.discoveryRequests;

    const discovered = await discoveryCache(loopbackAllowed)(
      provider,
      clientSecret,
    );

    expect(discovered.ok).toBe(false);
    expect(redirecting.requests).toHaveLength(1);
    expect(idp.discoveryRequests).toBe(before);
  });

  test.each([
    {
      rule: "a complete identity provider response of exactly 256 KiB is accepted",
      bytes: 256 * 1024,
      expected: { ok: true },
    },
    {
      rule: "an identity provider response one byte over 256 KiB is refused",
      bytes: 256 * 1024 + 1,
      expected: { ok: false, error: "response-too-large" },
    },
  ])("$rule", async ({ bytes, expected }) => {
    const workspace = await setUpWorkspace();
    const origin = await startOrigin(() => {
      const issuer = `${origin.origin}/`;
      const empty = JSON.stringify({ issuer, padding: "" });
      const padding = "x".repeat(bytes - Buffer.byteLength(empty));
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issuer, padding }),
      };
    });
    const { provider, clientSecret } = await providerAt(
      workspace,
      `${origin.origin}/`,
    );

    const discovered = await discoveryCache(loopbackAllowed)(
      provider,
      clientSecret,
    );

    expect(discovered).toMatchObject(expected);
  });
});
