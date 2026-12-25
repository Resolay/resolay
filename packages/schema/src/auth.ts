import { createRoute, z } from "@hono/zod-openapi";
import { DisplayName, Email, Handle, Password, User } from "./actors.ts";
import { deprecatedOperation } from "./deprecation.ts";
import { SsoProviderSummary } from "./identity-providers.ts";
import { PageQuery, page } from "./pagination.ts";
import {
  problemResponse,
  retryAfterProblemResponse,
  validationResponse,
} from "./problem.ts";
import {
  CreatedPersonalAccessToken,
  CreatePersonalAccessToken,
  PersonalAccessToken,
  TokenId,
} from "./tokens.ts";

export const sessionCookieName = "resolay_session";

export const authenticated = [{ bearerAuth: [] }, { sessionCookie: [] }];

export const sessionOnly = [{ sessionCookie: [] }];

export const PasswordSignIn = z.boolean().openapi({
  description:
    "Whether people may sign in with a password. While it is off, admins and members alike sign in through an identity provider, and an admin with no other way in uses a sign-in link from the server CLI.",
});

export const Instance = z
  .object({
    setupComplete: z.boolean(),
    workspaceName: z.string().nullable(),
    ssoProviders: z.array(SsoProviderSummary).openapi({
      description:
        "Enabled single sign-on providers. Sign in at `/api/v1/auth/sso/{slug}/start` for an `oidc` provider and at `/api/v1/auth/saml/{slug}/start` for a `saml` provider.",
    }),
    passwordSignIn: PasswordSignIn,
    emailConfigured: z.boolean().openapi({
      description:
        "Whether the server sends email notifications. The email channel is off while it is false.",
    }),
    vapidPublicKey: z.string().nullable().openapi({
      description:
        "The application server key for Web Push, as a base64url uncompressed P-256 point. Subscribe with it, and send it with the subscription. Null while push is off.",
    }),
  })
  .openapi("Instance");
export type Instance = z.infer<typeof Instance>;

export const WorkspaceName = z.string().trim().min(1).max(100);

export const NewAccount = z.object({
  handle: Handle,
  displayName: DisplayName,
  password: Password,
});

export const SetupRequest = z
  .object({
    token: z.string().min(1),
    workspaceName: WorkspaceName,
    admin: NewAccount.extend({ email: Email }),
  })
  .openapi("SetupRequest");
export type SetupRequest = z.infer<typeof SetupRequest>;

export const SignInPassword = z.string().min(1).max(1024);

export const SecondFactorCode = z.string().min(1).max(64);

export const LoginRequest = z
  .object({
    email: Email,
    password: SignInPassword,
    code: SecondFactorCode.optional().openapi({
      description:
        "For an account with two-factor authentication on: the six-digit code from the authenticator app, or a recovery code. Six digits are a code, and anything else is a recovery code. Spaces and hyphens are ignored.",
    }),
  })
  .openapi("LoginRequest");
export type LoginRequest = z.infer<typeof LoginRequest>;

export const unauthenticatedResponse = problemResponse(
  "Missing or invalid credentials.",
);

export const missingScopeResponse = problemResponse(
  "The credentials lack the scope this needs.",
);

const userBody = {
  content: { "application/json": { schema: User } },
};

export const instanceRoute = createRoute({
  method: "get",
  path: "/api/v1/instance",
  operationId: "getInstance",
  responses: {
    200: {
      description: "Public information about this instance.",
      content: { "application/json": { schema: Instance } },
    },
  },
});

export const setupRoute = createRoute({
  method: "post",
  path: "/api/v1/setup",
  operationId: "completeSetup",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: SetupRequest } },
    },
  },
  responses: {
    201: {
      description:
        "The workspace and its break-glass admin exist, and the response sets a session cookie for the admin.",
      ...userBody,
    },
    400: validationResponse,
    403: problemResponse("The setup token is wrong."),
    404: problemResponse("Setup is already complete."),
    429: retryAfterProblemResponse(
      "Too many wrong setup tokens from this address. The `Retry-After` header gives the number of seconds to wait.",
    ),
  },
});

export const loginRoute = createRoute({
  method: "post",
  path: "/api/v1/auth/login",
  operationId: "logIn",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: LoginRequest } },
    },
  },
  responses: {
    200: {
      description: "Signed in. The response sets a session cookie.",
      ...userBody,
    },
    400: validationResponse,
    401: problemResponse(
      "invalid-credentials: the email, password, or code is wrong, or the account may not sign in with a password. totp-required: the account has two-factor authentication on, so send the request again with `code`.",
    ),
    403: problemResponse("The origin does not match."),
    429: retryAfterProblemResponse(
      "Too many failed sign-ins for this email, from this address, or with this known browser cookie. Retry after the `Retry-After` header. `detail` says how many minutes that is.",
    ),
  },
});

export const SignInLinkPreview = z
  .object({ email: Email })
  .openapi("SignInLinkPreview");
export type SignInLinkPreview = z.infer<typeof SignInLinkPreview>;

const signInLinkParams = z.object({ token: z.string().min(1) });

export const LinkToken = z
  .object({
    token: z.string().min(1).openapi({
      description: "The token after `#token=` in the link.",
    }),
  })
  .openapi("LinkToken");

export const linkTokenRequest = {
  body: {
    required: true,
    content: { "application/json": { schema: LinkToken } },
  },
} as const;

const unusableSignInLinkResponse = problemResponse(
  "The link is unknown, used, or expired, or its admin is no longer an active admin.",
);

export const getSignInLinkRoute = createRoute({
  ...deprecatedOperation("previewSignInLink"),
  method: "get",
  path: "/api/v1/sign-in-links/{token}",
  operationId: "getSignInLink",
  request: { params: signInLinkParams },
  responses: {
    200: {
      description:
        "The admin this sign-in link signs in as. Reading it does not use the link.",
      content: { "application/json": { schema: SignInLinkPreview } },
    },
    404: unusableSignInLinkResponse,
  },
});

export const signInWithLinkRoute = createRoute({
  ...deprecatedOperation("signInWithLinkToken"),
  method: "post",
  path: "/api/v1/sign-in-links/{token}",
  operationId: "signInWithLink",
  request: { params: signInLinkParams },
  responses: {
    200: {
      description:
        "Signed in. The link is used up, and the response sets a session cookie.",
      ...userBody,
    },
    403: problemResponse("The origin does not match."),
    404: unusableSignInLinkResponse,
  },
});

export const previewSignInLinkRoute = createRoute({
  method: "post",
  path: "/api/v1/sign-in-link-preview",
  operationId: "previewSignInLink",
  request: linkTokenRequest,
  responses: {
    ...getSignInLinkRoute.responses,
    400: validationResponse,
    403: problemResponse("The origin does not match."),
  },
});

export const signInWithLinkTokenRoute = createRoute({
  method: "post",
  path: "/api/v1/auth/sign-in-link",
  operationId: "signInWithLinkToken",
  request: linkTokenRequest,
  responses: { ...signInWithLinkRoute.responses, 400: validationResponse },
});

export const logoutRoute = createRoute({
  method: "post",
  path: "/api/v1/auth/logout",
  operationId: "logOut",
  responses: {
    204: { description: "The session is ended and its cookie cleared." },
    403: problemResponse("The origin does not match."),
  },
});

export const humansOnlyResponse = problemResponse(
  "The caller is an agent, or the credentials lack the scope this needs.",
);

export const sessionOnlyResponse = problemResponse(
  "The caller is an agent or used a token instead of a session, or the origin does not match.",
);

export const listTokensRoute = createRoute({
  method: "get",
  path: "/api/v1/me/tokens",
  operationId: "listPersonalAccessTokens",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "The caller's active personal access tokens.",
      content: {
        "application/json": { schema: page(PersonalAccessToken) },
      },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const createTokenRoute = createRoute({
  method: "post",
  path: "/api/v1/me/tokens",
  operationId: "createPersonalAccessToken",
  security: sessionOnly,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreatePersonalAccessToken } },
    },
  },
  responses: {
    201: {
      description: "The token. Its secret appears only in this response.",
      content: { "application/json": { schema: CreatedPersonalAccessToken } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller is an agent or used a token instead of a session, a requested scope exceeds the caller's own, or the origin does not match.",
    ),
  },
});

export const revokeTokenRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/tokens/{id}",
  operationId: "revokePersonalAccessToken",
  security: sessionOnly,
  request: { params: z.object({ id: TokenId }) },
  responses: {
    204: { description: "The token is revoked." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
    404: problemResponse("No such active token belongs to the caller."),
  },
});
