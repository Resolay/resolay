import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OAuthRegisteredClient, OAuthTokenResponse } from "@resolay/schema";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";
import type { Page } from "./test.ts";

const fromOneAddress = { [forwardedFor]: ownAddress() };

const callWhoami = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "whoami", arguments: {} },
});

export function callMcp(
  url: string,
  authorization?: string,
): Promise<Response> {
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

export async function testClient(name: string) {
  const callback = await loopbackCallback();
  const client = OAuthRegisteredClient.parse(
    await json(new URL("/oauth/register", serverUrl).href, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [callback.redirectUri],
      }),
    }),
  );
  return {
    clientId: client.client_id,
    async connect(
      signedIn: Page,
      endpoint: "/mcp" | "/mcp/readonly" = "/mcp",
    ): Promise<OAuthTokenResponse> {
      const { verifier, challenge } = pkce();
      await signedIn.goto(
        `/oauth/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: client.client_id,
          redirect_uri: callback.redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          resource: new URL(endpoint, serverUrl).href,
          prompt: "consent",
        })}`,
      );
      await signedIn.getByRole("button", { name: "Approve" }).click();
      await signedIn.waitForURL(
        (url) => `${url.origin}${url.pathname}` === callback.redirectUri,
      );
      const code = new URL(signedIn.url()).searchParams.get("code");
      if (code === null) throw new Error("The approval carries a code");
      return OAuthTokenResponse.parse(
        await json(new URL("/oauth/token", serverUrl).href, {
          headers: form,
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: callback.redirectUri,
            client_id: client.client_id,
            code_verifier: verifier,
          }),
        }),
      );
    },
    close: () => callback.listener.close(),
  };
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
