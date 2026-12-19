import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ProviderSlug } from "@resolay/schema";
import { enableNonRepudiationChecks } from "openid-client";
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
} from "../src/auth/sso/oidc.ts";
import {
  callbackUrl,
  clientSecretOf,
  findProvider,
  type OidcProvider,
} from "../src/auth/sso/providers.ts";
import { database } from "../src/db/client.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import {
  appFor,
  loopbackAllowed,
  publicUrl,
  secretKey,
  send,
} from "./client.ts";
import {
  type FakeOidcProvider,
  startFakeOidcProvider,
} from "./fake-oidc-provider.ts";
import { setUpWorkspace, type Workspace } from "./fixtures.ts";

const nothingAllowed = parseEgressAllow(undefined);
const corp = ProviderSlug.parse("corp");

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
  const provider = await findProvider(database(workspace.pool), corp);
  if (!provider) throw new Error("The provider was not stored");
  return { provider, clientSecret: clientSecretOf(provider, secretKey) };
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
    await providerAt(workspace, idp.issuer);
    const strict = appFor(workspace, { egressAllow: nothingAllowed });
    const before = idp.discoveryRequests;

    const refused = await strict.request("/api/v1/auth/sso/corp/start");
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({
      type: "urn:resolay:problem:sso-provider-unavailable",
    });
    expect(idp.discoveryRequests).toBe(before);
    const { rows } = await workspace.pool.query(
      "SELECT detail->>'error' AS error FROM auth_audit WHERE action = 'sso-login'",
    );
    expect(rows).toEqual([{ error: "egress-blocked" }]);

    const allowed = await workspace.app.request("/api/v1/auth/sso/corp/start");
    expect(allowed.status).toBe(302);
    expect(idp.discoveryRequests).toBe(before + 1);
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

  test("an identity provider response larger than 256 KiB is refused", async () => {
    const workspace = await setUpWorkspace();
    const oversized = await startOrigin(() => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        issuer: `${oversized.origin}/`,
        padding: "x".repeat(256 * 1024),
      }),
    }));
    const { provider, clientSecret } = await providerAt(
      workspace,
      `${oversized.origin}/`,
    );

    const discovered = await discoveryCache(loopbackAllowed)(
      provider,
      clientSecret,
    );

    expect(discovered).toEqual({ ok: false, error: "response-too-large" });
  });

  test("a discovery document within the size limit is read", async () => {
    const workspace = await setUpWorkspace();
    const large = await startOrigin(() => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        issuer: `${large.origin}/`,
        padding: "x".repeat(200 * 1024),
      }),
    }));
    const { provider, clientSecret } = await providerAt(
      workspace,
      `${large.origin}/`,
    );

    const discovered = await discoveryCache(loopbackAllowed)(
      provider,
      clientSecret,
    );

    expect(discovered.ok).toBe(true);
  });
});
