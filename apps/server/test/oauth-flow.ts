import { createHash, randomBytes } from "node:crypto";
import {
  OAuthRegisteredClient,
  OAuthTokenResponse,
  sessionCookieName,
} from "@resolay/schema";
import { expect } from "vitest";
import {
  type Credentials,
  publicUrl,
  type Sent,
  send,
  sendForm,
  type TestApp,
} from "./client.ts";

export const oauthPolicyPath = "/api/v1/admin/oauth-client-policy";

export async function setDynamicRegistration(
  app: TestApp,
  as: Credentials,
  dynamicRegistration: boolean,
) {
  const sent = await send(app, "PATCH", oauthPolicyPath, {
    as,
    body: { dynamicRegistration },
  });
  expect(sent.status).toBe(200);
}

export const redirectUri = "http://127.0.0.1:33418/callback";

export function cookieOf(as: Credentials): Record<string, string> {
  return as.kind === "session"
    ? { cookie: `${sessionCookieName}=${as.sessionId}` }
    : {};
}

export function register(app: TestApp, fields: Record<string, unknown> = {}) {
  return send(app, "POST", "/oauth/register", {
    body: {
      client_name: "Test client",
      redirect_uris: [redirectUri],
      ...fields,
    },
  });
}

export async function registered(
  app: TestApp,
  method: "none" | "client_secret_basic" | "client_secret_post" = "none",
  fields: Record<string, unknown> = {},
): Promise<OAuthRegisteredClient> {
  const sent = await register(app, {
    token_endpoint_auth_method: method,
    ...fields,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return OAuthRegisteredClient.parse(sent.body);
}

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function authorizeQuery(
  clientId: string,
  challenge: string,
  fields: Record<string, string | null> = {},
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-1",
    ...fields,
  })) {
    if (value !== null) query.set(name, value);
  }
  return query.toString();
}

export function authorize(app: TestApp, as: Credentials, query: string) {
  return app.request(`/oauth/authorize?${query}`, { headers: cookieOf(as) });
}

export function locationOf(response: Response): URL {
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location") ?? "", publicUrl);
}

export function decide(
  app: TestApp,
  as: Credentials,
  fields: Record<string, string>,
  origin: string | null = publicUrl.origin,
) {
  return app.request("/oauth/authorize", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...cookieOf(as),
      ...(origin === null ? {} : { origin }),
    },
    body: new URLSearchParams(fields).toString(),
  });
}

export async function consentRequest(
  app: TestApp,
  as: Credentials,
  clientId: string,
  fields: Record<string, string | null> = {},
) {
  const { verifier, challenge } = pkce();
  const consent = locationOf(
    await authorize(app, as, authorizeQuery(clientId, challenge, fields)),
  );
  expect(consent.pathname).toBe("/oauth/consent");
  return { request: consent.searchParams.get("request") ?? "", verifier };
}

export async function approvedCode(
  app: TestApp,
  as: Credentials,
  clientId: string,
  fields: Record<string, string | null> = {},
  access: "full" | "read" = "full",
) {
  const { request, verifier } = await consentRequest(app, as, clientId, {
    prompt: "consent",
    ...fields,
  });
  const back = locationOf(
    await decide(app, as, { request, decision: "approve", access }),
  );
  return { code: back.searchParams.get("code") ?? "", verifier, back };
}

export function exchange(
  app: TestApp,
  clientId: string,
  code: string,
  verifier: string,
  fields: Record<string, string> = {},
) {
  return sendForm(app, "/oauth/token", {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: clientId,
    ...fields,
  });
}

export function refresh(
  app: TestApp,
  clientId: string,
  refreshToken: string,
  fields: Record<string, string> = {},
) {
  return sendForm(app, "/oauth/token", {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    ...fields,
  });
}

export function issued(sent: Sent) {
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  const answer = OAuthTokenResponse.parse(sent.body);
  return { ...answer, refresh_token: answer.refresh_token ?? "" };
}

export async function signedIn(
  app: TestApp,
  as: Credentials,
  clientId: string,
  fields: Record<string, string | null> = {},
  access: "full" | "read" = "full",
) {
  const { code, verifier } = await approvedCode(
    app,
    as,
    clientId,
    fields,
    access,
  );
  return issued(await exchange(app, clientId, code, verifier));
}
