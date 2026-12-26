import { createRoute, z } from "@hono/zod-openapi";
import {
  ActorId,
  Email,
  User,
  WorkspaceRole,
  WorkspaceRoleWithOwner,
} from "./actors.ts";
import {
  authenticated,
  LinkToken,
  linkTokenRequest,
  NewAccount,
  PasswordSignIn,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { deprecatedOperation } from "./deprecation.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";

export const InviteId = brandedId("InviteId");
export type InviteId = z.infer<typeof InviteId>;

export const Invite = z
  .object({
    id: InviteId,
    email: Email,
    role: WorkspaceRole,
    createdById: ActorId,
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .openapi("Invite");
export type Invite = z.infer<typeof Invite>;

export const CreateInvite = z
  .object({ email: Email, role: WorkspaceRole.default("member") })
  .openapi("CreateInvite");
export type CreateInvite = z.infer<typeof CreateInvite>;

export const CreatedInvite = Invite.extend({
  url: z.url().openapi({
    description:
      "The link to share with the invitee. Its token appears only in this response.",
  }),
}).openapi("CreatedInvite");
export type CreatedInvite = z.infer<typeof CreatedInvite>;

export const InvitePreview = z
  .object({
    email: Email,
    role: WorkspaceRole,
    expiresAt: z.iso.datetime(),
    passwordSignIn: PasswordSignIn,
  })
  .openapi("InvitePreview");
export type InvitePreview = z.infer<typeof InvitePreview>;

export const AcceptInvite = NewAccount.openapi("AcceptInvite");
export type AcceptInvite = z.infer<typeof AcceptInvite>;

export const AcceptInviteWithToken = AcceptInvite.extend(
  LinkToken.shape,
).openapi("AcceptInviteWithToken");

export const ListedUser = User.extend({
  totpEnabled: z.boolean().openapi({
    description: "Whether the user has two-factor authentication on.",
  }),
}).openapi("ListedUser");
export type ListedUser = z.infer<typeof ListedUser>;

export const UpdateUser = z
  .object({
    role: WorkspaceRole.openapi({
      description:
        "`admin` leaves an owner an owner and makes a member an admin who is not an owner. A request that also has `workspaceRole` answers `400`.",
    }),
    workspaceRole: WorkspaceRoleWithOwner.openapi({
      description:
        "The role to give. Only an owner gives `owner`. A request that also has `role` answers `400`.",
    }),
    deactivated: z.boolean(),
  })
  .partial()
  .refine((change) => !("role" in change && "workspaceRole" in change), {
    error: "Send role or workspaceRole, not both.",
    path: ["workspaceRole"],
  })
  .openapi("UpdateUser");
export type UpdateUser = z.infer<typeof UpdateUser>;

export const AuthPolicy = z
  .object({ passwordSignIn: PasswordSignIn })
  .openapi("AuthPolicy");
export type AuthPolicy = z.infer<typeof AuthPolicy>;

export const AuthPolicyState = AuthPolicy.extend({
  passwordSessions: z
    .object({
      sessions: z.number().int().nonnegative(),
      people: z.number().int().nonnegative(),
      includesYours: z.boolean().openapi({
        description:
          "Whether the session that sent this request is one of them. `false` for a token.",
      }),
    })
    .openapi({
      description:
        "The sessions that turning password sign-in off ends: those opened with a password, and those whose way in is not stored.",
    }),
  canTurnOffPasswordSignIn: z.boolean().openapi({
    description:
      "Whether an active workspace owner has an identity at an enabled identity provider. While it is `false`, turning password sign-in off answers `sign-in-lockout`.",
  }),
}).openapi("AuthPolicyState");
export type AuthPolicyState = z.infer<typeof AuthPolicyState>;

export const UpdatedAuthPolicy = AuthPolicyState.extend({
  sessionsEnded: z.number().int().nonnegative().openapi({
    description:
      "The sessions that this request ended. More than 0 only when it turned password sign-in from on to off.",
  }),
}).openapi("UpdatedAuthPolicy");

export const adminOnlyResponse = problemResponse(
  "The caller is not a workspace admin, lacks the `admin` scope, or the origin does not match.",
);
export const ownerOnlyResponse = problemResponse(
  "The caller is not a workspace owner (`workspace-owner-required`), lacks the `admin` scope, or the origin does not match.",
);
const inviteTokenParams = z.object({ token: z.string().min(1) });

export const listInvitesRoute = createRoute({
  method: "get",
  path: "/api/v1/invites",
  operationId: "listInvites",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "Pending invites.",
      content: { "application/json": { schema: page(Invite) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
  },
});

export const createInviteRoute = createRoute({
  method: "post",
  path: "/api/v1/invites",
  operationId: "createInvite",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreateInvite } },
    },
  },
  responses: {
    201: {
      description: "The invite, valid for 7 days.",
      content: { "application/json": { schema: CreatedInvite } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
    409: problemResponse("A user with this email already exists."),
  },
});

export const deleteInviteRoute = createRoute({
  method: "delete",
  path: "/api/v1/invites/{id}",
  operationId: "deleteInvite",
  security: authenticated,
  request: { params: z.object({ id: InviteId }) },
  responses: {
    204: { description: "The invite is withdrawn." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
    404: problemResponse("No such pending invite."),
  },
});

export const getInviteRoute = createRoute({
  ...deprecatedOperation("previewInvite"),
  method: "get",
  path: "/api/v1/invite-tokens/{token}",
  operationId: "getInvite",
  request: { params: inviteTokenParams },
  responses: {
    200: {
      description: "The invite behind this link.",
      content: { "application/json": { schema: InvitePreview } },
    },
    404: problemResponse("The link is unknown, used, or expired."),
  },
});

export const acceptInviteRoute = createRoute({
  ...deprecatedOperation("acceptInviteWithToken"),
  method: "post",
  path: "/api/v1/invite-tokens/{token}/accept",
  operationId: "acceptInvite",
  request: {
    params: inviteTokenParams,
    body: {
      required: true,
      content: { "application/json": { schema: AcceptInvite } },
    },
  },
  responses: {
    201: {
      description:
        "The account exists, and the response sets a session cookie for it.",
      content: { "application/json": { schema: User } },
    },
    400: validationResponse,
    403: problemResponse(
      "local-login-disabled: password sign-in is off, so the invite is accepted through single sign-on. Otherwise the origin does not match.",
    ),
    404: problemResponse("The link is unknown, used, or expired."),
    409: problemResponse("The handle or email is already in use."),
  },
});

export const previewInviteRoute = createRoute({
  method: "post",
  path: "/api/v1/invite-preview",
  operationId: "previewInvite",
  request: linkTokenRequest,
  responses: {
    ...getInviteRoute.responses,
    400: validationResponse,
    403: problemResponse("The origin does not match."),
  },
});

export const acceptInviteWithTokenRoute = createRoute({
  method: "post",
  path: "/api/v1/auth/invite/accept",
  operationId: "acceptInviteWithToken",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: AcceptInviteWithToken } },
    },
  },
  responses: acceptInviteRoute.responses,
});

export const listUsersRoute = createRoute({
  method: "get",
  path: "/api/v1/users",
  operationId: "listUsers",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "Every user, active or deactivated.",
      content: { "application/json": { schema: page(ListedUser) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
  },
});

export const updateUserRoute = createRoute({
  method: "patch",
  path: "/api/v1/users/{id}",
  operationId: "updateUser",
  security: authenticated,
  request: {
    params: z.object({ id: ActorId }),
    body: {
      required: true,
      content: { "application/json": { schema: UpdateUser } },
    },
  },
  responses: {
    200: {
      description:
        "The updated user. Deactivating ends the user's sessions, personal access tokens, and OAuth connections, those that act as an agent included. Taking the workspace admin role ends the connections they approved that act as an agent. Neither reactivating the user nor giving the role back restores them.",
      content: { "application/json": { schema: User } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller is not a workspace admin, the target is a workspace owner and the caller is not (`workspace-owner-required`), the target is the break-glass admin, or the caller is changing their own role or deactivating themselves.",
    ),
    404: problemResponse("No such user."),
  },
});

export const getAuthPolicyRoute = createRoute({
  method: "get",
  path: "/api/v1/admin/auth-policy",
  operationId: "getAuthPolicy",
  security: authenticated,
  responses: {
    200: {
      description: "The policy in force.",
      content: { "application/json": { schema: AuthPolicyState } },
    },
    401: unauthenticatedResponse,
    403: ownerOnlyResponse,
  },
});

export const updateAuthPolicyRoute = createRoute({
  method: "patch",
  path: "/api/v1/admin/auth-policy",
  operationId: "updateAuthPolicy",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: AuthPolicy } },
    },
  },
  responses: {
    200: {
      description:
        "The policy now in force. Turning password sign-in from on to off ends, in the same request, every session in `passwordSessions`, the caller's own included. Sessions from single sign-on and from a sign-in link stay.",
      content: { "application/json": { schema: UpdatedAuthPolicy } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: ownerOnlyResponse,
    409: problemResponse(
      "sign-in-lockout: turning password sign-in off needs an enabled identity provider, and an active workspace owner with an identity at an enabled one. The `detail` says which is missing.",
    ),
  },
});
