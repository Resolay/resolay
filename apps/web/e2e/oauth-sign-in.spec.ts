import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AuthorizationServerMetadata,
  Me,
  OAuthRegisteredClient,
  OAuthTokenResponse,
  ProtectedResourceMetadata,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { expect, test } from "./test.ts";

test.use({ viewport: { width: 390, height: 844 } });

const fromOneAddress = { [forwardedFor]: ownAddress() };

const callWhoami = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "whoami", arguments: {} },
});

function callMcp(url: string, authorization?: string): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      ...fromOneAddress,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(authorization === undefined ? {} : { authorization }),
    },
    body: callWhoami,
  });
}

async function json(
  url: string,
  post?: { headers: Record<string, string>; body: string | URLSearchParams },
): Promise<unknown> {
  const response = await fetch(
    url,
    post === undefined
      ? { headers: fromOneAddress }
      : {
          method: "POST",
          headers: { ...fromOneAddress, ...post.headers },
          body: post.body,
        },
  );
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

async function discover(mcpUrl: string) {
  const challenge = await callMcp(mcpUrl);
  expect(challenge.status).toBe(401);
  const [, resourceMetadata] =
    /resource_metadata="([^"]+)"/.exec(
      challenge.headers.get("www-authenticate") ?? "",
    ) ?? [];
  if (resourceMetadata === undefined) {
    throw new Error("The 401 of /mcp names its resource metadata");
  }
  const resource = ProtectedResourceMetadata.parse(
    await json(resourceMetadata),
  );
  const [issuer] = resource.authorization_servers;
  if (issuer === undefined) throw new Error("The resource names its issuer");
  const server = AuthorizationServerMetadata.parse(
    await json(new URL("/.well-known/oauth-authorization-server", issuer).href),
  );
  return { resource: resource.resource, issuer, server };
}

async function loopbackCallback() {
  const { promise: answer, resolve } = Promise.withResolvers<URLSearchParams>();
  const listener = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/callback") resolve(url.searchParams);
    response
      .writeHead(200, { "content-type": "text/plain" })
      .end("The test client got the answer.");
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    answer,
    listener,
  };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

test("a test client that knows only the /mcp URL registers, sends the person to sign in and approve on a consent page that cannot be framed and describes Full access as everything the tools that write do, and calls whoami through /mcp as that person", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const mcpUrl = new URL("/mcp", serverUrl).href;
  const { resource, issuer, server } = await discover(mcpUrl);
  expect(resource).toBe(mcpUrl);
  if (server.registration_endpoint === undefined) {
    throw new Error("The e2e server turns client registration on");
  }

  const callback = await loopbackCallback();
  try {
    const client = OAuthRegisteredClient.parse(
      await json(server.registration_endpoint, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Test client",
          redirect_uris: [callback.redirectUri],
          token_endpoint_auth_method: "none",
        }),
      }),
    );
    const { verifier, challenge } = pkce();
    const state = randomBytes(16).toString("base64url");
    const authorize = new URL(server.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: callback.redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      resource,
      scope: "read write",
    }).toString();

    await page.goto(authorize.href);
    await expect(page).toHaveURL(/\/sign-in\?redirect=/);
    await page.getByLabel("Email").fill(reader.credentials.email);
    await page.getByLabel("Password").fill(reader.credentials.password);
    const consentPage = answered(page, "GET", /^\/oauth\/consent$/);
    await page.getByRole("button", { name: "Sign in" }).click();

    expect((await consentPage).headers()["content-security-policy"]).toContain(
      "frame-ancestors 'none'",
    );
    await expect(
      page.getByRole("heading", { name: "Connect Test client to Resolay" }),
    ).toBeVisible();
    const redirectHost = new URL(callback.redirectUri).host;
    for (const shown of [
      "registered",
      redirectHost,
      reader.user.displayName,
      reader.user.email,
      `This app receives the approval on this device (${redirectHost}). Approve only if you started this connection.`,
    ]) {
      await expect(page.getByText(shown, { exact: true })).toBeVisible();
    }
    await expect(
      page.getByRole("radio", { name: "Full access" }),
    ).toBeChecked();
    await expect(
      page.getByRole("radio", { name: "Full access" }),
    ).toHaveAccessibleDescription(
      "Read what your account can see; create and update tasks and task labels; create, edit, and delete comments; and mark notifications.",
    );
    await expect(
      page.getByRole("radio", { name: "Read only" }),
    ).not.toBeChecked();
    await expectNoHorizontalScroll(page);
    await page.getByRole("button", { name: "Approve" }).click();

    const answer = await callback.answer;
    expect(answer.get("state")).toBe(state);
    expect(answer.get("iss")).toBe(issuer);
    const code = answer.get("code");
    if (code === null) throw new Error("The approval carries a code");

    const tokens = OAuthTokenResponse.parse(
      await json(server.token_endpoint, {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: callback.redirectUri,
          client_id: client.client_id,
          code_verifier: verifier,
          resource,
        }),
      }),
    );
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 86_400,
      scope: "read write",
    });
    expect(tokens.access_token).toMatch(/^rso_/);
    expect(tokens.refresh_token).toMatch(/^rsr_/);

    const whoami = await callMcp(mcpUrl, `Bearer ${tokens.access_token}`);
    expect(whoami.status).toBe(200);
    const { result } = (await whoami.json()) as {
      result: { structuredContent: unknown };
    };
    expect(Me.parse(result.structuredContent)).toMatchObject({
      kind: "human",
      id: reader.user.id,
      displayName: reader.user.displayName,
      scopes: ["read", "tasks:write", "comments:write"],
    });
  } finally {
    callback.listener.close();
  }
});
