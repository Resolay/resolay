import {
  type McpEndpoint,
  mcpEndpoints,
  OAuthAccess,
  oauthAuthorizationRequestMaxLength,
} from "@resolay/schema";
import { z } from "zod";
import { open, type SecretKey, seal } from "../../secret-box.ts";
import { sameHash, sha256 } from "../secrets.ts";
import { sessionHashOf } from "../sessions.ts";
import { type Access, accessOn, parseScope } from "./access.ts";
import { type ClientRef, clientRefOf } from "./clients.ts";
import { resourceOf } from "./metadata.ts";

export type AuthorizationRequest = {
  client: ClientRef;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string | null;
  scope: string | null;
  promptConsent: boolean;
};

type GrantRequest = { endpoint: McpEndpoint; access: Access };

const PendingAuthorization = z.object({
  userId: z.string(),
  sessionHash: z.string(),
  clientId: z.string(),
  redirectUri: z.string(),
  codeChallenge: z.string(),
  state: z.string().nullable(),
  endpoint: z.enum(mcpEndpoints),
  access: OAuthAccess,
});

export type PendingAuthorization = z.infer<typeof PendingAuthorization>;

export type SignedIn = Pick<PendingAuthorization, "userId" | "sessionHash">;

export function signedInAs(userId: string, sessionId: string): SignedIn {
  return { userId, sessionHash: sessionHashOf(sessionId) };
}

export function madeIn(
  pending: PendingAuthorization,
  session: SignedIn,
): boolean {
  return (
    pending.userId === session.userId &&
    pending.sessionHash === session.sessionHash
  );
}

const SealedConsent = PendingAuthorization.extend({ expiresAt: z.number() });

export const consentLifetimeMinutes = 10;

const s256Challenge = /^[A-Za-z0-9_-]{43}$/;

const codeVerifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

const parameterNames = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "resource",
  "scope",
  "prompt",
] as const;

type ParameterName = (typeof parameterNames)[number];

export function parseAuthorizationRequest(
  url: URL,
): AuthorizationRequest | null {
  if (
    url.pathname.length + url.search.length >
    oauthAuthorizationRequestMaxLength
  ) {
    return null;
  }
  const values = new Map<ParameterName, string>();
  for (const name of parameterNames) {
    const given = url.searchParams.getAll(name).filter((value) => value !== "");
    if (given.length > 1) return null;
    if (given[0] !== undefined) values.set(name, given[0]);
  }
  const client = clientRefOf(values.get("client_id") ?? "");
  const redirectUri = values.get("redirect_uri");
  const codeChallenge = values.get("code_challenge") ?? "";
  const state = values.get("state") ?? null;
  if (
    values.get("response_type") !== "code" ||
    values.get("code_challenge_method") !== "S256" ||
    !s256Challenge.test(codeChallenge) ||
    client === null ||
    redirectUri === undefined
  ) {
    return null;
  }
  return {
    client,
    redirectUri,
    codeChallenge,
    state,
    resource: values.get("resource") ?? null,
    scope: values.get("scope") ?? null,
    promptConsent: (values.get("prompt") ?? "").split(" ").includes("consent"),
  };
}

export function endpointOfResource(
  publicUrl: URL,
  resource: string | null,
): McpEndpoint | null {
  if (resource === null) return "/mcp";
  return (
    mcpEndpoints.find(
      (endpoint) => resourceOf(publicUrl, endpoint) === resource,
    ) ?? null
  );
}

export function grantRequestOf(
  publicUrl: URL,
  request: Pick<AuthorizationRequest, "resource" | "scope">,
): GrantRequest | "invalid_target" | "invalid_scope" {
  const endpoint = endpointOfResource(publicUrl, request.resource);
  if (endpoint === null) return "invalid_target";
  const asked = request.scope === null ? "full" : parseScope(request.scope);
  if (asked === null) return "invalid_scope";
  return { endpoint, access: accessOn(endpoint, asked) };
}

export function verifiesChallenge(
  verifier: string,
  challenge: string,
): boolean {
  return (
    codeVerifierPattern.test(verifier) &&
    sameHash(
      Buffer.from(sha256(verifier).toString("base64url")),
      Buffer.from(challenge),
    )
  );
}

export function sealConsent(
  key: SecretKey,
  pending: PendingAuthorization,
  now: Date,
): string {
  const expiresAt = now.getTime() + consentLifetimeMinutes * 60 * 1000;
  return seal(key, JSON.stringify({ ...pending, expiresAt })).toString(
    "base64url",
  );
}

export function openConsent(
  key: SecretKey,
  sealed: string,
  now: Date,
): PendingAuthorization | null {
  try {
    const parsed = SealedConsent.safeParse(
      JSON.parse(open(key, Buffer.from(sealed, "base64url"))),
    );
    if (!parsed.success || parsed.data.expiresAt <= now.getTime()) return null;
    const { expiresAt: _, ...pending } = parsed.data;
    return pending;
  } catch {
    return null;
  }
}
