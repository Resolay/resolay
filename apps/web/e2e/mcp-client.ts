import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { forwardedFor, ownAddress } from "./instance.ts";

export const fromOneAddress = { [forwardedFor]: ownAddress() };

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
