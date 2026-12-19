import {
  type ClaimMapping,
  Email,
  type IdentityProviderId,
} from "@resolay/schema";
import * as client from "openid-client";
import { z } from "zod";
import {
  checkedFetch,
  OutboundRequestError,
} from "../../events/checked-request.ts";
import type { EgressAllowList } from "../../events/egress.ts";
import type { OidcProvider } from "./providers.ts";
import type { SsoClaims } from "./resolve.ts";

export const OidcFlow = z.object({
  state: z.string(),
  nonce: z.string(),
  codeVerifier: z.string(),
});
export type OidcFlow = z.infer<typeof OidcFlow>;

export type Failure = { ok: false; error: string };

function failure(error: unknown): Failure {
  const refused =
    error instanceof Error && error.cause instanceof OutboundRequestError
      ? error.cause
      : error;
  return {
    ok: false,
    error: refused instanceof Error ? refused.message : String(refused),
  };
}

export const providerRequestLimits = {
  timeoutMs: 10_000,
  maxResponseBytes: 256 * 1024,
};

type Discovered = { ok: true; configuration: client.Configuration } | Failure;

async function discover(
  provider: OidcProvider,
  clientSecret: string,
  egressAllow: EgressAllowList,
): Promise<Discovered> {
  const issuer = new URL(provider.config.issuer);
  try {
    const configuration = await client.discovery(
      issuer,
      provider.config.clientId,
      clientSecret,
      provider.config.tokenEndpointAuthMethod === "client_secret_basic"
        ? client.ClientSecretBasic(clientSecret)
        : client.ClientSecretPost(clientSecret),
      {
        [client.customFetch]: checkedFetch(egressAllow, providerRequestLimits),
        execute:
          issuer.protocol === "http:" ? [client.allowInsecureRequests] : [],
      },
    );
    return { ok: true, configuration };
  } catch (error) {
    return failure(error);
  }
}

const discoveryLifetimeMs = 10 * 60 * 1000;

export function discoveryCache(egressAllow: EgressAllowList) {
  const entries = new Map<
    IdentityProviderId,
    { inputs: string; expiresAt: number; configuration: client.Configuration }
  >();
  return async (
    provider: OidcProvider,
    clientSecret: string,
  ): Promise<Discovered> => {
    const {
      issuer,
      clientId,
      clientSecret: sealed,
      tokenEndpointAuthMethod,
    } = provider.config;
    const inputs = JSON.stringify([
      issuer,
      clientId,
      sealed,
      tokenEndpointAuthMethod,
    ]);
    const cached = entries.get(provider.id);
    if (cached?.inputs === inputs && cached.expiresAt > Date.now()) {
      return { ok: true, configuration: cached.configuration };
    }
    const discovered = await discover(provider, clientSecret, egressAllow);
    if (discovered.ok) {
      entries.set(provider.id, {
        inputs,
        expiresAt: Date.now() + discoveryLifetimeMs,
        configuration: discovered.configuration,
      });
    }
    return discovered;
  };
}

export async function authorizationRequest(
  configuration: client.Configuration,
  provider: OidcProvider,
  redirectUri: URL,
): Promise<{ url: URL; flow: OidcFlow }> {
  const flow: OidcFlow = {
    state: client.randomState(),
    nonce: client.randomNonce(),
    codeVerifier: client.randomPKCECodeVerifier(),
  };
  const url = client.buildAuthorizationUrl(configuration, {
    redirect_uri: redirectUri.href,
    scope: provider.config.scopes.join(" "),
    response_type: "code",
    code_challenge: await client.calculatePKCECodeChallenge(flow.codeVerifier),
    code_challenge_method: "S256",
    state: flow.state,
    nonce: flow.nonce,
  });
  return { url, flow };
}

export async function claimsOfCallback(
  configuration: client.Configuration,
  provider: OidcProvider,
  currentUrl: URL,
  flow: OidcFlow,
): Promise<{ ok: true; claims: SsoClaims } | Failure> {
  try {
    const tokens = await client.authorizationCodeGrant(
      configuration,
      currentUrl,
      {
        pkceCodeVerifier: flow.codeVerifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      },
    );
    const idToken = tokens.claims();
    if (!idToken) return failure("The token response has no ID token.");
    const mapping = provider.config.claims;
    const missing = mappedClaimNames(mapping).some(
      (name) => !(name in idToken),
    );
    const userinfo = missing
      ? await client.fetchUserInfo(
          configuration,
          tokens.access_token,
          idToken.sub,
        )
      : {};
    return {
      ok: true,
      claims: mapClaims(mapping, idToken.sub, { ...userinfo, ...idToken }),
    };
  } catch (error) {
    return failure(error);
  }
}

function mappedClaimNames(mapping: ClaimMapping): string[] {
  const { groups, ...required } = mapping;
  return [...Object.values(required), ...(groups === null ? [] : [groups])];
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function groupsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((group): group is string => typeof group === "string");
}

export function mapClaims(
  mapping: ClaimMapping,
  subject: string,
  claims: Record<string, unknown>,
): SsoClaims {
  const email = Email.safeParse(claims[mapping.email]);
  const verified = claims[mapping.emailVerified];
  return {
    subject,
    email: email.success ? email.data : null,
    emailVerified: verified === true || verified === "true",
    name: text(claims[mapping.name]),
    username: text(claims[mapping.username]),
    groups: mapping.groups === null ? [] : groupsOf(claims[mapping.groups]),
  };
}
