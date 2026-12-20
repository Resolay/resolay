import {
  type AuthorizationServerMetadata,
  type McpEndpoint,
  oauthRevokeRoute,
  oauthTokenRoute,
  type ProtectedResourceMetadata,
} from "@resolay/schema";

export const authorizePath = "/oauth/authorize";
export const registerPath = "/oauth/register";

const scopesOf: Record<
  McpEndpoint,
  ProtectedResourceMetadata["scopes_supported"]
> = { "/mcp": ["read", "write"], "/mcp/readonly": ["read"] };

export function issuerOf(publicUrl: URL): string {
  return publicUrl.origin;
}

export function resourceOf(publicUrl: URL, endpoint: McpEndpoint): string {
  return new URL(endpoint, publicUrl).href;
}

export function resourceMetadataUrl(
  publicUrl: URL,
  endpoint: McpEndpoint,
): string {
  return new URL(`/.well-known/oauth-protected-resource${endpoint}`, publicUrl)
    .href;
}

export function scopeChallengeOf(endpoint: McpEndpoint): string {
  return scopesOf[endpoint].join(" ");
}

export function protectedResourceMetadata(
  publicUrl: URL,
  endpoint: McpEndpoint,
): ProtectedResourceMetadata {
  return {
    resource: resourceOf(publicUrl, endpoint),
    authorization_servers: [issuerOf(publicUrl)],
    scopes_supported: scopesOf[endpoint],
    bearer_methods_supported: ["header"],
  };
}

export function authorizationServerMetadata(
  publicUrl: URL,
  { clientRegistration }: { clientRegistration: boolean },
): AuthorizationServerMetadata {
  const at = (path: string) => new URL(path, publicUrl).href;
  return {
    issuer: issuerOf(publicUrl),
    authorization_endpoint: at(authorizePath),
    token_endpoint: at(oauthTokenRoute.path),
    revocation_endpoint: at(oauthRevokeRoute.path),
    ...(clientRegistration ? { registration_endpoint: at(registerPath) } : {}),
    scopes_supported: ["read", "write"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: [
      "authorization_code",
      "refresh_token",
      "client_credentials",
    ],
    token_endpoint_auth_methods_supported: [
      "client_secret_basic",
      "client_secret_post",
      "none",
    ],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  };
}
