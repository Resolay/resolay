import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, Email, User, WorkspaceRole } from "./actors.ts";
import {
  authenticated,
  LocalLogin,
  NewAccount,
  unauthenticatedResponse,
} from "./auth.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";

export const InviteId = z.uuid().brand<"InviteId">().openapi("InviteId");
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
    passwordSignIn: z.boolean(),
  })
  .openapi("InvitePreview");
export type InvitePreview = z.infer<typeof InvitePreview>;

export const AcceptInvite = NewAccount.openapi("AcceptInvite");
export type AcceptInvite = z.infer<typeof AcceptInvite>;

export const ManagedUser = User.extend({
  singleSignOn: z.boolean().openapi({
    description:
      "Whether the person has a linked identity on an enabled identity provider.",
  }),
}).openapi("ManagedUser");
export type ManagedUser = z.infer<typeof ManagedUser>;

export const UpdateUser = z
  .object({ role: WorkspaceRole, deactivated: z.boolean() })
  .partial()
  .openapi("UpdateUser");
export type UpdateUser = z.infer<typeof UpdateUser>;

export const UpdateAuthPolicy = z
  .object({ localLogin: LocalLogin })
  .openapi("UpdateAuthPolicy");
export type UpdateAuthPolicy = z.infer<typeof UpdateAuthPolicy>;

export const AuthPolicy = UpdateAuthPolicy.extend({
  breakGlass: z.boolean().openapi({
    description:
      "Whether the server runs with RESOLAY_BREAK_GLASS=on. While it is on, admins may sign in with a password. While it is off, they may only when no identity provider is enabled.",
  }),
}).openapi("AuthPolicy");
export type AuthPolicy = z.infer<typeof AuthPolicy>;

export const adminOnlyResponse = problemResponse(
  "The caller is not a workspace admin, lacks the `admin` scope, or the origin does not match.",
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
      "local-login-disabled: the password policy does not accept a password for the invite's role. A member needs password sign-in open to everyone, and an admin needs RESOLAY_BREAK_GLASS=on, unless no identity provider is enabled. Otherwise the origin does not match.",
    ),
    404: problemResponse("The link is unknown, used, or expired."),
    409: problemResponse("The handle or email is already in use."),
  },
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
      content: { "application/json": { schema: page(ManagedUser) } },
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
        "The updated user. Deactivating ends the user's sessions and personal access tokens.",
      content: { "application/json": { schema: User } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller is not a workspace admin, the target is the break-glass admin, or the caller is changing their own role or deactivating themselves.",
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
      content: { "application/json": { schema: AuthPolicy } },
    },
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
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
      content: { "application/json": { schema: UpdateAuthPolicy } },
    },
  },
  responses: {
    200: {
      description: "The policy now in force.",
      content: { "application/json": { schema: AuthPolicy } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
    409: problemResponse(
      "sign-in-lockout: localLogin admins needs at least one enabled identity provider, or members would have no way to sign in.",
    ),
  },
});
