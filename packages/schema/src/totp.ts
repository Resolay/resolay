import { createRoute, z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";
import {
  authenticated,
  humansOnlyResponse,
  SecondFactorCode,
  SignInPassword,
  sessionOnly,
  sessionOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import {
  problemResponse,
  retryAfterProblemResponse,
  validationResponse,
} from "./problem.ts";

export const TotpStatus = z
  .object({
    enabled: z.boolean().openapi({
      description: "Whether the caller has two-factor authentication on.",
    }),
    createdAt: z.iso.datetime().nullable().openapi({
      description:
        "When two-factor authentication was turned on. Null while it is off.",
    }),
    recoveryCodesRemaining: z.number().int().min(0).openapi({
      description: "How many of the caller's recovery codes are still unused.",
    }),
  })
  .openapi("TotpStatus");
export type TotpStatus = z.infer<typeof TotpStatus>;

export const StartTotpEnrollment = z
  .object({ password: SignInPassword })
  .openapi("StartTotpEnrollment");
export type StartTotpEnrollment = z.infer<typeof StartTotpEnrollment>;

export const TotpEnrollment = z
  .object({
    secret: z.string().openapi({
      description:
        "The new secret in base32, to type into an authenticator app by hand.",
    }),
    otpauthUri: z.string().openapi({
      description:
        "The `otpauth://totp/` URI of the secret, to show as a QR code.",
    }),
    enrollmentToken: z.string().openapi({
      description:
        "Send it with a code from the authenticator app to `PUT /api/v1/me/totp` within 10 minutes.",
    }),
  })
  .openapi("TotpEnrollment");
export type TotpEnrollment = z.infer<typeof TotpEnrollment>;

export const EnableTotp = z
  .object({
    enrollmentToken: z.string().min(1).max(1024),
    code: SecondFactorCode.openapi({
      description:
        "The current six-digit code from the authenticator app for the enrollment's secret.",
    }),
  })
  .openapi("EnableTotp");
export type EnableTotp = z.infer<typeof EnableTotp>;

export const DisableTotp = z
  .object({
    code: SecondFactorCode.openapi({
      description:
        "The current six-digit code from the authenticator app, or a recovery code. Spaces and hyphens are ignored.",
    }),
  })
  .openapi("DisableTotp");
export type DisableTotp = z.infer<typeof DisableTotp>;

export const RegenerateRecoveryCodes = z
  .object({
    code: SecondFactorCode.openapi({
      description:
        "The current six-digit code from the authenticator app. A recovery code is not accepted.",
    }),
  })
  .openapi("RegenerateRecoveryCodes");
export type RegenerateRecoveryCodes = z.infer<typeof RegenerateRecoveryCodes>;

export const RecoveryCodes = z
  .object({
    recoveryCodes: z.array(z.string()).openapi({
      description:
        "Ten recovery codes. Each one signs in once in place of a code from the authenticator app.",
    }),
  })
  .openapi("RecoveryCodes");
export type RecoveryCodes = z.infer<typeof RecoveryCodes>;

const totpEnabledResponse = problemResponse(
  "totp-enabled: two-factor authentication is already on.",
);

const wrongCodeLimitResponse = retryAfterProblemResponse(
  "Too many wrong codes for this account. Retry after the `Retry-After` header.",
);

export const getTotpRoute = createRoute({
  method: "get",
  path: "/api/v1/me/totp",
  operationId: "getTotp",
  security: authenticated,
  responses: {
    200: {
      description:
        "Whether the caller has two-factor authentication on, and how many recovery codes remain.",
      content: { "application/json": { schema: TotpStatus } },
    },
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const startTotpEnrollmentRoute = createRoute({
  method: "post",
  path: "/api/v1/me/totp/enrollment",
  operationId: "startTotpEnrollment",
  security: sessionOnly,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: StartTotpEnrollment } },
    },
  },
  responses: {
    200: {
      description:
        "A new secret for an authenticator app. Nothing is stored until `PUT /api/v1/me/totp` confirms a code from it.",
      content: { "application/json": { schema: TotpEnrollment } },
    },
    400: validationResponse,
    401: problemResponse(
      "unauthenticated: no session. invalid-credentials: the password is wrong, or the caller has no password and signs in only through single sign-on.",
    ),
    403: sessionOnlyResponse,
    409: totpEnabledResponse,
    429: retryAfterProblemResponse(
      "Too many wrong passwords for this account. Retry after the `Retry-After` header.",
    ),
  },
});

export const enableTotpRoute = createRoute({
  method: "put",
  path: "/api/v1/me/totp",
  operationId: "enableTotp",
  security: sessionOnly,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: EnableTotp } },
    },
  },
  responses: {
    200: {
      description:
        "Two-factor authentication is on. The recovery codes appear only in this response.",
      content: { "application/json": { schema: RecoveryCodes } },
    },
    400: {
      ...validationResponse,
      description:
        "The request failed validation, or the enrollment token is expired, damaged, or another person's, with the pointer `/enrollmentToken`.",
    },
    401: problemResponse(
      "unauthenticated: no session, or the session ended before the change was saved. invalid-credentials: the code does not match the enrollment's secret.",
    ),
    403: sessionOnlyResponse,
    409: totpEnabledResponse,
  },
});

export const disableTotpRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/totp",
  operationId: "disableTotp",
  security: sessionOnly,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: DisableTotp } },
    },
  },
  responses: {
    204: {
      description:
        "Two-factor authentication is off, and the recovery codes are deleted. Also the answer when it was already off.",
    },
    400: validationResponse,
    401: problemResponse(
      "unauthenticated: no session, or the session ended before the change was saved. invalid-credentials: the code is wrong or already used.",
    ),
    403: problemResponse(
      "The caller is an agent or used a token instead of a session, the origin does not match, or the caller is the break-glass admin, who keeps two-factor authentication on (`break-glass-protected`).",
    ),
    429: wrongCodeLimitResponse,
  },
});

export const regenerateRecoveryCodesRoute = createRoute({
  method: "post",
  path: "/api/v1/me/totp/recovery-codes",
  operationId: "regenerateRecoveryCodes",
  security: sessionOnly,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: RegenerateRecoveryCodes } },
    },
  },
  responses: {
    200: {
      description:
        "Ten new recovery codes, which replace all the previous ones. They appear only in this response.",
      content: { "application/json": { schema: RecoveryCodes } },
    },
    400: validationResponse,
    401: problemResponse(
      "unauthenticated: no session, or the session ended before the change was saved. invalid-credentials: the code is wrong, already used, or a recovery code, or two-factor authentication is off.",
    ),
    403: sessionOnlyResponse,
    429: wrongCodeLimitResponse,
  },
});

export const resetUserTotpRoute = createRoute({
  method: "delete",
  path: "/api/v1/users/{id}/totp",
  operationId: "resetUserTotp",
  security: sessionOnly,
  request: { params: z.object({ id: ActorId }) },
  responses: {
    204: {
      description:
        "The user's two-factor authentication is off and their recovery codes are deleted, so they sign in with their password alone and can turn it on again. Also the answer when it was already off.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller is not a workspace admin or used a token instead of a session, the origin does not match, the target is a workspace owner and the caller is not (`workspace-owner-required`), the target is the caller, who turns their own off with `DELETE /api/v1/me/totp`, or the target is the break-glass admin, whose two-factor authentication only the server CLI resets (`break-glass-protected`).",
    ),
    404: problemResponse("No such user."),
  },
});
