import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, ActorSummary, Agent, clientIdPattern } from "./actors.ts";
import {
  authenticated,
  sessionOnly,
  sessionOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import {
  type McpEndpoint,
  mcpEndpoints,
  mcpReadOnlyRoute,
  mcpRoute,
} from "./mcp.ts";
import { PageQuery, page } from "./pagination.ts";
import {
  problemResponse,
  retryAfterHeader,
  validationResponse,
} from "./problem.ts";
import { Project } from "./projects.ts";
import { ownerOnlyResponse } from "./users.ts";

export const oauthFormMaxFields = 32;
export const oauthFormFieldNameMaxLength = 128;
export const oauthFormFieldValueMaxLength = 4096;
export const oauthScopeMaxItems = 32;
export const oauthScopeMaxLength = 128;
export const oauthAuthorizationRequestMaxLength = 1280;

const FormValue = z.string().max(oauthFormFieldValueMaxLength);

const formMediaType = "application/x-www-form-urlencoded";

export const OAuthError = z
  .object({
    error: z.enum([
      "invalid_request",
      "invalid_client",
      "unsupported_grant_type",
      "invalid_scope",
      "invalid_grant",
      "invalid_target",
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
      description:
        "Whole seconds until the token expires: 30 days for a token from `client_credentials`, 24 hours for one from OAuth sign-in.",
      example: 2592000,
    }),
    scope: z.string().openapi({
      description:
        "The granted scopes, separated by spaces. Those of `client_credentials` are API scopes such as `read tasks:write`; those of OAuth sign-in are `read` or `read write`.",
      example: "read tasks:write comments:write",
    }),
    refresh_token: z.string().optional().openapi({
      description:
        "Only from OAuth sign-in: an `rsr_…` refresh token that lasts 25 days and is replaced by each refresh.",
      example: "rsr_4kT9mQ2xW7vB1nR5cY8zL3hD6fJ0sA2qE4uW7iO9gH",
    }),
  })
  .openapi("OAuthTokenResponse");
export type OAuthTokenResponse = z.infer<typeof OAuthTokenResponse>;

const clientFields = {
  client_id: FormValue.optional().openapi({
    description:
      "The client ID. Optional beside HTTP Basic. A public MCP client sends only this.",
  }),
  client_secret: FormValue.optional().openapi({
    description:
      "The client secret, when the client authenticates with `client_secret_post`.",
  }),
};

const clientAuthentication = `An agent authenticates with HTTP Basic, \`base64(client_id:client_secret)\` with each part form-urlencoded, or with the \`client_id\` and \`client_secret\` fields, never both. Beside HTTP Basic, \`client_id\` may repeat the same client ID. A person's MCP client registered with a secret authenticates with the method it registered, \`client_secret_basic\` or \`client_secret_post\`; a public client, and every client ID metadata document client, sends \`client_id\` alone. A \`client_id\` of an MCP client takes the MCP client's grants; any other takes the agent's. Every answer carries \`Cache-Control: no-store\` and \`Pragma: no-cache\`. The form accepts up to ${oauthFormMaxFields} parameters, with names up to ${oauthFormFieldNameMaxLength} characters and values up to ${oauthFormFieldValueMaxLength} characters.`;

function oauthErrorResponse(description: string) {
  return {
    description,
    content: { "application/json": { schema: OAuthError } },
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
            grant_type: z.enum([
              "client_credentials",
              "authorization_code",
              "refresh_token",
            ]),
            scope: FormValue.optional().openapi({
              description: `Separated by spaces or commas, up to ${oauthScopeMaxItems} entries of ${oauthScopeMaxLength} characters each. With \`client_credentials\`, the scopes to grant, by default \`write\`. An agent holds at most \`read\`, \`tasks:write\`, and \`comments:write\`, and \`write\` stands for all three. A token for a different set of scopes revokes the agent's earlier tokens. With \`refresh_token\`, optional: \`read write\` when the grant has \`write\`, or \`read\`, which narrows the grant itself, so the new pair and every later refresh of it hold \`read\`, and the grant's earlier access tokens that can write stop working; never wider than the grant.`,
              example: "read tasks:write comments:write",
            }),
            code: FormValue.optional().openapi({
              description:
                "With `authorization_code`, required: the code from the redirect, valid once and for 10 minutes.",
            }),
            redirect_uri: FormValue.optional().openapi({
              description:
                "With `authorization_code`, required: the `redirect_uri` of the authorization request.",
            }),
            code_verifier: FormValue.optional().openapi({
              description:
                "With `authorization_code`, required: the PKCE verifier whose S256 challenge the authorization request carried.",
            }),
            refresh_token: FormValue.optional().openapi({
              description:
                "With `refresh_token`, required: the client's latest `rsr_…` refresh token.",
            }),
            resource: FormValue.optional().openapi({
              description:
                "With `authorization_code` or `refresh_token`, when present: the resource of the grant, `<public url>/mcp` or `<public url>/mcp/readonly`; any other is `invalid_target`.",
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
        "For an agent's `client_credentials`, an access token, `rso_…`, valid for 30 days; an agent keeps at most 1,000 live tokens, and issuing one more revokes the least recently used. For a person's MCP client, an access token, `rso_…`, valid for 24 hours on the MCP endpoint of its grant only, and a refresh token. A refresh token works once; the earlier access token lives until it expires, unless the refresh narrows the grant to `read`, which ends the grant's earlier access tokens that can write. A refresh whose answer was lost can be repeated with the same refresh token within 30 minutes of its first use, until the refresh token it issued is used, and the repeat replaces that pair. Presented by its client at any other time, a used refresh token ends the grant, with every code and token of it, and gets `invalid_grant`.",
      content: { "application/json": { schema: OAuthTokenResponse } },
    },
    400: oauthErrorResponse(
      "`invalid_request` for a body that is not a form, a form that exceeds its parameter count, name, or value limits, a repeated parameter, both ways of client authentication, a `client_id` that differs from the one in HTTP Basic or holds a NUL character, or a missing parameter. `unsupported_grant_type` for a grant the client does not have: an agent has `client_credentials`, a person's MCP client `authorization_code` and `refresh_token`, which every client is refused while the public URL is `http` on a host other than `127.0.0.1`, `[::1]`, or `localhost`. `invalid_scope` for a scope list that exceeds its entry count or length limits, an unknown scope, one that agents never hold, or one wider than the grant. `invalid_grant` for a code that is spent, expired, or issued to another client or redirect URI, a verifier that does not match the challenge, a refresh token that is unknown, another client's, older than 25 days, or already used (which ends the grant when its own client presents it outside the repeat), or a person who was deactivated. `invalid_target` for a `resource` that is not the grant's.",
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
              description:
                "An access token of the authenticated agent, or an access or refresh token of the authenticated MCP client.",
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
        "For an agent, the token is revoked when it is a live access token of the authenticated agent; any other token, revoked, expired, unknown, or another agent's, changes nothing. For an MCP client, an access or refresh token of one of its grants that Resolay still stores ends the whole grant, with every code and token of it, also when that token itself has expired or been used. Resolay stores an access token as long as its grant lasts, and a refresh token until the hourly pruning after its 25 days, on a server with the `all` or `worker` role; a pair that a repeated refresh replaced is deleted at once, and so are the grant's earlier access tokens that can write once a refresh narrows the grant to `read`. A token no longer stored, an unknown token, or another client's changes nothing. Every case gets the same answer.",
    },
    400: oauthErrorResponse(
      "`invalid_request` for a body that is not a form, a form that exceeds its parameter count, name, or value limits, a repeated parameter, both ways of client authentication, a `client_id` that differs from the one in HTTP Basic or holds a NUL character, or a missing `token`.",
    ),
    401: unauthenticatedClientResponse,
    429: throttledClientResponse,
  },
});

const OAuthScopeName = z.enum(["read", "write"]);

export const OAuthAccess = z.enum(["full", "read"]);
export type OAuthAccess = z.infer<typeof OAuthAccess>;

export function accessOf(scopes: readonly string[]): OAuthAccess {
  return scopes.includes("write") ? "full" : "read";
}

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
        "Present only while the server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on, OAuth sign-in is available at the public URL over HTTPS or HTTP on a loopback host, and Only OAuth clients allowed by an admin is off.",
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

export const mcpClientGrantTypes = [
  "authorization_code",
  "refresh_token",
] as const;

export const OAuthClientRegistration = z
  .object({
    client_name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((name) => !name.includes("\0"))
      .openapi({
        description:
          "The name the consent page shows, without a NUL character.",
        example: "Test client",
      }),
    redirect_uris: z
      .array(z.string())
      .min(1)
      .max(20)
      .openapi({
        description:
          "Each is `https`, `http` on `127.0.0.1`, `[::1]`, or `localhost` with any port, or a private-use scheme with a dot such as `com.example.app:/callback`, never with a fragment or with `code`, `state`, `iss`, `error`, `error_description`, or `error_uri` in its query, since Resolay adds those when it sends the browser back. The authorization request must name one of them exactly, except for the port of an `http` URI on a loopback host, which may differ.",
        example: ["http://127.0.0.1:33418/callback"],
      }),
    grant_types: z
      .array(z.enum(mcpClientGrantTypes))
      .min(mcpClientGrantTypes.length)
      .max(mcpClientGrantTypes.length)
      .refine((types) => new Set(types).size === types.length)
      .optional()
      .openapi({
        description:
          "`authorization_code` and `refresh_token`, in any order, the grants every MCP client gets; absent means both. Any other list is `invalid_client_metadata`.",
        uniqueItems: true,
      }),
    response_types: z
      .array(z.literal("code"))
      .min(1)
      .max(1)
      .optional()
      .openapi({
        description:
          "`code`; absent means `code`. Any other list is `invalid_client_metadata`.",
      }),
    token_endpoint_auth_method: z
      .enum(["none", "client_secret_basic", "client_secret_post"])
      .optional()
      .openapi({
        description:
          "`none`, the default, for a public client, or the way a client with a secret authenticates.",
      }),
  })
  .openapi("OAuthClientRegistration");
export type OAuthClientRegistration = z.infer<typeof OAuthClientRegistration>;

export const OAuthRegisteredClient = z
  .object({
    client_id: z.string().openapi({
      description: "32 lowercase hexadecimal characters.",
      example: "3f9c1a7e5b2d4c6e8a0b1c2d3e4f5a6b",
    }),
    client_secret: z.string().optional().openapi({
      description:
        "Only for a client with a secret: `rss_…`, shown only in this answer.",
    }),
    client_secret_expires_at: z.literal(0).optional().openapi({
      description: "With a secret: `0`, the secret does not expire.",
    }),
    client_name: z.string(),
    redirect_uris: z.array(z.string()),
    grant_types: z.array(z.enum(mcpClientGrantTypes)).openapi({
      description: "Always `authorization_code` and `refresh_token`.",
    }),
    response_types: z.array(z.literal("code")).openapi({
      description: "Always `code`.",
    }),
    token_endpoint_auth_method: z.enum([
      "none",
      "client_secret_basic",
      "client_secret_post",
    ]),
  })
  .openapi("OAuthRegisteredClient");
export type OAuthRegisteredClient = z.infer<typeof OAuthRegisteredClient>;

export const OAuthRegistrationError = z
  .object({
    error: z.enum(["invalid_redirect_uri", "invalid_client_metadata"]),
    error_description: z.string().optional(),
  })
  .openapi("OAuthRegistrationError");
export type OAuthRegistrationError = z.infer<typeof OAuthRegistrationError>;

export const oauthRegisterRoute = createRoute({
  method: "post",
  path: "/oauth/register",
  description:
    "Dynamic client registration (RFC 7591) for MCP clients, deprecated in the MCP authorization specification revision 2026-07-28. Served after workspace setup, while the server sets RESOLAY_OAUTH_CLIENT_REGISTRATION=on, OAuth sign-in is available at the public URL over HTTPS or HTTP on a loopback host, and Only OAuth clients allowed by an admin is off. Otherwise it answers 404. It takes no credential. Other client metadata is ignored, and a client that needs other settings registers again. A registered client with no grant is deleted 30 days after it registered or was last granted.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: OAuthClientRegistration } },
    },
  },
  responses: {
    201: {
      description: "The registered client.",
      content: { "application/json": { schema: OAuthRegisteredClient } },
    },
    400: {
      description:
        "`invalid_redirect_uri` for a missing or refused redirect URI, `invalid_client_metadata` for a body that is not JSON, `grant_types` other than `authorization_code` with `refresh_token`, `response_types` other than `code`, or any other field out of range.",
      content: { "application/json": { schema: OAuthRegistrationError } },
    },
    404: problemResponse(
      "Workspace setup has not finished, client registration is off, or the server offers no OAuth sign-in because its public URL is `http` on a host other than `127.0.0.1`, `[::1]`, or `localhost`.",
    ),
  },
});

function htmlPage(description: string) {
  return { description, content: { "text/html": { schema: z.string() } } };
}

function redirectToClient(description: string) {
  return { description, headers: z.object({ location: z.string() }) };
}

export const oauthAuthorizeRoute = createRoute({
  method: "get",
  path: "/oauth/authorize",
  description: `The authorization request of an MCP client's OAuth sign-in. Its path and query, percent-encoded, are at most ${oauthAuthorizationRequestMaxLength.toLocaleString("en-US")} characters, so that the request survives single sign-on as the page to return to. A \`client_id\` that is an \`https\` URL with a path names a client ID metadata document, fetched only after the person signs in, through the outbound address rule, within 5 seconds and 64 KB, following no redirect, and kept for its \`Cache-Control\` max-age less its \`Age\`, at most 24 hours. Every answer carries \`Content-Security-Policy: frame-ancestors 'none'\`.`,
  request: {
    query: z.object({
      response_type: z.literal("code"),
      client_id: z.string().openapi({
        description:
          "A registered client's ID, or the `https` URL of the client's metadata document.",
      }),
      redirect_uri: z.string().openapi({
        description:
          "One of the client's redirect URIs, compared exactly, except that for self-registered clients and metadata document clients the port of an `http` redirect URI on `127.0.0.1`, `[::1]`, or `localhost` may differ from the registered one (RFC 8252).",
      }),
      code_challenge: z.string().openapi({
        description: "The S256 PKCE challenge, 43 base64url characters.",
      }),
      code_challenge_method: z.literal("S256"),
      state: z.string().optional(),
      resource: z.string().optional().openapi({
        description:
          "`<public url>/mcp`, the default, or `<public url>/mcp/readonly`. A token works only on the endpoint its grant names.",
      }),
      scope: z.string().optional().openapi({
        description:
          "`read` and `write`, separated by spaces or commas; `read` is always added, and `read write` is the default. `/mcp/readonly` grants `read` only.",
      }),
      prompt: z.string().optional().openapi({
        description:
          "Accepted and ignored: the consent page shows on every request, whatever the person approved before.",
      }),
    }),
  },
  responses: {
    302: redirectToClient(
      "Without a session, to `/sign-in?redirect=` and back here. With one, to the consent page `/oauth/consent?request=…`. Once the client and `redirect_uri` check out, an error redirects to `redirect_uri` with `error` (`invalid_target` for another `resource`, `invalid_scope` for another scope), `state`, and `iss`.",
    ),
    403: htmlPage("A page with a fixed explanation: the client is disabled."),
    400: htmlPage(
      "A page with a fixed explanation, never a redirect: the request is malformed or too long, the client is unknown or its metadata document could not be read, or `redirect_uri` is not one of the client's.",
    ),
  },
});

export const OAuthDecision = z.enum(["approve", "approve-as-agent", "cancel"]);
export type OAuthDecision = z.infer<typeof OAuthDecision>;

export const oauthDecisionRoute = createRoute({
  method: "post",
  path: "/oauth/authorize",
  description:
    "The person's answer on the consent page, a form post from the web app with the session cookie. The `Origin` header must be the public URL's origin. Every answer carries `Content-Security-Policy: frame-ancestors 'none'`.",
  request: {
    body: {
      required: true,
      content: {
        [formMediaType]: {
          schema: z.object({
            request: FormValue.openapi({
              description:
                "The sealed request from the consent page's URL, valid for 10 minutes and only in the sign-in it was made in.",
            }),
            decision: OAuthDecision.openapi({
              description:
                "`approve` connects the client as the person, `approve-as-agent` as the agent that `agent` names, which only a workspace admin can choose, and `cancel` connects nothing.",
            }),
            agent: ActorId.optional().openapi({
              description:
                "The ID of an active agent. Required with `approve-as-agent`, and refused with `approve`.",
            }),
            access: OAuthAccess.optional().openapi({
              description:
                "`full` grants `read write` and is allowed only when the request asked `write` on `/mcp`; `read`, the default, grants `read`.",
            }),
          }),
        },
      },
    },
  },
  responses: {
    302: redirectToClient(
      "To `redirect_uri`: on approval with `code`, valid once for 10 minutes, `state`, and `iss`; on cancel with `error=access_denied`, `state`, and `iss`.",
    ),
    400: htmlPage(
      "A page with a fixed explanation: the form is malformed, `approve-as-agent` has no `agent` or `approve` has one, the sealed request is expired or another person's, or `access` is `full` where the request allows only `read`.",
    ),
    401: htmlPage("A page with a fixed explanation: no session."),
    403: htmlPage(
      "A page with a fixed explanation: the `Origin` header is missing or not the public URL's, the client is disabled, or, with `approve-as-agent`, the person is no workspace admin or no active agent has the ID. Nothing is granted, and never a grant that acts as the person instead.",
    ),
  },
});

export const oauthConsentPagePath = "/oauth/consent";

export const OAuthClientSummary = z
  .object({
    id: z.string(),
    name: z.string(),
    registeredByAdmin: z.boolean(),
    host: z.string().nullable().openapi({
      description:
        "The host of the client's metadata document, or `null` for a registered client.",
    }),
  })
  .openapi("OAuthClientSummary");
export type OAuthClientSummary = z.infer<typeof OAuthClientSummary>;

export const OAuthConsentAgent = Agent.pick({
  id: true,
  handle: true,
  displayName: true,
  description: true,
})
  .extend({
    teams: z.array(Project.pick({ id: true, key: true, name: true })).openapi({
      description: "The Teams the agent belongs to, which it can read.",
    }),
  })
  .openapi("OAuthConsentAgent");
export type OAuthConsentAgent = z.infer<typeof OAuthConsentAgent>;

export const OAuthConsent = z
  .object({
    client: OAuthClientSummary,
    redirectHost: z.string().nullable().openapi({
      description:
        "The host, and port when given, of the redirect URI the approval is sent to, or `null` when it names none, as in `com.example.app:/callback`.",
      example: "127.0.0.1:33418",
    }),
    redirectAppScheme: z.string().nullable().openapi({
      description:
        "The private-use scheme of the redirect URI, such as `com.example.app`, when the approval goes to whichever app on the device handles that scheme, or `null` for an `https` or `http` redirect URI.",
    }),
    loopbackRedirect: z.boolean().openapi({
      description:
        "Whether the approval goes to this device: the redirect URI's host is `127.0.0.1`, `[::1]`, or `localhost`, whatever its scheme.",
    }),
    account: z.object({ name: z.string(), email: z.string() }),
    resource: z.enum(mcpEndpoints),
    access: OAuthAccess.openapi({
      description:
        "The most the person can grant. The request, endpoint, and maximum access set by a workspace admin each limit this value. The page offers **Read only** alone when the value is `read`.",
    }),
    maximumAccess: OAuthAccess.openapi({
      description:
        "The maximum access a workspace admin allows for this client.",
    }),
    agents: z.array(OAuthConsentAgent).optional().openapi({
      description:
        "The active agents the person can connect the client as, by handle. Present only for a workspace admin.",
    }),
  })
  .openapi("OAuthConsent");
export type OAuthConsent = z.infer<typeof OAuthConsent>;

export const getOAuthConsentRoute = createRoute({
  method: "get",
  path: "/api/v1/oauth/consent",
  operationId: "getOAuthConsent",
  description: `What the consent page at \`${oauthConsentPagePath}\` shows for a sealed authorization request.`,
  security: sessionOnly,
  request: {
    query: z.object({
      request: z.string().openapi({
        description: "The `request` parameter of the consent page's URL.",
      }),
    }),
  },
  responses: {
    200: {
      description:
        "The client, where the approval goes, the account, the access asked, and, for a workspace admin, the agents to choose from.",
      content: { "application/json": { schema: OAuthConsent } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller has no session or the OAuth client is not allowed.",
    ),
    404: problemResponse(
      "The sealed request is malformed, expired, made in another sign-in or for another person, or its client is gone.",
    ),
  },
});

export const OAuthGrantId = brandedId("OAuthGrantId");
export type OAuthGrantId = z.infer<typeof OAuthGrantId>;

export const OAuthGrant = z
  .object({
    id: OAuthGrantId,
    client: OAuthClientSummary,
    clientAllowed: z.boolean(),
    actingAs: ActorSummary.pick({
      id: true,
      handle: true,
      displayName: true,
    })
      .nullable()
      .openapi({
        description:
          "The agent the grant's tokens act as, or `null` when they act as the person who approved it.",
      }),
    resource: z.enum(mcpEndpoints).openapi({
      description: "The MCP endpoint the grant's tokens work on.",
    }),
    scopes: z.array(OAuthScopeName).openapi({
      description:
        "`read` for **Read only**, `read` and `write` for **Full access**. A refresh with `scope` `read` narrows a grant to `read` and deletes the grant's earlier access tokens that can write.",
      example: ["read", "write"],
    }),
    createdAt: z.iso.datetime().openapi({
      description: "When the person approved the client.",
    }),
    lastUsedAt: z.iso.datetime().nullable().openapi({
      description:
        "When an access token of the grant was last used, or `null` before the first use.",
    }),
  })
  .openapi("OAuthGrant", {
    description:
      "An MCP client's access to Resolay as the person who approved it or as an agent, from one approval of OAuth sign-in.",
  });
export type OAuthGrant = z.infer<typeof OAuthGrant>;

export const AgentOAuthGrant = OAuthGrant.omit({ actingAs: true })
  .extend({
    approvedBy: ActorId.openapi({
      description: "The person who approved the connection.",
    }),
  })
  .openapi("AgentOAuthGrant", {
    description:
      "An MCP client's access to Resolay as an agent, from one approval of OAuth sign-in.",
  });
export type AgentOAuthGrant = z.infer<typeof AgentOAuthGrant>;

export const listOAuthGrantsRoute = createRoute({
  method: "get",
  path: "/api/v1/me/oauth-grants",
  operationId: "listOAuthGrants",
  security: sessionOnly,
  responses: {
    200: {
      description:
        "The caller's grants, newest first. A grant is listed while it holds an unexpired code or refresh token, so up to 25 days after its newest refresh token was issued. A grant whose code the client never exchanged leaves the list when the code expires, 10 minutes after it was issued.",
      content: {
        "application/json": {
          schema: z.object({ data: z.array(OAuthGrant) }),
        },
      },
    },
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
  },
});

export const revokeOAuthGrantRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/oauth-grants/{id}",
  operationId: "revokeOAuthGrant",
  security: sessionOnly,
  request: { params: z.object({ id: OAuthGrantId }) },
  responses: {
    204: {
      description:
        "The grant is ended with every code and token of it, as when the client revokes one of its tokens, and `oauthRevoke` is recorded.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
    404: problemResponse("No such grant belongs to the caller."),
  },
});

const OAuthConnections = z.object({
  grants: z.number().int().nonnegative(),
  people: z.number().int().nonnegative(),
});

const OAuthClientConnections = OAuthConnections.extend({
  writable: OAuthConnections.openapi({
    description:
      "Live grants with write access and the distinct people who approved them.",
  }),
});

const maximumAccess = OAuthAccess.openapi({
  description: "The maximum access a workspace admin allows for this client.",
});

const changeMaximumAccess = z.strictObject({ maximumAccess });

export const OAuthClientPolicy = z
  .strictObject({
    dynamicRegistration: z.strictObject({
      configured: z.boolean(),
      accepting: z.boolean(),
      acceptsWhenAnyClient: z.boolean().openapi({
        description:
          "Whether dynamic client registration accepts requests with the admin-only client policy off.",
      }),
    }),
    registeredClientsOnly: z.boolean(),
    refusedInMode: OAuthConnections,
    allowList: z.object({
      registeredClients: z.number().int().nonnegative(),
      approvedDocuments: z.number().int().nonnegative(),
    }),
  })
  .openapi("OAuthClientPolicy");
export type OAuthClientPolicy = z.infer<typeof OAuthClientPolicy>;

export const UpdateOAuthClientPolicy = z
  .discriminatedUnion("registeredClientsOnly", [
    z.strictObject({ registeredClientsOnly: z.literal(true) }),
    z.strictObject({
      registeredClientsOnly: z.literal(false),
      dynamicRegistrationResumes: z.boolean(),
    }),
  ])
  .openapi("UpdateOAuthClientPolicy");
export type UpdateOAuthClientPolicy = z.infer<typeof UpdateOAuthClientPolicy>;

const DocumentIdentity = z.object({
  clientId: z.string(),
  name: z.string(),
  redirectUris: z.array(z.string()).min(1).max(20),
});

export const OAuthClientApproval = DocumentIdentity.extend({
  id: z.uuid(),
  host: z.string(),
  approvedBy: ActorSummary,
  approvedAt: z.iso.datetime(),
  disabled: z.boolean(),
  maximumAccess,
  connections: OAuthClientConnections,
  lastUsedAt: z.iso.datetime().nullable(),
  documentNow: z
    .object({
      fetchedAt: z.iso.datetime(),
      notApproved: z.array(z.string()),
    })
    .nullable(),
}).openapi("OAuthClientApproval");
export type OAuthClientApproval = z.infer<typeof OAuthClientApproval>;

export const OAuthClientDocumentPreview = DocumentIdentity.extend({
  host: z.string(),
  preview: z.string(),
  added: z.array(z.string()),
  dropped: z.array(z.string()),
  grantsEnding: OAuthConnections,
  connections: OAuthClientConnections.openapi({
    description:
      "Live grants that approving the document does not end; `grantsEnding` counts the others.",
  }),
  maximumAccess,
}).openapi("OAuthClientDocumentPreview");
export type OAuthClientDocumentPreview = z.infer<
  typeof OAuthClientDocumentPreview
>;

const OAuthClientId = z.string().regex(clientIdPattern);

export const RegisterAdminOAuthClient = z
  .object({
    name: OAuthClientRegistration.shape.client_name,
    redirectUris: z.array(z.string()).min(1).max(20).openapi({
      description:
        "Exact redirect URIs: HTTPS, HTTP on a loopback host, or a private-use scheme.",
    }),
    tokenEndpointAuthMethod:
      OAuthRegisteredClient.shape.token_endpoint_auth_method,
    maximumAccess: OAuthAccess.optional().openapi({
      default: "full",
      description: "The maximum access to set for the new client.",
    }),
  })
  .openapi("RegisterAdminOAuthClient");
export type RegisterAdminOAuthClient = z.infer<typeof RegisterAdminOAuthClient>;

export const AdminOAuthClient = RegisterAdminOAuthClient.extend({
  id: OAuthClientId,
  disabled: z.boolean(),
  createdAt: z.iso.datetime(),
  createdBy: ActorSummary,
  maximumAccess,
  connections: OAuthClientConnections,
  lastUsedAt: z.iso.datetime().nullable(),
}).openapi("AdminOAuthClient");
export type AdminOAuthClient = z.infer<typeof AdminOAuthClient>;

export const CreatedAdminOAuthClient = AdminOAuthClient.extend({
  clientSecret: z.string().nullable().openapi({
    description:
      "The confidential client's secret, shown once. A public client has no secret.",
  }),
}).openapi("CreatedAdminOAuthClient");
export type CreatedAdminOAuthClient = z.infer<typeof CreatedAdminOAuthClient>;

export const RotatedOAuthClientSecret = z
  .object({
    clientId: OAuthClientId,
    clientSecret: z.string(),
  })
  .openapi("RotatedOAuthClientSecret");
export type RotatedOAuthClientSecret = z.infer<typeof RotatedOAuthClientSecret>;

const oauthClientPolicyPath = "/api/v1/admin/oauth-client-policy";
const adminOAuthClientsPath = "/api/v1/admin/oauth-clients";
const adminOAuthClientPath = "/api/v1/admin/oauth-clients/{id}";
const adminOAuthClientParams = z.object({ id: z.string() });

const oauthAdminResponses = {
  401: unauthenticatedResponse,
  403: ownerOnlyResponse,
};

const policyResponse = {
  description: "The workspace's OAuth client policy.",
  content: { "application/json": { schema: OAuthClientPolicy } },
};

const adminOAuthClientResponse = {
  description: "The OAuth client registered by an admin.",
  content: { "application/json": { schema: AdminOAuthClient } },
};

const unknownAdminOAuthClient = problemResponse(
  "No such OAuth client registered by an admin.",
);

export const getOAuthClientPolicyRoute = createRoute({
  method: "get",
  path: oauthClientPolicyPath,
  operationId: "getOAuthClientPolicy",
  security: authenticated,
  responses: { 200: policyResponse, ...oauthAdminResponses },
});

export const updateOAuthClientPolicyRoute = createRoute({
  method: "patch",
  path: oauthClientPolicyPath,
  operationId: "updateOAuthClientPolicy",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: UpdateOAuthClientPolicy } },
    },
  },
  responses: {
    200: policyResponse,
    400: validationResponse,
    409: problemResponse(
      "Dynamic client registration changed since the dialog opened.",
    ),
    ...oauthAdminResponses,
  },
});

export const listAdminOAuthClientsRoute = createRoute({
  method: "get",
  path: adminOAuthClientsPath,
  operationId: "listAdminOAuthClients",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "OAuth clients registered by an admin, newest first.",
      content: { "application/json": { schema: page(AdminOAuthClient) } },
    },
    400: validationResponse,
    ...oauthAdminResponses,
  },
});

export const registerAdminOAuthClientRoute = createRoute({
  method: "post",
  path: adminOAuthClientsPath,
  operationId: "registerAdminOAuthClient",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: {
        "application/json": { schema: RegisterAdminOAuthClient.strict() },
      },
    },
  },
  responses: {
    201: {
      description:
        "The registered OAuth client with its one-time secret for a confidential client.",
      content: { "application/json": { schema: CreatedAdminOAuthClient } },
    },
    400: validationResponse,
    ...oauthAdminResponses,
  },
});

export const getAdminOAuthClientRoute = createRoute({
  method: "get",
  path: adminOAuthClientPath,
  operationId: "getAdminOAuthClient",
  security: authenticated,
  request: { params: adminOAuthClientParams },
  responses: {
    200: adminOAuthClientResponse,
    ...oauthAdminResponses,
    404: unknownAdminOAuthClient,
  },
});

export const updateAdminOAuthClientRoute = createRoute({
  method: "patch",
  path: adminOAuthClientPath,
  operationId: "updateAdminOAuthClient",
  description:
    "Set the client's disabled status or maximum access. Lowering the maximum narrows existing grants. Raising it leaves their access as granted.",
  security: authenticated,
  request: {
    params: adminOAuthClientParams,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.union([
            z.strictObject({ disabled: z.boolean() }),
            changeMaximumAccess,
          ]),
        },
      },
    },
  },
  responses: {
    200: adminOAuthClientResponse,
    400: validationResponse,
    ...oauthAdminResponses,
    404: unknownAdminOAuthClient,
  },
});

export const rotateAdminOAuthClientSecretRoute = createRoute({
  method: "post",
  path: "/api/v1/admin/oauth-clients/{id}/rotate-secret",
  operationId: "rotateAdminOAuthClientSecret",
  security: authenticated,
  request: { params: adminOAuthClientParams },
  responses: {
    200: {
      description:
        "The new secret, shown once. The old secret stops working at once and grants stay.",
      content: { "application/json": { schema: RotatedOAuthClientSecret } },
    },
    ...oauthAdminResponses,
    404: unknownAdminOAuthClient,
    409: problemResponse("A public client has no secret."),
  },
});

const approvalsPath = "/api/v1/admin/oauth-client-approvals";
const approvalPath = "/api/v1/admin/oauth-client-approvals/{id}";
const approvalParams = z.object({ id: z.uuid() });
const approvalResponse = {
  description: "The OAuth client metadata document approval.",
  content: { "application/json": { schema: OAuthClientApproval } },
};
const approvalNotFound = problemResponse("No such metadata document approval.");
const previewBody = z.strictObject({ clientId: z.string() });
const approveBody = z.strictObject({
  preview: z.string(),
  maximumAccess: OAuthAccess.optional().openapi({
    description:
      "The maximum access to set for the document. If omitted, a new approval defaults to full and an existing approval keeps its value.",
  }),
});
const updateApprovalBody = z.union([
  z.strictObject({ disabled: z.literal(true) }),
  changeMaximumAccess,
]);

export const previewOAuthClientApprovalRoute = createRoute({
  method: "post",
  path: "/api/v1/admin/oauth-client-approvals/preview",
  operationId: "previewOAuthClientApproval",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: previewBody } },
    },
  },
  responses: {
    200: {
      description: "The fetched metadata document and its sealed preview.",
      content: { "application/json": { schema: OAuthClientDocumentPreview } },
    },
    400: validationResponse,
    ...oauthAdminResponses,
    422: problemResponse("The client's metadata document cannot be used."),
  },
});

export const approveOAuthClientDocumentRoute = createRoute({
  method: "post",
  path: approvalsPath,
  operationId: "approveOAuthClientDocument",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: approveBody } },
    },
  },
  responses: {
    200: approvalResponse,
    201: approvalResponse,
    400: validationResponse,
    ...oauthAdminResponses,
  },
});

export const listOAuthClientApprovalsRoute = createRoute({
  method: "get",
  path: approvalsPath,
  operationId: "listOAuthClientApprovals",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "Approved metadata documents, most recently approved first.",
      content: { "application/json": { schema: page(OAuthClientApproval) } },
    },
    400: validationResponse,
    ...oauthAdminResponses,
  },
});

export const getOAuthClientApprovalRoute = createRoute({
  method: "get",
  path: approvalPath,
  operationId: "getOAuthClientApproval",
  security: authenticated,
  request: { params: approvalParams },
  responses: {
    200: approvalResponse,
    400: validationResponse,
    ...oauthAdminResponses,
    404: approvalNotFound,
  },
});

export const disableOAuthClientApprovalRoute = createRoute({
  method: "patch",
  path: approvalPath,
  operationId: "disableOAuthClientApproval",
  description:
    "Disable the approval or set its maximum access. Lowering the maximum narrows existing grants, for a disabled approval when it is enabled again. Raising it leaves their access as granted.",
  security: authenticated,
  request: {
    params: approvalParams,
    body: {
      required: true,
      content: { "application/json": { schema: updateApprovalBody } },
    },
  },
  responses: {
    200: approvalResponse,
    400: validationResponse,
    ...oauthAdminResponses,
    404: approvalNotFound,
  },
});
