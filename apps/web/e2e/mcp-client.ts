import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OAuthRegisteredClient, OAuthTokenResponse } from "@resolay/schema";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";
import { expect, type Page } from "./test.ts";

const fromOneAddress = { [forwardedFor]: ownAddress() };

export function callMcp(
  url: string,
  authorization?: string,
  tool: { name: string; arguments: Record<string, unknown> } = {
    name: "whoami",
    arguments: {},
  },
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      ...fromOneAddress,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(authorization === undefined ? {} : { authorization }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: tool,
    }),
  });
}

export async function json(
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

export async function loopbackCallback() {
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

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

const form = { "content-type": "application/x-www-form-urlencoded" };

export function clientAuthorization(
  clientId: string,
  redirectUri: string,
  challenge: string,
  endpoint: "/mcp" | "/mcp/readonly" = "/mcp",
  baseUrl = serverUrl,
) {
  const url = new URL("/oauth/authorize", baseUrl);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: new URL(endpoint, baseUrl).href,
  }).toString();
  return url;
}

export async function chooseFullAccess(page: Page, agentHandle?: string) {
  const access = page.getByRole("group", { name: "Access", exact: true });
  await expect(access).toBeVisible();
  const connectAs = page.getByRole("group", { name: "Connect as" });
  if (agentHandle !== undefined || (await connectAs.isVisible())) {
    await connectAs
      .getByRole("radio", {
        name: agentHandle === undefined ? "Yourself" : `@${agentHandle} Agent`,
      })
      .check();
  }
  const full = access.getByRole("radio", { name: "Full access" });
  if (await full.isVisible()) await full.check();
}

export async function connectOAuthClient(
  page: Page,
  clientId: string,
  redirectUri: string,
  endpoint: "/mcp" | "/mcp/readonly" = "/mcp",
  baseUrl = serverUrl,
  choose: () => Promise<void> = () => chooseFullAccess(page),
): Promise<OAuthTokenResponse> {
  const { verifier, challenge } = pkce();
  await page.goto(
    clientAuthorization(clientId, redirectUri, challenge, endpoint, baseUrl)
      .href,
  );
  await choose();
  const [callback] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().isNavigationRequest() &&
        `${url.origin}${url.pathname}` === redirectUri
      );
    }),
    page.getByRole("button", { name: "Approve" }).click(),
  ]);
  const code = new URL(callback.url()).searchParams.get("code");
  if (code === null) throw new Error("The approval carries a code");
  return OAuthTokenResponse.parse(
    await json(new URL("/oauth/token", baseUrl).href, {
      headers: form,
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }),
    }),
  );
}

export async function testClient(name: string, baseUrl = serverUrl) {
  const callback = await loopbackCallback();
  try {
    const client = OAuthRegisteredClient.parse(
      await json(new URL("/oauth/register", baseUrl).href, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: name,
          redirect_uris: [callback.redirectUri],
        }),
      }),
    );
    return {
      clientId: client.client_id,
      redirectUri: callback.redirectUri,
      connect: (
        page: Page,
        endpoint: "/mcp" | "/mcp/readonly" = "/mcp",
        choose?: () => Promise<void>,
      ) =>
        connectOAuthClient(
          page,
          client.client_id,
          callback.redirectUri,
          endpoint,
          baseUrl,
          choose,
        ),
      close: () => callback.listener.close(),
    };
  } catch (error) {
    callback.listener.close();
    throw error;
  }
}
export function refreshWith(
  clientId: string,
  refreshToken: string,
): Promise<Response> {
  return fetch(new URL("/oauth/token", serverUrl), {
    method: "POST",
    headers: { ...fromOneAddress, ...form },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  });
}
