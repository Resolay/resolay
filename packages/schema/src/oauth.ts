import { createRoute, z } from "@hono/zod-openapi";
import { type McpEndpoint, mcpReadOnlyRoute, mcpRoute } from "./mcp.ts";

const formMediaType = "application/x-www-form-urlencoded";

export const OAuthError = z
  .object({
    error: z.enum([
      "invalid_request",
      "invalid_client",
      "unsupported_grant_type",
      "invalid_scope",
    ]),
    error_description: z.string().optional(),
  })
  .openapi("OAuthError");
export type OAuthError = z.infer<typeof OAuthError>;

export const OAuthTokenResponse = z
  .object({
    access_token: z.string().openapi({
      example: "rso_7pQ2wN4cXk9vB3mR8tY1zL5hD6fJ0sA2qE4uW7iO9gH",
    }),
    token_type: z.literal("Bearer"),
    expires_in: z.number().int().openapi({
      description: "Whole seconds until the token expires.",
      example: 2592000,
    }),
    scope: z.string().openapi({
      description: "The granted scopes, separated by spaces.",
      example: "read tasks:write comments:write",
    }),
  })
  .openapi("OAuthTokenResponse");
export type OAuthTokenResponse = z.infer<typeof OAuthTokenResponse>;

const clientFields = {
  client_id: z.string().optional().openapi({
    description: "The agent's client ID, when the client skips HTTP Basic.",
  }),
  client_secret: z.string().optional().openapi({
    description: "The agent's client secret, when the client skips HTTP Basic.",
  }),
};

const clientAuthentication =
  "The agent authenticates with HTTP Basic, `base64(client_id:client_secret)` with each part form-urlencoded, or with the `client_id` and `client_secret` fields, never both. Every answer carries `Cache-Control: no-store` and `Pragma: no-cache`.";

function oauthErrorResponse(description: string) {
  return {
    description,
    content: { "application/json": { schema: OAuthError } },
  };
}

const unauthenticatedClientResponse = oauthErrorResponse(
  '`invalid_client`: no client authentication, an unknown client ID, a wrong secret, or a deactivated agent. The answer carries `WWW-Authenticate: Basic realm="resolay"`.',
);

const throttledClientResponse = oauthErrorResponse(
  "`invalid_client` after too many failed client authentications for this client ID from this address. Retry after the `Retry-After` header.",
);

export const oauthTokenRoute = createRoute({
  method: "post",
  path: "/oauth/token",
  request: {
    body: {
      required: true,
      description: clientAuthentication,
      content: {
        [formMediaType]: {
          schema: z.object({
            grant_type: z.literal("client_credentials"),
            scope: z.string().openapi({
              description:
                "The scopes to grant, separated by spaces or commas. An agent holds at most `read`, `tasks:write`, and `comments:write`. A token for a different set of scopes revokes the agent's earlier tokens.",
              example: "read tasks:write comments:write",
            }),
            ...clientFields,
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description:
        "An access token for the agent, `rso_…`, valid for 30 days. An agent keeps at most 1,000 live tokens, and issuing one more revokes the least recently used.",
      content: { "application/json": { schema: OAuthTokenResponse } },
    },
    400: oauthErrorResponse(
      "`invalid_request` for a body that is not a form, a repeated parameter, both ways of client authentication, or a missing `grant_type` or `scope`. `unsupported_grant_type` for a grant other than `client_credentials`. `invalid_scope` for an unknown scope or one that agents never hold.",
    ),
    401: unauthenticatedClientResponse,
    429: throttledClientResponse,
  },
});

export const oauthRevokeRoute = createRoute({
  method: "post",
  path: "/oauth/revoke",
  request: {
    body: {
      required: true,
      description: clientAuthentication,
      content: {
        [formMediaType]: {
          schema: z.object({
            token: z.string().openapi({
              description: "An access token of the authenticated agent.",
            }),
            token_type_hint: z.string().optional().openapi({
              description: "Ignored.",
            }),
            ...clientFields,
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description:
        "The token is revoked when it is a live access token of the authenticated agent. Any other token, revoked, expired, unknown, or another agent's, changes nothing and gets the same answer.",
    },
    400: oauthErrorResponse(
      "`invalid_request` for a body that is not a form, a repeated parameter, both ways of client authentication, or a missing `token`.",
    ),
    401: unauthenticatedClientResponse,
    429: throttledClientResponse,
  },
});

const OAuthScopeName = z.enum(["read", "write"]);

export const ProtectedResourceMetadata = z
  .object({
    resource: z.url().openapi({ example: "https://resolay.example.com/mcp" }),
    authorization_servers: z.array(z.url()).openapi({
      description:
        "The public URL, the issuer of the tokens this endpoint accepts.",
      example: ["https://resolay.example.com"],
    }),
    scopes_supported: z.array(OAuthScopeName),
    bearer_methods_supported: z.array(z.literal("header")),
  })
  .openapi("ProtectedResourceMetadata");
export type ProtectedResourceMetadata = z.infer<
  typeof ProtectedResourceMetadata
>;

export const AuthorizationServerMetadata = z
  .object({
    issuer: z.url().openapi({ example: "https://resolay.example.com" }),
    authorization_endpoint: z.url(),
    token_endpoint: z.url(),
    revocation_endpoint: z.url(),
    registration_endpoint: z.url().optional().openapi({
      description:
        "Present only when `RESOLAY_OAUTH_CLIENT_REGISTRATION` is `on`.",
    }),
    scopes_supported: z.array(OAuthScopeName),
    response_types_supported: z.array(z.literal("code")),
    response_modes_supported: z.array(z.literal("query")),
    grant_types_supported: z.array(
      z.enum(["authorization_code", "refresh_token", "client_credentials"]),
    ),
    token_endpoint_auth_methods_supported: z.array(
      z.enum(["client_secret_basic", "client_secret_post", "none"]),
    ),
    code_challenge_methods_supported: z.array(z.literal("S256")),
    authorization_response_iss_parameter_supported: z.literal(true),
    client_id_metadata_document_supported: z.literal(true),
  })
  .openapi("AuthorizationServerMetadata");
export type AuthorizationServerMetadata = z.infer<
  typeof AuthorizationServerMetadata
>;

function protectedResourceMetadataRoute(endpoint: McpEndpoint) {
  return createRoute({
    method: "get",
    path: `/.well-known/oauth-protected-resource${endpoint}`,
    description: `The protected resource metadata (RFC 9728) of \`${endpoint}\`. The \`401\` of \`${endpoint}\` names this document in \`resource_metadata\`, and an MCP client reads it to start OAuth sign-in. Not rate limited.`,
    responses: {
      200: {
        description: `The metadata of \`<public url>${endpoint}\`.`,
        content: {
          "application/json": { schema: ProtectedResourceMetadata },
        },
      },
    },
  });
}

export const mcpResourceMetadataRoute = protectedResourceMetadataRoute(
  mcpRoute.path,
);

export const mcpReadOnlyResourceMetadataRoute = protectedResourceMetadataRoute(
  mcpReadOnlyRoute.path,
);

export const authorizationServerMetadataRoute = createRoute({
  method: "get",
  path: "/.well-known/oauth-authorization-server",
  description:
    "The authorization server metadata (RFC 8414) of OAuth sign-in for MCP clients. Not rate limited.",
  responses: {
    200: {
      description: "The metadata, with the public URL as the issuer.",
      content: {
        "application/json": { schema: AuthorizationServerMetadata },
      },
    },
  },
});
