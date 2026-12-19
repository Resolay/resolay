import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  humansOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import {
  accountSecurityPath,
  CreateIdentityProvider,
  IdentityProvider,
  IdentityProviderId,
  IdentityProviderPresetList,
  LinkedIdentity,
  LinkedIdentityId,
  ProviderSlug,
  SsoDenyReason,
  type SsoProtocol,
  type SsoProviderSummary,
  UpdateIdentityProvider,
} from "./identity-providers.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { adminOnlyResponse } from "./users.ts";

export const ssoFlowCookieName = "resolay_sso_flow";

const providerParams = z.object({ slug: ProviderSlug });

function redirectResponse(description: string) {
  return { description, headers: z.object({ location: z.url() }) };
}

const unknownProviderResponse = problemResponse(
  "No enabled identity provider has this slug.",
);
const providerUnavailableResponse = problemResponse(
  "The identity provider's discovery document or keys could not be fetched.",
);

const flowCookieNote =
  "sets a 10-minute cookie that ties the callback to this browser";

export const ssoStartRoute = createRoute({
  method: "get",
  path: "/api/v1/auth/sso/{slug}/start",
  operationId: "startSingleSignOn",
  request: { params: providerParams },
  responses: {
    302: redirectResponse(
      `Redirects to the identity provider and ${flowCookieNote}.`,
    ),
    400: validationResponse,
    404: unknownProviderResponse,
    502: providerUnavailableResponse,
  },
});

export const IdentityLinkStart = z
  .object({
    authorizationUrl: z.url().openapi({
      description: "Send the browser here to sign in at the provider.",
    }),
  })
  .openapi("IdentityLinkStart");
export type IdentityLinkStart = z.infer<typeof IdentityLinkStart>;

export const linkIdentityRoute = createRoute({
  method: "post",
  path: "/api/v1/me/identities/{slug}/link",
  operationId: "startIdentityLink",
  security: authenticated,
  request: { params: providerParams },
  responses: {
    200: {
      description: `Starts linking an identity at this provider to the caller, and ${flowCookieNote}. The callback links the identity only when it arrives with the same session.`,
      content: { "application/json": { schema: IdentityLinkStart } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller used a personal access token instead of a browser session, the origin does not match, or the caller is the break-glass admin (`sso-denied` with reason `password-only`).",
    ),
    404: unknownProviderResponse,
    502: providerUnavailableResponse,
  },
});

export const ssoCallbackRoute = createRoute({
  method: "get",
  path: "/api/v1/auth/sso/{slug}/callback",
  operationId: "finishSingleSignOn",
  request: {
    params: providerParams,
    query: z.object({
      code: z.string().optional(),
      state: z.string().optional(),
      iss: z.string().optional(),
      error: z.string().optional(),
      error_description: z.string().optional(),
    }),
  },
  responses: {
    302: redirectResponse(
      `A sign-in goes to the app and sets the session cookie, or, when refused, goes to \`/sign-in?denied={reason}\`. A link goes to \`${accountSecurityPath}?link={slug}&result={result}\`, where \`result\` is \`linked\`, \`failed\` when the provider refused or could not be reached, or the reason it was refused. A link whose callback arrives without the session that started it goes to \`/sign-in?denied=session-changed\`. The reasons are ${SsoDenyReason.options.map((reason) => `\`${reason}\``).join(", ")}.`,
    ),
    400: problemResponse(
      "sso-flow-missing: no sign-in or link is in progress in this browser, or it expired. validation: the slug is malformed.",
    ),
    401: problemResponse(
      "For a sign-in, the identity provider refused or its tokens failed validation.",
    ),
    502: providerUnavailableResponse,
  },
});

export const listIdentitiesRoute = createRoute({
  method: "get",
  path: "/api/v1/me/identities",
  operationId: "listLinkedIdentities",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "The caller's linked single sign-on identities.",
      content: { "application/json": { schema: page(LinkedIdentity) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const unlinkIdentityRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/identities/{id}",
  operationId: "unlinkIdentity",
  security: authenticated,
  request: { params: z.object({ id: LinkedIdentityId }) },
  responses: {
    204: { description: "The identity is unlinked." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The credentials lack the scope this needs, are a personal access token instead of a browser session, or the origin does not match.",
    ),
    404: problemResponse("No such identity belongs to the caller."),
    409: problemResponse(
      "The caller has no other identity at an enabled provider, and no password while password sign-in is on, so unlinking would lock the account out.",
    ),
  },
});

export const listIdentityProviderPresetsRoute = createRoute({
  method: "get",
  path: "/api/v1/admin/identity-provider-presets",
  operationId: "listIdentityProviderPresets",
  security: authenticated,
  responses: {
    200: {
      description:
        "Preset definitions: the form fields each one asks for, its defaults, and setup notes.",
      content: { "application/json": { schema: IdentityProviderPresetList } },
    },
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
  },
});

const samlMetadataInvalidResponse = problemResponse(
  "saml-metadata-invalid: the SAML identity provider's metadata could not be fetched or read. `detail` says why.",
);

const identityProviderBody = {
  content: { "application/json": { schema: IdentityProvider } },
};

export const listIdentityProvidersRoute = createRoute({
  method: "get",
  path: "/api/v1/admin/identity-providers",
  operationId: "listIdentityProviders",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "Every configured identity provider, enabled or not.",
      content: { "application/json": { schema: page(IdentityProvider) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
  },
});

export const createIdentityProviderRoute = createRoute({
  method: "post",
  path: "/api/v1/admin/identity-providers",
  operationId: "createIdentityProvider",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreateIdentityProvider } },
    },
  },
  responses: {
    201: {
      description:
        "The provider, with its configuration derived from the preset. The client secret is stored encrypted and never returned.",
      ...identityProviderBody,
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
    409: problemResponse(
      "slug-taken: another provider has this slug. sign-in-lockout: passwordSignIn is false and no provider would be enabled, this one included.",
    ),
    422: samlMetadataInvalidResponse,
  },
});

export const updateIdentityProviderRoute = createRoute({
  method: "patch",
  path: "/api/v1/admin/identity-providers/{id}",
  operationId: "updateIdentityProvider",
  security: authenticated,
  request: {
    params: z.object({ id: IdentityProviderId }),
    body: {
      required: true,
      content: { "application/json": { schema: UpdateIdentityProvider } },
    },
  },
  responses: {
    200: { description: "The updated provider.", ...identityProviderBody },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
    404: problemResponse("No such provider."),
    409: problemResponse(
      "identity-provider-in-use: identities are linked to the provider, so its issuer, or for SAML its entity ID, cannot change. sign-in-lockout: disabling the only enabled provider while password sign-in is off would leave members no way to sign in.",
    ),
    422: samlMetadataInvalidResponse,
  },
});

export const deleteIdentityProviderRoute = createRoute({
  method: "delete",
  path: "/api/v1/admin/identity-providers/{id}",
  operationId: "deleteIdentityProvider",
  security: authenticated,
  request: { params: z.object({ id: IdentityProviderId }) },
  responses: {
    204: {
      description: "The provider is gone, and every identity linked to it.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
    404: problemResponse("No such provider."),
    409: problemResponse(
      "sign-in-lockout: the provider is the only enabled one while password sign-in is off, so members would have no way to sign in. identity-provider-in-use: an active person would have no way to sign in without this provider, with no identity at another enabled provider and no password while password sign-in is on.",
    ),
  },
});

export const samlFlowCookieName = "resolay_saml_flow";

const formMediaType = "application/x-www-form-urlencoded";
export const samlMetadataMediaType = "application/samlmetadata+xml";

export const samlStartRoute = createRoute({
  method: "get",
  path: "/api/v1/auth/saml/{slug}/start",
  operationId: "startSamlSignOn",
  request: { params: providerParams },
  responses: {
    302: redirectResponse(
      `Redirects to the identity provider with an authentication request and ${flowCookieNote}.`,
    ),
    400: validationResponse,
    404: problemResponse("No enabled SAML identity provider has this slug."),
  },
});

export const samlAcsRoute = createRoute({
  method: "post",
  path: "/api/v1/auth/saml/{slug}/acs",
  operationId: "finishSamlSignOn",
  description:
    "The assertion consumer service. The identity provider's page posts the response here from the person's browser, so this route accepts a request from another origin.",
  request: {
    params: providerParams,
    body: {
      required: true,
      content: {
        [formMediaType]: {
          schema: z.object({
            SAMLResponse: z.string().min(1).openapi({
              description: "The base64 SAML response, signed by the provider.",
            }),
            RelayState: z.string().optional().openapi({
              description: "Ignored.",
            }),
          }),
        },
      },
    },
  },
  responses: {
    302: redirectResponse(
      `A sign-in goes to the app and sets the session cookie, or, when refused, goes to \`/sign-in?denied={reason}\`. An accepted response that answers a link goes to \`/api/v1/auth/saml/{slug}/link\`, which finishes the link with the session cookie. A refused one goes to \`${accountSecurityPath}?link={slug}&result={reason}\`, or to \`/sign-in?denied=session-changed\` when the session that started the link has ended. The provider must sign both the response and its assertion with RSA-SHA256, RSA-SHA512, or RSA-PSS with SHA-256 (\`sha256-rsa-MGF1\`), using SHA-256 or SHA-512 digests. The response must name this route as destination, and the assertion must name it as recipient. The assertion's audience must be the provider's stored \`config.spEntityId\`, which equals the metadata URL until \`RESOLAY_PUBLIC_URL\` changes. The assertion must contain at least one \`AuthnStatement\`. Its \`IssueInstant\` must be at most 5 minutes old, allowing 60 seconds of clock skew, and the assertion must be posted once. A response that answers a request must arrive in the browser that started it (\`state-mismatch\` otherwise). A response that answers no request is accepted only while the provider allows sign-in started at the identity provider (\`unsolicited-response\` otherwise). Any other failed check is \`response-refused\`.`,
    ),
    400: validationResponse,
  },
});

export const samlLinkCookieName = "resolay_saml_link";

export const samlLinkRoute = createRoute({
  method: "get",
  path: "/api/v1/auth/saml/{slug}/link",
  operationId: "finishSamlIdentityLink",
  description:
    "The assertion consumer service sends the browser here after it accepts a response that answers a link. The identity provider's cross-site post carries no session cookie, and this same-site request does.",
  request: { params: providerParams },
  responses: {
    302: redirectResponse(
      `Goes to \`${accountSecurityPath}?link={slug}&result={result}\`, where \`result\` is \`linked\` or the reason the link was refused. A request without the session that started the link goes to \`/sign-in?denied=session-changed\`.`,
    ),
    400: problemResponse(
      "sso-flow-missing: no accepted response waits in this browser, or it expired after 60 seconds. validation: the slug is malformed.",
    ),
  },
});

const startRoutePath: Record<SsoProtocol, string> = {
  oidc: ssoStartRoute.path,
  saml: samlStartRoute.path,
};

export function ssoStartPath(provider: SsoProviderSummary): string {
  return startRoutePath[provider.protocol].replace(
    "{slug}",
    encodeURIComponent(provider.slug),
  );
}

export const samlMetadataRoute = createRoute({
  method: "get",
  path: "/api/v1/auth/saml/{slug}/metadata",
  operationId: "getSamlServiceProviderMetadata",
  request: { params: providerParams },
  responses: {
    200: {
      description:
        "The service provider metadata for this provider: the stored config.spEntityId, which equals this URL until RESOLAY_PUBLIC_URL changes, the assertion consumer service with the HTTP-POST binding, and the email address name ID format. It is not signed.",
      content: { [samlMetadataMediaType]: { schema: z.string() } },
    },
    400: validationResponse,
    404: problemResponse("No SAML identity provider has this slug."),
  },
});

export const refreshIdentityProviderMetadataRoute = createRoute({
  method: "post",
  path: "/api/v1/admin/identity-providers/{id}/refresh-metadata",
  operationId: "refreshIdentityProviderMetadata",
  security: authenticated,
  request: { params: z.object({ id: IdentityProviderId }) },
  responses: {
    200: {
      description:
        "The SAML provider, with the signing certificates and sign-on URL read again from its metadata. A metadata URL is fetched again.",
      ...identityProviderBody,
    },
    400: problemResponse(
      "The ID is malformed, or the provider is not a SAML provider.",
    ),
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
    404: problemResponse("No such provider."),
    409: problemResponse(
      "identity-provider-in-use: identities are linked to the provider, and the metadata now names another entity ID.",
    ),
    422: samlMetadataInvalidResponse,
  },
});
