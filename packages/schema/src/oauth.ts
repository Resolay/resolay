import { createRoute, z } from "@hono/zod-openapi";

import { retryAfterHeader, validationResponse } from "./problem.ts";

export const oauthFormMaxFields = 32;
export const oauthFormFieldNameMaxLength = 128;
export const oauthFormFieldValueMaxLength = 4096;
export const oauthScopeMaxItems = 32;
export const oauthScopeMaxLength = 128;

const FormValue = z.string().max(oauthFormFieldValueMaxLength);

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
    access_token: FormValue.openapi({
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
  client_id: FormValue.optional().openapi({
    description: "The agent's client ID, when the client skips HTTP Basic.",
  }),
  client_secret: FormValue.optional().openapi({
    description: "The agent's client secret, when the client skips HTTP Basic.",
  }),
};

const clientAuthentication = `The agent authenticates with HTTP Basic, \`base64(client_id:client_secret)\` with each part form-urlencoded, or with the \`client_id\` and \`client_secret\` fields, never both. Every answer carries \`Cache-Control: no-store\` and \`Pragma: no-cache\`. The form accepts up to ${oauthFormMaxFields} parameters, with names up to ${oauthFormFieldNameMaxLength} characters and values up to ${oauthFormFieldValueMaxLength} characters.`;

function oauthErrorResponse(description: string) {
  return {
    description,
    content: { "application/json": { schema: OAuthError } },
  };
}

function invalidFormResponse(description: string) {
  const oauth = oauthErrorResponse(description);
  return {
    description: `${description} ${validationResponse.description}`,
    content: { ...oauth.content, ...validationResponse.content },
  };
}

const unauthenticatedClientResponse = oauthErrorResponse(
  '`invalid_client`: no client authentication, an unknown client ID, a wrong secret, or a deactivated agent. The answer carries `WWW-Authenticate: Basic realm="resolay"`.',
);

const throttledClientResponse = {
  ...oauthErrorResponse(
    "`invalid_client` after too many failed client authentications for this client ID from this address. Retry after the `Retry-After` header.",
  ),
  headers: { "Retry-After": retryAfterHeader },
};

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
            scope: FormValue.openapi({
              description: `The scopes to grant, separated by spaces or commas, up to ${oauthScopeMaxItems} entries of ${oauthScopeMaxLength} characters each. An agent holds at most \`read\`, \`tasks:write\`, and \`comments:write\`. A token for a different set of scopes revokes the agent's earlier tokens.`,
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
    400: invalidFormResponse(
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
            token: FormValue.openapi({
              description: "An access token of the authenticated agent.",
            }),
            token_type_hint: FormValue.optional().openapi({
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
    400: invalidFormResponse(
      "`invalid_request` for a body that is not a form, a repeated parameter, both ways of client authentication, or a missing `token`.",
    ),
    401: unauthenticatedClientResponse,
    429: throttledClientResponse,
  },
});
