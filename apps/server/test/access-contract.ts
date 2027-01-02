import {
  AgentToken,
  type authorizationServerMetadataRoute,
  ChatIntegration,
  ChatTarget,
  Commitment,
  CommitmentList,
  CreatedAdminOAuthClient,
  CreatedInvite,
  CreatedPersonalAccessToken,
  contractRoutes,
  Favorite,
  Initiative,
  InitiativeList,
  InitiativeOutcome,
  InitiativeTask,
  Label,
  LabelGroup,
  Milestone,
  MilestoneList,
  MilestoneTask,
  type mcpReadOnlyResourceMetadataRoute,
  type mcpReadOnlyRoute,
  type mcpResourceMetadataRoute,
  type mcpRoute,
  OAuthClientApproval,
  OAuthClientDocumentPreview,
  OAuthGrant,
  OidcIdentityProvider,
  Outcome,
  OutcomeUpdate,
  type oauthAuthorizeRoute,
  type oauthDecisionRoute,
  type oauthRegisterRoute,
  type oauthRevokeRoute,
  type oauthTokenRoute,
  type ProblemSlug,
  page,
  problemType,
  SamlIdentityProvider,
  SavedView,
  Scope,
  TaskTemplate,
  TeamDeletionPreview,
  User,
  ViewPreferences,
  WebhookWithSecret,
  WorkspaceView,
} from "@resolay/schema";
import { afterAll, expect } from "vitest";
import { z } from "zod";
import { issueSignInLink } from "../src/auth/sign-in-link.ts";
import { database, one } from "../src/db/client.ts";
import { deleteGitHubApp, findGitHubApp } from "../src/db/github.ts";
import { userIdentity } from "../src/db/schema.ts";
import { emailUnsubscribeToken } from "../src/email/unsubscribe-token.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { preparePushKeys } from "../src/push/vapid.ts";
import {
  appFor,
  type Credentials,
  publicUrl,
  secretKey,
  send,
  session,
} from "./client.ts";
import { stubLookup } from "./dns.ts";
import type { FakeOidcProvider } from "./fake-oidc-provider.ts";
import { fakeSamlIdp } from "./fake-saml-idp.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  createProject,
  invite,
  memberPassword,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  manifestFor,
  startGitHubWithApp,
  storeGitHubApp,
} from "./github-fixtures.ts";
import {
  approvedCode,
  consentRequest,
  exchange,
  issued,
} from "./oauth-flow.ts";
import {
  deviceOf,
  instanceKey,
  registration,
  subscribe,
} from "./push-fixtures.ts";
import type { Receiver } from "./receiver.ts";
import {
  act,
  addStatus,
  commentOn,
  inboxOf,
  newTask,
  statusIdOf,
} from "./task-fixtures.ts";
import { codeAt, enroll, passSteps, startEnrollment } from "./totp-fixtures.ts";

type SchemaRoute = (typeof contractRoutes)[number];
type OperationAddress<R> = R extends {
  method: infer Method extends string;
  path: infer Path extends string;
}
  ? `${Method} ${Path}`
  : never;
type RestAddress = OperationAddress<SchemaRoute>;
type AccessEntry = Access & { operation: RestAddress };
type DuplicateAddresses<T extends Record<string, AccessEntry>> = {
  [K in keyof T]: T[K]["operation"] extends T[Exclude<keyof T, K>]["operation"]
    ? K
    : never;
}[keyof T];

export function defineAccessContract<
  const T extends Record<string, AccessEntry>,
>(
  table: T &
    Record<
      Exclude<RestAddress, T[keyof T]["operation"]> | DuplicateAddresses<T>,
      never
    >,
): T {
  return table;
}

function operation<const Address extends RestAddress, A extends Access>(
  address: Address,
  access: A,
) {
  return { ...access, operation: address };
}

type AuthenticatedAccess = {
  credentials: "any" | "session";
  scope: Scope | null;
  actor: "any" | "people";
};

type AnonymousOutcome = { status: number; problem: ProblemSlug | null };

export type Access =
  | {
      credentials: "none";
      scope: null;
      actor: "any";
      anonymous: AnonymousOutcome;
    }
  | AuthenticatedAccess;

function publicAccess(status: number, problem: ProblemSlug | null = null) {
  return {
    credentials: "none",
    scope: null,
    actor: "any",
    anonymous: { status, problem },
  } as const;
}
const read = { credentials: "any", scope: "read", actor: "any" } as const;
const peopleRead = { ...read, actor: "people" } as const;
const writeTasks = { ...read, scope: "tasks:write" } as const;
const peopleWriteTasks = { ...writeTasks, actor: "people" } as const;
const writeComments = { ...read, scope: "comments:write" } as const;
const sessionRead = { ...peopleRead, credentials: "session" } as const;
const sessionWriteTasks = {
  ...peopleWriteTasks,
  credentials: "session",
} as const;
const admin = { ...read, scope: "admin" } as const;
const sessionAdmin = { ...sessionRead, scope: "admin" } as const;
const manageWebhooks = { ...read, scope: "webhooks:manage" } as const;

export const webhookKeyReach: readonly {
  scopes: readonly Scope[];
  reach: "refused" | "own teams" | "managed webhooks";
}[] = [
  { scopes: ["tasks:write"], reach: "refused" },
  { scopes: ["read"], reach: "refused" },
  { scopes: ["webhooks:manage"], reach: "refused" },
  { scopes: ["admin"], reach: "refused" },
  { scopes: ["read", "admin"], reach: "refused" },
  { scopes: ["webhooks:manage", "admin"], reach: "refused" },
  { scopes: ["read", "webhooks:manage"], reach: "own teams" },
  { scopes: ["read", "webhooks:manage", "admin"], reach: "managed webhooks" },
];

export const accessContract = defineAccessContract({
  getLiveness: operation("get /healthz", publicAccess(200)),
  getReadiness: operation("get /readyz", publicAccess(200)),
  getOpenApiDocument: operation("get /api/v1/openapi.json", publicAccess(200)),
  getInstance: operation("get /api/v1/instance", publicAccess(200)),
  completeSetup: operation(
    "post /api/v1/setup",
    publicAccess(404, "not-found"),
  ),
  logIn: operation("post /api/v1/auth/login", publicAccess(200)),
  logOut: operation("post /api/v1/auth/logout", publicAccess(204)),
  getSignInLink: operation(
    "get /api/v1/sign-in-links/{token}",
    publicAccess(200),
  ),
  signInWithLink: operation(
    "post /api/v1/sign-in-links/{token}",
    publicAccess(200),
  ),
  previewSignInLink: operation(
    "post /api/v1/sign-in-link-preview",
    publicAccess(200),
  ),
  signInWithLinkToken: operation(
    "post /api/v1/auth/sign-in-link",
    publicAccess(200),
  ),
  startSingleSignOn: operation(
    "get /api/v1/auth/sso/{slug}/start",
    publicAccess(302),
  ),
  finishSingleSignOn: operation(
    "get /api/v1/auth/sso/{slug}/callback",
    publicAccess(400, "sso-flow-missing"),
  ),
  startSamlSignOn: operation(
    "get /api/v1/auth/saml/{slug}/start",
    publicAccess(302),
  ),
  finishSamlSignOn: operation(
    "post /api/v1/auth/saml/{slug}/acs",
    publicAccess(302),
  ),
  finishSamlIdentityLink: operation(
    "get /api/v1/auth/saml/{slug}/link",
    publicAccess(400, "sso-flow-missing"),
  ),
  getSamlServiceProviderMetadata: operation(
    "get /api/v1/auth/saml/{slug}/metadata",
    publicAccess(200),
  ),
  getMe: operation("get /api/v1/me", read),
  updateMe: operation("patch /api/v1/me", sessionRead),
  listPersonalAccessTokens: operation("get /api/v1/me/tokens", peopleRead),
  createPersonalAccessToken: operation("post /api/v1/me/tokens", sessionRead),
  revokePersonalAccessToken: operation(
    "delete /api/v1/me/tokens/{id}",
    sessionRead,
  ),
  listLinkedIdentities: operation("get /api/v1/me/identities", peopleRead),
  startIdentityLink: operation(
    "post /api/v1/me/identities/{slug}/link",
    sessionRead,
  ),
  unlinkIdentity: operation("delete /api/v1/me/identities/{id}", sessionRead),
  getOAuthConsent: operation("get /api/v1/oauth/consent", sessionRead),
  listOAuthGrants: operation("get /api/v1/me/oauth-grants", sessionRead),
  revokeOAuthGrant: operation(
    "delete /api/v1/me/oauth-grants/{id}",
    sessionRead,
  ),
  getTotp: operation("get /api/v1/me/totp", peopleRead),
  enableTotp: operation("put /api/v1/me/totp", sessionRead),
  disableTotp: operation("delete /api/v1/me/totp", sessionRead),
  startTotpEnrollment: operation(
    "post /api/v1/me/totp/enrollment",
    sessionRead,
  ),
  regenerateRecoveryCodes: operation(
    "post /api/v1/me/totp/recovery-codes",
    sessionRead,
  ),
  listInvites: operation("get /api/v1/invites", admin),
  createInvite: operation("post /api/v1/invites", admin),
  deleteInvite: operation("delete /api/v1/invites/{id}", admin),
  getInvite: operation("get /api/v1/invite-tokens/{token}", publicAccess(200)),
  acceptInvite: operation(
    "post /api/v1/invite-tokens/{token}/accept",
    publicAccess(201),
  ),
  previewInvite: operation("post /api/v1/invite-preview", publicAccess(200)),
  acceptInviteWithToken: operation(
    "post /api/v1/auth/invite/accept",
    publicAccess(201),
  ),
  listUsers: operation("get /api/v1/users", admin),
  updateUser: operation("patch /api/v1/users/{id}", admin),
  resetUserTotp: operation("delete /api/v1/users/{id}/totp", sessionAdmin),
  getAuthPolicy: operation("get /api/v1/admin/auth-policy", admin),
  updateAuthPolicy: operation("patch /api/v1/admin/auth-policy", admin),
  approveOAuthClientDocument: operation(
    "post /api/v1/admin/oauth-client-approvals",
    admin,
  ),
  listOAuthClientApprovals: operation(
    "get /api/v1/admin/oauth-client-approvals",
    admin,
  ),
  disableOAuthClientApproval: operation(
    "patch /api/v1/admin/oauth-client-approvals/{id}",
    admin,
  ),
  getOAuthClientApproval: operation(
    "get /api/v1/admin/oauth-client-approvals/{id}",
    admin,
  ),
  previewOAuthClientApproval: operation(
    "post /api/v1/admin/oauth-client-approvals/preview",
    admin,
  ),
  getOAuthClientPolicy: operation(
    "get /api/v1/admin/oauth-client-policy",
    admin,
  ),
  updateOAuthClientPolicy: operation(
    "patch /api/v1/admin/oauth-client-policy",
    admin,
  ),
  listAdminOAuthClients: operation("get /api/v1/admin/oauth-clients", admin),
  registerAdminOAuthClient: operation(
    "post /api/v1/admin/oauth-clients",
    admin,
  ),
  getAdminOAuthClient: operation("get /api/v1/admin/oauth-clients/{id}", admin),
  updateAdminOAuthClient: operation(
    "patch /api/v1/admin/oauth-clients/{id}",
    admin,
  ),
  rotateAdminOAuthClientSecret: operation(
    "post /api/v1/admin/oauth-clients/{id}/rotate-secret",
    admin,
  ),
  getWorkspace: operation("get /api/v1/workspace", read),
  updateWorkspace: operation("patch /api/v1/workspace", admin),
  listAgents: operation("get /api/v1/agents", admin),
  createAgent: operation("post /api/v1/agents", admin),
  getAgent: operation("get /api/v1/agents/{id}", admin),
  updateAgent: operation("patch /api/v1/agents/{id}", admin),
  rotateAgentSecret: operation(
    "post /api/v1/agents/{id}/rotate-secret",
    sessionAdmin,
  ),
  listAgentOAuthGrants: operation(
    "get /api/v1/agents/{id}/oauth-grants",
    sessionAdmin,
  ),
  revokeAgentOAuthGrant: operation(
    "delete /api/v1/agents/{id}/oauth-grants/{grantId}",
    sessionAdmin,
  ),
  listAgentTokens: operation("get /api/v1/agents/{id}/tokens", admin),
  revokeAgentToken: operation(
    "delete /api/v1/agents/{id}/tokens/{tokenId}",
    sessionAdmin,
  ),
  getAgentWebhook: operation("get /api/v1/agents/{id}/webhook", admin),
  setAgentWebhook: operation("put /api/v1/agents/{id}/webhook", admin),
  deleteAgentWebhook: operation("delete /api/v1/agents/{id}/webhook", admin),
  listActors: operation("get /api/v1/actors", read),
  getActor: operation("get /api/v1/actors/{id}", read),
  listTeams: operation("get /api/v1/teams", read),
  createTeam: operation("post /api/v1/teams", peopleWriteTasks),
  getTeam: operation("get /api/v1/teams/{key}", read),
  deleteTeam: operation("post /api/v1/teams/{key}/delete", sessionWriteTasks),
  listDeletedTeams: operation("get /api/v1/deleted-teams", sessionRead),
  restoreTeam: operation(
    "post /api/v1/deleted-teams/{id}/restore",
    sessionWriteTasks,
  ),
  getTeamDeletionPreview: operation(
    "get /api/v1/teams/{key}/deletion-preview",
    sessionRead,
  ),
  updateTeam: operation("patch /api/v1/teams/{key}", writeTasks),
  listTeamMembers: operation("get /api/v1/teams/{key}/members", read),
  setTeamMember: operation(
    "put /api/v1/teams/{key}/members/{actorId}",
    writeTasks,
  ),
  removeTeamMember: operation(
    "delete /api/v1/teams/{key}/members/{actorId}",
    writeTasks,
  ),
  joinTeam: operation("post /api/v1/teams/{key}/join", sessionWriteTasks),
  listJoinableTeams: operation("get /api/v1/joinable-teams", sessionRead),
  listTeamStatuses: operation("get /api/v1/teams/{key}/statuses", read),
  createTeamStatus: operation("post /api/v1/teams/{key}/statuses", writeTasks),
  listProjects: operation("get /api/v1/projects", read),
  createProject: operation("post /api/v1/projects", peopleWriteTasks),
  getProject: operation("get /api/v1/projects/{key}", read),
  updateProject: operation("patch /api/v1/projects/{key}", writeTasks),
  listProjectMembers: operation("get /api/v1/projects/{key}/members", read),
  setProjectMember: operation(
    "put /api/v1/projects/{key}/members/{actorId}",
    writeTasks,
  ),
  removeProjectMember: operation(
    "delete /api/v1/projects/{key}/members/{actorId}",
    writeTasks,
  ),
  joinProject: operation("post /api/v1/projects/{key}/join", sessionWriteTasks),
  listStatuses: operation("get /api/v1/projects/{key}/statuses", read),
  createStatus: operation("post /api/v1/projects/{key}/statuses", writeTasks),
  updateStatus: operation("patch /api/v1/statuses/{id}", writeTasks),
  deleteStatus: operation("delete /api/v1/statuses/{id}", writeTasks),
  listLabelGroups: operation("get /api/v1/label-groups", read),
  createLabelGroup: operation("post /api/v1/label-groups", writeTasks),
  updateLabelGroup: operation("patch /api/v1/label-groups/{id}", writeTasks),
  listLabels: operation("get /api/v1/labels", read),
  createLabel: operation("post /api/v1/labels", writeTasks),
  updateLabel: operation("patch /api/v1/labels/{id}", writeTasks),
  deleteLabel: operation("delete /api/v1/labels/{id}", writeTasks),
  listOutcomeUpdates: operation("get /api/v1/outcomes/{id}/updates", read),
  createOutcomeUpdate: operation(
    "post /api/v1/outcomes/{id}/updates",
    writeTasks,
  ),
  editOutcomeUpdate: operation(
    "patch /api/v1/outcomes/{id}/updates/{updateId}",
    writeTasks,
  ),
  deleteOutcomeUpdate: operation(
    "delete /api/v1/outcomes/{id}/updates/{updateId}",
    writeTasks,
  ),
  setOutcomeUpdateReaction: operation(
    "put /api/v1/outcomes/{id}/updates/{updateId}/reactions",
    writeTasks,
  ),
  listOutcomes: operation("get /api/v1/outcomes", read),
  listInitiatives: operation("get /api/v1/outcomes/{id}/initiatives", read),
  createInitiative: operation(
    "post /api/v1/outcomes/{id}/initiatives",
    writeTasks,
  ),
  getInitiative: operation("get /api/v1/initiatives/{id}", read),
  updateInitiative: operation("patch /api/v1/initiatives/{id}", writeTasks),
  listInitiativeTasks: operation("get /api/v1/initiatives/{id}/tasks", read),
  getInitiativeTask: operation(
    "get /api/v1/initiatives/{id}/tasks/{taskId}",
    read,
  ),
  saveInitiativeTask: operation(
    "put /api/v1/initiatives/{id}/tasks/{taskId}",
    writeTasks,
  ),
  listInitiativeOutcomes: operation(
    "get /api/v1/initiatives/{id}/outcomes",
    read,
  ),
  getInitiativeOutcome: operation(
    "get /api/v1/initiatives/{id}/outcomes/{outcomeId}",
    read,
  ),
  saveInitiativeOutcome: operation(
    "put /api/v1/initiatives/{id}/outcomes/{outcomeId}",
    writeTasks,
  ),
  listMilestones: operation("get /api/v1/outcomes/{id}/milestones", read),
  createMilestone: operation(
    "post /api/v1/outcomes/{id}/milestones",
    writeTasks,
  ),
  getMilestone: operation("get /api/v1/milestones/{id}", read),
  updateMilestone: operation("patch /api/v1/milestones/{id}", writeTasks),
  listMilestoneTasks: operation("get /api/v1/milestones/{id}/tasks", read),
  getMilestoneTask: operation(
    "get /api/v1/milestones/{id}/tasks/{taskId}",
    read,
  ),
  saveMilestoneTask: operation(
    "put /api/v1/milestones/{id}/tasks/{taskId}",
    writeTasks,
  ),
  listCommitments: operation("get /api/v1/outcomes/{id}/commitments", read),
  createCommitment: operation(
    "post /api/v1/outcomes/{id}/commitments",
    writeTasks,
  ),
  getCommitment: operation(
    "get /api/v1/outcomes/{id}/commitments/{commitmentId}",
    read,
  ),
  settleCommitment: operation(
    "post /api/v1/outcomes/{id}/commitments/{commitmentId}/settle",
    writeTasks,
  ),
  getOutcome: operation("get /api/v1/outcomes/{id}", read),
  createOutcome: operation("post /api/v1/outcomes", writeTasks),
  updateOutcome: operation("patch /api/v1/outcomes/{id}", writeTasks),
  archiveOutcome: operation("post /api/v1/outcomes/{id}/archive", writeTasks),
  restoreOutcome: operation("post /api/v1/outcomes/{id}/restore", writeTasks),
  listActivityTasks: operation("get /api/v1/activity/tasks", read),
  listActivity: operation("get /api/v1/activity", read),
  listTasks: operation("get /api/v1/tasks", read),
  getAgentTaskCounts: operation("get /api/v1/agent-task-counts", read),
  listAgentTasks: operation("get /api/v1/agent-tasks", read),
  listTaskSpans: operation("get /api/v1/task-spans", read),
  createTask: operation("post /api/v1/tasks", writeTasks),
  getTask: operation("get /api/v1/tasks/{ref}", read),
  reorderTask: operation("patch /api/v1/teams/{key}/task-order", writeTasks),
  updateTask: operation("patch /api/v1/tasks/{ref}", writeTasks),
  archiveTask: operation("post /api/v1/tasks/{ref}/archive", writeTasks),
  restoreTask: operation("post /api/v1/tasks/{ref}/restore", writeTasks),
  setTaskArchiveState: operation(
    "post /api/v1/tasks/{ref}/archive-state",
    writeTasks,
  ),
  createDependency: operation(
    "post /api/v1/tasks/{ref}/dependencies",
    writeTasks,
  ),
  deleteDependency: operation(
    "delete /api/v1/tasks/{ref}/dependencies/{blockerRef}",
    writeTasks,
  ),
  getTaskTimeline: operation("get /api/v1/tasks/{ref}/timeline", read),
  getTaskGraph: operation("get /api/v1/tasks/{ref}/graph", read),
  listComments: operation("get /api/v1/tasks/{ref}/comments", read),
  createComment: operation("post /api/v1/tasks/{ref}/comments", writeComments),
  updateComment: operation("patch /api/v1/comments/{id}", writeComments),
  deleteComment: operation("delete /api/v1/comments/{id}", writeComments),
  resolveComment: operation(
    "post /api/v1/comments/{id}/resolve",
    writeComments,
  ),
  reopenComment: operation("post /api/v1/comments/{id}/reopen", writeComments),
  setCommentReaction: operation(
    "put /api/v1/comments/{id}/reactions",
    writeComments,
  ),
  listTaskSubscribers: operation("get /api/v1/tasks/{ref}/subscribers", read),
  subscribeToTask: operation(
    "put /api/v1/tasks/{ref}/subscribers/{userId}",
    writeTasks,
  ),
  unsubscribeFromTask: operation(
    "delete /api/v1/tasks/{ref}/subscribers/{userId}",
    writeTasks,
  ),
  listNotifications: operation("get /api/v1/notifications", peopleRead),
  updateNotification: operation(
    "patch /api/v1/notifications/{id}",
    peopleWriteTasks,
  ),
  archiveNotification: operation(
    "post /api/v1/notifications/{id}/archive",
    peopleWriteTasks,
  ),
  restoreNotification: operation(
    "post /api/v1/notifications/{id}/restore",
    peopleWriteTasks,
  ),
  readAllNotifications: operation(
    "post /api/v1/notifications/read-all",
    peopleWriteTasks,
  ),
  readTaskNotifications: operation(
    "post /api/v1/tasks/{ref}/notifications/read",
    peopleWriteTasks,
  ),
  archiveReadNotifications: operation(
    "post /api/v1/notifications/archive-read",
    peopleWriteTasks,
  ),
  listOutcomeNotices: operation("get /api/v1/outcome-notices", peopleRead),
  updateOutcomeNotice: operation(
    "patch /api/v1/outcome-notices/{id}",
    peopleWriteTasks,
  ),
  readAllOutcomeNotices: operation(
    "post /api/v1/outcome-notices/read-all",
    peopleWriteTasks,
  ),
  getNotificationSettings: operation(
    "get /api/v1/me/notification-settings",
    peopleRead,
  ),
  updateNotificationSettings: operation(
    "patch /api/v1/me/notification-settings",
    peopleWriteTasks,
  ),
  unsubscribeFromEmail: operation(
    "post /api/v1/email-unsubscribe",
    publicAccess(204),
  ),
  listPushSubscriptions: operation(
    "get /api/v1/me/push-subscriptions",
    peopleRead,
  ),
  createPushSubscription: operation(
    "post /api/v1/me/push-subscriptions",
    sessionWriteTasks,
  ),
  deletePushSubscription: operation(
    "delete /api/v1/me/push-subscriptions/{id}",
    peopleWriteTasks,
  ),
  testPushSubscriptions: operation(
    "post /api/v1/me/push-subscriptions/test",
    sessionWriteTasks,
  ),
  listTemplates: operation("get /api/v1/templates", read),
  createTemplate: operation("post /api/v1/templates", writeTasks),
  updateTemplate: operation("patch /api/v1/templates/{id}", writeTasks),
  deleteTemplate: operation("delete /api/v1/templates/{id}", writeTasks),
  previewWorkspaceView: operation("post /api/v1/workspace-views/preview", read),
  listWorkspaceViews: operation("get /api/v1/workspace-views", read),
  createWorkspaceView: operation("post /api/v1/workspace-views", writeTasks),
  getWorkspaceView: operation("get /api/v1/workspace-views/{id}", read),
  updateWorkspaceView: operation(
    "patch /api/v1/workspace-views/{id}",
    writeTasks,
  ),
  deleteWorkspaceView: operation(
    "delete /api/v1/workspace-views/{id}",
    writeTasks,
  ),
  listViews: operation("get /api/v1/views", read),
  createView: operation("post /api/v1/views", writeTasks),
  getView: operation("get /api/v1/views/{id}", read),
  updateView: operation("patch /api/v1/views/{id}", writeTasks),
  deleteView: operation("delete /api/v1/views/{id}", writeTasks),
  listViewPreferences: operation("get /api/v1/view-preferences", peopleRead),
  createViewPreferences: operation(
    "post /api/v1/view-preferences",
    peopleWriteTasks,
  ),
  updateViewPreferences: operation(
    "patch /api/v1/view-preferences/{id}",
    peopleWriteTasks,
  ),
  deleteViewPreferences: operation(
    "delete /api/v1/view-preferences/{id}",
    peopleWriteTasks,
  ),
  listFavorites: operation("get /api/v1/favorites", peopleRead),
  createFavorite: operation("post /api/v1/favorites", peopleWriteTasks),
  moveFavorite: operation("patch /api/v1/favorites/{id}", peopleWriteTasks),
  deleteFavorite: operation("delete /api/v1/favorites/{id}", peopleWriteTasks),
  listEvents: operation("get /api/v1/events", read),
  listWebhooks: operation("get /api/v1/webhooks", manageWebhooks),
  createWebhook: operation("post /api/v1/webhooks", manageWebhooks),
  getWebhook: operation("get /api/v1/webhooks/{id}", manageWebhooks),
  updateWebhook: operation("patch /api/v1/webhooks/{id}", manageWebhooks),
  deleteWebhook: operation("delete /api/v1/webhooks/{id}", manageWebhooks),
  rotateWebhookSecret: operation(
    "post /api/v1/webhooks/{id}/rotate-secret",
    manageWebhooks,
  ),
  listWebhookDeliveries: operation(
    "get /api/v1/webhooks/{id}/deliveries",
    manageWebhooks,
  ),
  replayWebhook: operation("post /api/v1/webhooks/{id}/replay", manageWebhooks),
  pingWebhook: operation("post /api/v1/webhooks/{id}/ping", manageWebhooks),
  listProjectChatIntegrations: operation(
    "get /api/v1/projects/{key}/chat-integrations",
    read,
  ),
  listTeamChatIntegrations: operation(
    "get /api/v1/teams/{key}/chat-integrations",
    read,
  ),
  createTeamChatIntegration: operation(
    "post /api/v1/teams/{key}/chat-integrations",
    writeTasks,
  ),
  createProjectChatIntegration: operation(
    "post /api/v1/projects/{key}/chat-integrations",
    writeTasks,
  ),
  listMyChatIntegrations: operation(
    "get /api/v1/me/chat-integrations",
    peopleRead,
  ),
  createMyChatIntegration: operation(
    "post /api/v1/me/chat-integrations",
    peopleWriteTasks,
  ),
  updateChatIntegration: operation(
    "patch /api/v1/chat-integrations/{id}",
    writeTasks,
  ),
  deleteChatIntegration: operation(
    "delete /api/v1/chat-integrations/{id}",
    writeTasks,
  ),
  pingChatIntegration: operation(
    "post /api/v1/chat-integrations/{id}/ping",
    writeTasks,
  ),
  listIdentityProviderPresets: operation(
    "get /api/v1/admin/identity-provider-presets",
    admin,
  ),
  listIdentityProviders: operation(
    "get /api/v1/admin/identity-providers",
    admin,
  ),
  createIdentityProvider: operation(
    "post /api/v1/admin/identity-providers",
    admin,
  ),
  updateIdentityProvider: operation(
    "patch /api/v1/admin/identity-providers/{id}",
    admin,
  ),
  deleteIdentityProvider: operation(
    "delete /api/v1/admin/identity-providers/{id}",
    admin,
  ),
  refreshIdentityProviderMetadata: operation(
    "post /api/v1/admin/identity-providers/{id}/refresh-metadata",
    admin,
  ),
  listConnectionEvents: operation("get /api/v1/connection-events", admin),
  listAuditEntries: operation("get /api/v1/audit-entries", admin),
  listAuditEntryTypes: operation("get /api/v1/audit-entry-types", admin),
  createGitHubManifest: operation(
    "post /api/v1/admin/github/manifest",
    sessionAdmin,
  ),
  connectGitHub: operation(
    "post /api/v1/admin/github/connection",
    sessionAdmin,
  ),
  getGitHubConnection: operation("get /api/v1/admin/github/connection", admin),
  replaceGitHubPrivateKey: operation(
    "put /api/v1/admin/github/connection/private-key",
    sessionAdmin,
  ),
  replaceGitHubWebhookSecret: operation(
    "post /api/v1/admin/github/connection/webhook-secret",
    sessionAdmin,
  ),
  disconnectGitHub: operation(
    "delete /api/v1/admin/github/connection",
    sessionAdmin,
  ),
});

export type OperationId = keyof typeof accessContract;
type RouteFor<K extends OperationId> = {
  [R in SchemaRoute as OperationAddress<R>]: R;
}[(typeof accessContract)[K]["operation"]] & { operationId: K };
type ContractRoute = SchemaRoute & { operationId: OperationId };

export const accessRoutes = contractRoutes.map((route): ContractRoute => {
  const id = route.operationId;
  if (!Object.hasOwn(accessContract, id))
    throw new Error(`No access contract for ${id}`);
  return { ...route, operationId: id as OperationId };
});

type Input<S> = S extends z.ZodType ? z.input<S> : never;
type RequestOf<R> = R extends { request: infer Request } ? Request : object;
type BodyOf<R, Media extends string> = R extends {
  body: { content: { [K in Media]: { schema: infer Schema } } };
}
  ? Input<Schema>
  : never;
type Field<R, K extends PropertyKey> = K extends keyof R ? Input<R[K]> : never;
type Part<K extends PropertyKey, Value> = [Value] extends [never]
  ? { [P in K]?: never }
  : { [P in K]: Value };
type Fixture<R> = Part<"params", Field<R, "params">> &
  Part<"query", Field<R, "query">> &
  Part<"headers", Field<R, "headers">> &
  Part<"body", BodyOf<R, "application/json">> &
  Part<"form", BodyOf<R, "application/x-www-form-urlencoded">>;

type RequestFixtures = {
  [K in OperationId]: Fixture<RequestOf<RouteFor<K>>>;
};

type AdministrativeOperationId = {
  [K in OperationId]: (typeof accessContract)[K]["scope"] extends
    | "admin"
    | "webhooks:manage"
    ? K
    : never;
}[OperationId];

const adminPath =
  /^\/api\/v1\/(invites|users|admin|webhooks|agents|connection-events|audit-entries|audit-entry-types)(\/|$)/;

export function administrativePathScope({
  method,
  path,
}: {
  method: string;
  path: string;
}): "admin" | "webhooks:manage" | undefined {
  const family = adminPath.exec(path)?.[1];
  if (family === "webhooks") return "webhooks:manage";
  if (family || (method === "patch" && path === "/api/v1/workspace"))
    return "admin";
  return undefined;
}

export const adminRoutes = accessRoutes.filter((route) => {
  const { scope } = accessContract[route.operationId];
  return (
    administrativePathScope(route) !== undefined ||
    scope === "admin" ||
    scope === "webhooks:manage"
  );
});

export const validBodies = {
  listInvites: undefined,
  createInvite: { email: "new@example.test" },
  deleteInvite: undefined,
  listUsers: undefined,
  updateUser: { role: "admin" },
  resetUserTotp: undefined,
  getAuthPolicy: undefined,
  updateAuthPolicy: { passwordSignIn: true },
  getOAuthClientPolicy: undefined,
  updateOAuthClientPolicy: { registeredClientsOnly: true },
  listAdminOAuthClients: undefined,
  registerAdminOAuthClient: {
    name: "Test client",
    redirectUris: ["https://client.example.test/callback"],
    tokenEndpointAuthMethod: "none",
    maximumAccess: "full",
  },
  getAdminOAuthClient: undefined,
  updateAdminOAuthClient: { maximumAccess: "read" },
  rotateAdminOAuthClientSecret: undefined,
  listOAuthClientApprovals: undefined,
  getOAuthClientApproval: undefined,
  disableOAuthClientApproval: { maximumAccess: "read" },
  previewOAuthClientApproval: {
    clientId: "https://client.example.test/client.json",
  },
  approveOAuthClientDocument: {
    preview: "sealed-preview",
    maximumAccess: "read",
  },
  updateWorkspace: { name: "Renamed" },
  listWebhooks: undefined,
  createWebhook: {
    resource: "workspace",
    url: "https://services.example.test/resolay",
  },
  getWebhook: undefined,
  updateWebhook: { description: "Renamed" },
  deleteWebhook: undefined,
  rotateWebhookSecret: undefined,
  listWebhookDeliveries: undefined,
  replayWebhook: { fromSeq: 1 },
  pingWebhook: undefined,
  listIdentityProviderPresets: undefined,
  listIdentityProviders: undefined,
  createIdentityProvider: {
    preset: "generic-oidc",
    slug: "generic",
    displayName: "Generic",
    fields: {
      issuer: "https://services.example.test/sso/",
      clientId: "resolay-client",
      clientSecret: "client-secret-value",
    },
  },
  updateIdentityProvider: { displayName: "Renamed" },
  refreshIdentityProviderMetadata: undefined,
  deleteIdentityProvider: undefined,
  listAgents: undefined,
  createAgent: { handle: "spawned", displayName: "Spawned" },
  getAgent: undefined,
  updateAgent: { displayName: "Renamed" },
  listAgentOAuthGrants: undefined,
  revokeAgentOAuthGrant: undefined,
  listAgentTokens: undefined,
  revokeAgentToken: undefined,
  rotateAgentSecret: undefined,
  getAgentWebhook: undefined,
  setAgentWebhook: { url: "https://services.example.test/agent" },
  deleteAgentWebhook: undefined,
  listConnectionEvents: undefined,
  listAuditEntries: undefined,
  listAuditEntryTypes: undefined,
  createGitHubManifest: {},
  connectGitHub: { code: "first-code", state: "state" },
  getGitHubConnection: undefined,
  replaceGitHubPrivateKey: { privateKey: "key" },
  replaceGitHubWebhookSecret: undefined,
  disconnectGitHub: undefined,
} satisfies {
  [K in AdministrativeOperationId]: RequestFixtures[K]["body"];
};

type ExcludedRoute =
  | typeof oauthTokenRoute
  | typeof oauthRevokeRoute
  | typeof oauthRegisterRoute
  | typeof oauthAuthorizeRoute
  | typeof oauthDecisionRoute
  | typeof mcpRoute
  | typeof mcpReadOnlyRoute
  | typeof mcpResourceMetadataRoute
  | typeof mcpReadOnlyResourceMetadataRoute
  | typeof authorizationServerMetadataRoute;

export const excludedOperations = {
  "post /oauth/token":
    "OAuth grant exchange uses protocol credentials and errors.",
  "post /oauth/revoke":
    "OAuth revocation uses protocol credentials and errors.",
  "post /oauth/register":
    "Dynamic client registration uses OAuth policy and errors.",
  "get /oauth/authorize": "OAuth authorization starts a browser redirect flow.",
  "post /oauth/authorize":
    "OAuth consent submits a browser form and redirects.",
  "post /mcp":
    "The MCP transport authenticates and dispatches JSON-RPC messages.",
  "post /mcp/readonly":
    "The read-only MCP transport applies JSON-RPC access rules.",
  "get /.well-known/oauth-protected-resource/mcp":
    "MCP discovery publishes protected resource metadata.",
  "get /.well-known/oauth-protected-resource/mcp/readonly":
    "Read-only MCP discovery publishes protected resource metadata.",
  "get /.well-known/oauth-authorization-server":
    "OAuth discovery publishes authorization server metadata.",
} satisfies Record<OperationAddress<ExcludedRoute>, string>;

const servicesHost = "services.example.test";
const probeEmail = "operator@example.test";
const projectBody = { name: "New project", key: "NEW" };
const color = "#3273dc";

export function stubAccessDns() {
  stubLookup(servicesHost, () => [{ address: "203.0.113.10", family: 4 }]);
}

async function seedAccessResources(
  workspace: Workspace,
  oidc: FakeOidcProvider,
  receiver: Receiver,
  initialAdminId: string,
) {
  const { app, admin, pool } = workspace;
  const { id: operatorId } = User.parse(
    (await send(app, "GET", "/api/v1/me", { as: admin })).body,
  );
  async function create<S extends z.ZodType>(
    path: string,
    body: unknown,
    schema: S,
    as = admin,
    method = "POST",
    status = 201,
  ): Promise<z.output<S>> {
    const sent = await send(app, method, path, { as, body });
    expect(sent.status, `${method} ${path}: ${JSON.stringify(sent.body)}`).toBe(
      status,
    );
    return schema.parse(sent.body);
  }

  const member = await addUser(
    workspace,
    "member",
    "member",
    "member@example.test",
  );
  const memberToRemove = await addUser(
    workspace,
    "remove",
    "member",
    "remove@example.test",
  );
  const userToPromote = await addUser(
    workspace,
    "promote",
    "member",
    "promote@example.test",
  );
  const notificationReaders = await Promise.all(
    ["read-all", "archive-read"].map((name) =>
      addUser(workspace, name, "member", `${name}@example.test`),
    ),
  );
  const agent = await addAgent(workspace, "probe-agent");
  const managedAgent = await addAgent(workspace, "managed-agent");
  const rotatingAgent = await addAgent(workspace, "rotating-agent");
  const agentCredential = await agentToken(workspace, agent);
  await agentToken(workspace, managedAgent, ["read"]);
  const agentTokenList = await send(
    app,
    "GET",
    `/api/v1/agents/${managedAgent.id}/tokens`,
    { as: admin },
  );
  const [managedToken] = page(AgentToken).parse(agentTokenList.body).data;
  if (!managedToken)
    throw new Error("Expected a live token on the managed agent");

  const agentGrant = await oauthToken(workspace, await adminId(workspace), {
    agentId: managedAgent.id,
  });

  const empty = await createProject(workspace, admin, "EMPTY");
  const preview = TeamDeletionPreview.parse(
    (
      await send(app, "GET", "/api/v1/teams/EMPTY/deletion-preview", {
        as: admin,
      })
    ).body,
  );
  const deleted = await createProject(workspace, admin, "DELETED");
  await pool.query(
    "update project set deleted_at = now(), deletion_deadline = now() + interval '720 hours', deletion_generation = 1 where id = $1",
    [deleted.id],
  );
  const project = await createProject(workspace, admin, "ACCESS");
  await setMember(workspace, project.key, member.id);
  await setMember(workspace, project.key, memberToRemove.id);
  for (const recipient of notificationReaders) {
    await setMember(workspace, project.key, recipient.id);
  }
  await setMember(workspace, project.key, agent.id, "admin");
  const template = await create(
    "/api/v1/templates",
    { name: "Edit", teamId: project.id },
    TaskTemplate,
  );
  const templateToDelete = await create(
    "/api/v1/templates",
    { name: "Delete", teamId: project.id },
    TaskTemplate,
  );
  const workspaceView = await create(
    "/api/v1/workspace-views",
    { name: "Personal" },
    WorkspaceView,
  );
  const savedView = await create(
    "/api/v1/views",
    { name: "Access", teamId: project.id, shared: true },
    SavedView,
  );
  const savedViewToDelete = await create(
    "/api/v1/views",
    { name: "Delete", teamId: project.id, shared: true },
    SavedView,
  );
  const outcome = await create(
    "/api/v1/outcomes",
    { name: "Access", leadTeamId: project.id },
    Outcome,
  );
  const postUpdate = (body: string) =>
    create(
      `/api/v1/outcomes/${outcome.id}/updates`,
      { body, health: "onTrack" },
      OutcomeUpdate,
    );
  const update = await postUpdate("Edit");
  const updateToDelete = await postUpdate("Delete");
  const outcomeToArchive = await create(
    "/api/v1/outcomes",
    { name: "Archive", leadTeamId: project.id },
    Outcome,
  );
  const archivedOutcome = await create(
    "/api/v1/outcomes",
    { name: "Restore", leadTeamId: project.id },
    Outcome,
  );
  await act(
    workspace,
    member.credentials,
    "POST",
    `/api/v1/outcomes/${outcome.id}/updates`,
    { health: "onTrack", body: "Ready for @operator" },
  );
  const outcomeNotices = await send(app, "GET", "/api/v1/outcome-notices", {
    as: admin,
  });
  expect(outcomeNotices.status, outcomeNotices.text).toBe(200);
  const [outcomeNotice] = (outcomeNotices.body as { data: { id: string }[] })
    .data;
  if (!outcomeNotice) throw new Error("Expected an outcome notice");
  await act(
    workspace,
    admin,
    "POST",
    `/api/v1/outcomes/${archivedOutcome.id}/archive`,
  );
  const task = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Access task",
  });
  const taskToArchive = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Task to archive",
  });
  const untouched = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Untouched task",
  });
  const taskToUnsubscribe = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Task to unsubscribe",
  });
  const blocker = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Blocker",
  });
  const archived = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Archived task",
  });
  await act(workspace, admin, "POST", `/api/v1/tasks/${archived.id}/archive`);
  const planned = await newTask(workspace, admin, {
    projectId: project.id,
    outcomeId: outcome.id,
    title: "Planned task",
  });
  const initiatives = `/api/v1/outcomes/${outcome.id}/initiatives`;
  const plan = {
    name: "Access",
    goal: "Access",
    ownerId: operatorId,
    targetOn: "2027-03-31",
    taskIds: [planned.id],
  };
  const initiativesTag = async () =>
    InitiativeList.parse(
      (await send(app, "GET", initiatives, { as: admin })).body,
    ).etag;
  const initiative = Initiative.parse(
    (
      await send(app, "POST", initiatives, {
        as: admin,
        body: plan,
        headers: {
          "Idempotency-Key": "seed",
          "If-Match": await initiativesTag(),
        },
      })
    ).body,
  );
  const newInitiative = {
    headers: { "idempotency-key": "probe", "if-match": await initiativesTag() },
    body: plan,
  };
  const plannedTask = { id: initiative.id, taskId: planned.id };
  const plannedPath = `/api/v1/initiatives/${initiative.id}/tasks/${planned.id}`;
  const plannedRead = await send(app, "GET", plannedPath, { as: admin });
  const { etag: plannedTag } = InitiativeTask.parse(plannedRead.body);
  const homeLink = { id: initiative.id, outcomeId: outcome.id };
  const homeLinkPath = `/api/v1/initiatives/${initiative.id}/outcomes/${outcome.id}`;
  const homeLinkRead = await send(app, "GET", homeLinkPath, { as: admin });
  const { etag: homeLinkTag } = InitiativeOutcome.parse(homeLinkRead.body);
  const milestones = `/api/v1/outcomes/${outcome.id}/milestones`;
  const milestonesTag = async () =>
    MilestoneList.parse(
      (await send(app, "GET", milestones, { as: admin })).body,
    ).etag;
  const ahead = { name: "Access", targetOn: "2027-03-31" };
  const milestone = Milestone.parse(
    (
      await send(app, "POST", milestones, {
        as: admin,
        body: { ...ahead, taskIds: [planned.id] },
        headers: {
          "Idempotency-Key": "seed milestone",
          "If-Match": await milestonesTag(),
        },
      })
    ).body,
  );
  const inMilestone = { id: milestone.id, taskId: planned.id };
  const inMilestonePath = `/api/v1/milestones/${milestone.id}/tasks/${planned.id}`;
  const inMilestoneRead = await send(app, "GET", inMilestonePath, {
    as: admin,
  });
  const { etag: inMilestoneTag } = MilestoneTask.parse(inMilestoneRead.body);
  const free = await newTask(workspace, admin, {
    projectId: project.id,
    outcomeId: outcome.id,
    title: "Task without a milestone",
  });
  const newMilestone = {
    headers: {
      "idempotency-key": "probe milestone",
      "if-match": await milestonesTag(),
    },
    body: { ...ahead, taskIds: [free.id] },
  };
  const commitments = `/api/v1/outcomes/${outcome.id}/commitments`;
  const commitmentsTag = async () =>
    CommitmentList.parse(
      (await send(app, "GET", commitments, { as: admin })).body,
    ).etag;
  const promise = { text: "Keep access open" };
  const commitment = Commitment.parse(
    (
      await send(app, "POST", commitments, {
        as: admin,
        body: promise,
        headers: {
          "Idempotency-Key": "seed commitment",
          "If-Match": await commitmentsTag(),
        },
      })
    ).body,
  );
  const newCommitment = {
    headers: {
      "idempotency-key": "probe commitment",
      "if-match": await commitmentsTag(),
    },
    body: promise,
  };
  const existingBlocker = await newTask(workspace, admin, {
    projectId: project.id,
    title: "Existing blocker",
  });
  await act(workspace, admin, "POST", `/api/v1/tasks/${task.id}/dependencies`, {
    blockerId: existingBlocker.id,
  });
  const comment = await commentOn(workspace, admin, task.id, "Fixture comment");
  const commentToDelete = await commentOn(
    workspace,
    admin,
    task.id,
    "Delete fixture comment",
  );
  for (const title of ["Read", "Archive"]) {
    await newTask(workspace, member.credentials, {
      projectId: project.id,
      title,
      assigneeId: operatorId,
    });
  }
  for (const recipient of notificationReaders) {
    await newTask(workspace, member.credentials, {
      projectId: project.id,
      title: `Notification for ${recipient.id}`,
      assigneeId: recipient.id,
    });
  }
  await fanOut(database(pool));
  const bulkNotifications = await Promise.all(
    notificationReaders.map(async (recipient) => {
      const [notification] = await inboxOf(workspace, recipient.credentials);
      if (!notification) throw new Error("Expected an assignment notification");
      return {
        notification,
        credentials: await personalToken(workspace, recipient.credentials, [
          "tasks:write",
        ]),
      };
    }),
  );
  const [readAllNotification, archiveReadNotification] = bulkNotifications;
  if (!readAllNotification || !archiveReadNotification)
    throw new Error("Expected bulk notification fixtures");
  const markedRead = await send(
    app,
    "PATCH",
    `/api/v1/notifications/${archiveReadNotification.notification.id}`,
    { as: archiveReadNotification.credentials, body: { read: true } },
  );
  expect(markedRead.status, JSON.stringify(markedRead.body)).toBe(200);
  const [archive, inbox] = await inboxOf(workspace, admin);
  if (!archive || !inbox)
    throw new Error("Expected two assignment notifications");
  const status = await addStatus(
    workspace,
    project.key,
    "Access status",
    "started",
  );
  const statusToDelete = await addStatus(
    workspace,
    project.key,
    "Delete status",
    "started",
  );
  const moveTo = await statusIdOf(workspace, project.key, "started");
  const labelGroup = await create(
    "/api/v1/label-groups",
    { name: "Fixture group", projectId: project.id },
    LabelGroup,
  );
  const label = await create(
    "/api/v1/labels",
    {
      name: "Fixture label",
      color,
      projectId: project.id,
      groupId: labelGroup.id,
    },
    Label,
  );
  const labelToDelete = await create(
    "/api/v1/labels",
    { name: "Delete label", color, projectId: project.id },
    Label,
  );

  const webhook = await create(
    "/api/v1/webhooks",
    { resource: "workspace", url: receiver.url },
    WebhookWithSecret,
  );
  const webhookToDelete = await create(
    "/api/v1/webhooks",
    {
      resource: "workspace",
      url: new URL("/delete-webhook", receiver.url).href,
    },
    WebhookWithSecret,
  );
  for (const agent of [managedAgent, rotatingAgent]) {
    await create(
      `/api/v1/agents/${agent.id}/webhook`,
      { url: receiver.url },
      z.unknown(),
      admin,
      "PUT",
    );
  }
  const chatBody = {
    target: ChatTarget.parse(ChatTarget.options[0]),
    url: receiver.url,
  };
  const chat = await create(
    `/api/v1/projects/${project.key}/chat-integrations`,
    chatBody,
    ChatIntegration,
  );
  const chatToDelete = await create(
    `/api/v1/projects/${project.key}/chat-integrations`,
    { ...chatBody, url: new URL("/delete-chat", receiver.url).href },
    ChatIntegration,
  );

  const pending = await create(
    "/api/v1/invites",
    { email: "pending@example.test" },
    CreatedInvite,
  );
  const inviteToken = await invite(workspace, "lookup@example.test");
  const inviteTokenToAccept = await invite(workspace, "accept@example.test");
  const inviteTokenToAcceptInBody = await invite(
    workspace,
    "accept-in-body@example.test",
  );
  const db = database(pool);
  const signInToken = await issueSignInLink(db, operatorId);
  const signInTokenToUse = await issueSignInLink(db, initialAdminId);
  const secondAdmin = await addUser(
    workspace,
    "second-admin",
    "admin",
    "second-admin@example.test",
  );
  const signInTokenToUseInBody = await issueSignInLink(db, secondAdmin.id);
  const personalKey = await create(
    "/api/v1/me/tokens",
    {
      name: "Revocable key",
      scopes: ["read"],
    },
    CreatedPersonalAccessToken,
  );
  const callback = "https://client.example.test/callback";
  const managedClient = await create(
    "/api/v1/admin/oauth-clients",
    {
      ...validBodies.registerAdminOAuthClient,
      name: "Managed client",
      tokenEndpointAuthMethod: "client_secret_post",
    },
    CreatedAdminOAuthClient,
  );
  const grantClient = await create(
    "/api/v1/admin/oauth-clients",
    {
      ...validBodies.registerAdminOAuthClient,
      redirectUris: [callback],
      tokenEndpointAuthMethod: "client_secret_post",
    },
    CreatedAdminOAuthClient,
  );
  const { request: consent } = await consentRequest(
    app,
    admin,
    grantClient.id,
    {
      redirect_uri: callback,
    },
  );
  const { code, verifier } = await approvedCode(app, admin, grantClient.id, {
    redirect_uri: callback,
  });
  if (!grantClient.clientSecret)
    throw new Error("Expected a confidential client secret");
  issued(
    await exchange(app, grantClient.id, code, verifier, {
      redirect_uri: callback,
      client_secret: grantClient.clientSecret,
    }),
  );
  const grants = await send(app, "GET", "/api/v1/me/oauth-grants", {
    as: admin,
  });
  const [grant] = z
    .object({ data: z.array(OAuthGrant) })
    .parse(grants.body).data;
  if (!grant) throw new Error("Expected a revocable OAuth grant");

  const samlSlug = "saml";
  const idp = fakeSamlIdp({
    acsUrl: `${publicUrl.origin}/api/v1/auth/saml/${samlSlug}/acs`,
    entityId: `${publicUrl.origin}/api/v1/auth/saml/${samlSlug}/metadata`,
  });
  const saml = await create(
    "/api/v1/admin/identity-providers",
    {
      preset: "generic-saml",
      slug: samlSlug,
      displayName: "SAML provider",
      fields: { metadata: idp.metadata() },
    },
    SamlIdentityProvider,
  );
  const oidcSlug = "oidc";
  const oidcProvider = await create(
    "/api/v1/admin/identity-providers",
    {
      preset: "generic-oidc",
      slug: oidcSlug,
      displayName: "OIDC provider",
      fields: {
        issuer: oidc.issuer,
        clientId: oidc.clientId,
        clientSecret: oidc.clientSecret,
      },
    },
    OidcIdentityProvider,
  );
  const providerToDelete = await create(
    "/api/v1/admin/identity-providers",
    {
      preset: "generic-saml",
      slug: "delete-provider",
      displayName: "Provider to delete",
      fields: { metadata: idp.metadata() },
    },
    SamlIdentityProvider,
  );
  const identity = one(
    await db
      .insert(userIdentity)
      .values({
        userId: operatorId,
        providerId: oidcProvider.id,
        subject: "access-contract-user",
      })
      .returning({ id: userIdentity.id }),
  );

  const view = await create(
    "/api/v1/view-preferences",
    {
      type: "user",
      viewType: "myTasks",
      preferences: { taskGrouping: "priority" },
    },
    ViewPreferences,
  );
  const viewToDelete = await create(
    "/api/v1/view-preferences",
    {
      type: "user",
      viewType: "myTasksSubscribedTo",
      preferences: { taskGrouping: "priority" },
    },
    ViewPreferences,
  );
  const favorite = await create(
    "/api/v1/favorites",
    { type: "team", id: project.id },
    Favorite,
  );
  await preparePushKeys(db, secretKey);
  const vapidPublicKey = await instanceKey(workspace);
  const otherBrowser = session(
    await send(app, "POST", "/api/v1/auth/login", {
      body: { email: probeEmail, password: memberPassword },
    }),
  );
  const push = await subscribe(
    workspace,
    otherBrowser,
    deviceOf(receiver, "seeded"),
  );
  const pushBody = registration(deviceOf(receiver, "probe"), vapidPublicKey);

  return {
    operatorId,
    member,
    userToPromote,
    memberToRemove,
    managedAgent,
    agentGrant,
    rotatingAgent,
    agentCredential,
    managedToken,
    project,
    empty,
    preview,
    deleted,
    template,
    templateToDelete,
    workspaceView,
    savedView,
    savedViewToDelete,
    outcome,
    update,
    updateToDelete,
    outcomeToArchive,
    archivedOutcome,
    task,
    taskToArchive,
    untouched,
    taskToUnsubscribe,
    archived,
    blocker,
    existingBlocker,
    initiative,
    newInitiative,
    plannedTask,
    plannedTag,
    homeLink,
    homeLinkTag,
    milestone,
    newMilestone,
    inMilestone,
    inMilestoneTag,
    commitment,
    newCommitment,
    comment,
    commentToDelete,
    inbox,
    archive,
    outcomeNotice,
    readAllNotification,
    archiveReadNotification,
    status,
    statusToDelete,
    moveTo,
    labelGroup,
    label,
    labelToDelete,
    webhook,
    webhookToDelete,
    chat,
    chatToDelete,
    chatBody,
    pending,
    inviteToken,
    inviteTokenToAccept,
    inviteTokenToAcceptInBody,
    signInToken,
    signInTokenToUse,
    signInTokenToUseInBody,
    personalKey,
    grant,
    managedClient,
    consent,
    saml,
    oidcProvider,
    providerToDelete,
    identity,
    view,
    viewToDelete,
    favorite,
    push,
    pushBody,
  };
}

const servers: (() => void)[] = [];
afterAll(() => {
  for (const close of servers.splice(0)) close();
});

export async function accessWorkspace(
  oidc: FakeOidcProvider,
  receiver: Receiver,
) {
  const base = await setUpWorkspace();
  const operator = await addUser(base, "operator", "admin", probeEmail);
  const clock = { now: new Date() };
  const hosted = await startGitHubWithApp({
    now: () => clock.now.getTime(),
    finish: (close) => servers.push(close),
  });
  const workspace = {
    ...base,
    admin: operator.credentials,
    app: appFor(base, {
      now: () => clock.now,
      githubApiUrl: hosted.github.url,
    }),
    clock,
  };
  const db = database(base.pool);
  const connected = async () => {
    if (!(await findGitHubApp(db))) await storeGitHubApp(base, hosted.pem);
  };
  const resources = await seedAccessResources(
    workspace,
    oidc,
    receiver,
    await adminId(base),
  );
  const exact = new Map<Scope, Credentials>();
  const missing = new Map<Scope, Credentials>();
  for (const scope of Scope.options) {
    exact.set(
      scope,
      await personalToken(
        workspace,
        workspace.admin,
        scope === "webhooks:manage" ? ["read", scope, "admin"] : [scope],
      ),
    );
    missing.set(
      scope,
      await personalToken(
        workspace,
        workspace.admin,
        Scope.options.filter((candidate) => candidate !== scope),
      ),
    );
  }
  const approvalAdmin = exact.get("admin");
  if (!approvalAdmin) throw new Error("Expected an admin key");
  const adminKey: Credentials = approvalAdmin;
  async function previewClient(name: string) {
    const clientId = new URL(`/${name}.json`, receiver.url).href;
    receiver.respondWith([
      {
        status: 200,
        headers: { "cache-control": "max-age=3600" },
        body: JSON.stringify({
          client_id: clientId,
          client_name: "Access contract client",
          redirect_uris: ["https://client.example.test/callback"],
        }),
      },
    ]);
    const preview = await send(
      workspace.app,
      "POST",
      "/api/v1/admin/oauth-client-approvals/preview",
      {
        as: adminKey,
        body: { clientId },
      },
    );
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    return {
      clientId,
      document: OAuthClientDocumentPreview.parse(preview.body),
    };
  }
  async function approvedClient(name: string) {
    const { document } = await previewClient(name);
    const approved = await send(
      workspace.app,
      "POST",
      "/api/v1/admin/oauth-client-approvals",
      {
        as: adminKey,
        body: { preview: document.preview },
      },
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    return OAuthClientApproval.parse(approved.body);
  }
  const approval = await approvedClient("get-client");
  const approvalToDisable = await approvedClient("disable-client");
  const { document } = await previewClient("approve-client");
  const clientId = new URL("/preview-client.json", receiver.url).href;
  const preparePreview = () =>
    receiver.respondWith([
      {
        status: 200,
        body: JSON.stringify({
          client_id: clientId,
          client_name: "Access contract client",
          redirect_uris: ["https://client.example.test/callback"],
        }),
      },
    ]);
  const enableSession = (
    await addUser(
      workspace,
      "totp-enable",
      "member",
      "totp-enable@example.test",
    )
  ).credentials;
  const enrollment = await startEnrollment(
    workspace,
    enableSession,
    memberPassword,
  );
  const recoverySession = (
    await addUser(
      workspace,
      "totp-recovery",
      "member",
      "totp-recovery@example.test",
    )
  ).credentials;
  const enrolledForRecovery = await enroll(
    workspace,
    recoverySession,
    memberPassword,
  );
  const disableSession = (
    await addUser(
      workspace,
      "totp-disable",
      "member",
      "totp-disable@example.test",
    )
  ).credentials;
  const enrolledForDisable = await enroll(
    workspace,
    disableSession,
    memberPassword,
  );
  passSteps(clock, 1);
  const fixtures = requestFixtures(resources, {
    approval,
    approvalToDisable,
    document,
    clientId,
    enableTotp: {
      enrollmentToken: enrollment.enrollmentToken,
      code: codeAt(enrollment.secret, clock.now),
    },
    regenerateRecoveryCodes: {
      code: codeAt(enrolledForRecovery.secret, clock.now),
    },
    disableTotp: { code: codeAt(enrolledForDisable.secret, clock.now) },
    connectGitHub: {
      code: validBodies.connectGitHub.code,
      state: (await manifestFor(workspace.app, workspace.admin)).state,
    },
    replaceGitHubPrivateKey: { privateKey: hosted.pem },
  });
  const probeSessions: Partial<Record<OperationId, Credentials>> = {
    enableTotp: enableSession,
    regenerateRecoveryCodes: recoverySession,
    disableTotp: disableSession,
  };
  const planner = await personalToken(workspace, workspace.admin, [
    "read",
    "tasks:write",
  ]);
  return {
    app: workspace.app,
    admin: workspace.admin,
    member: resources.member.credentials,
    agent: resources.agentCredential,
    exact,
    missing,
    fixtures,
    probeSessions,
    prepare: {
      previewOAuthClientApproval: preparePreview,
      connectGitHub: async () => {
        await deleteGitHubApp(db);
        hosted.codes.add(validBodies.connectGitHub.code);
      },
      getGitHubConnection: connected,
      replaceGitHubPrivateKey: connected,
      replaceGitHubWebhookSecret: connected,
    } as Partial<Record<OperationId, () => unknown>>,
    probeTokens: {
      createInitiative: planner,
      updateInitiative: planner,
      saveInitiativeTask: planner,
      saveInitiativeOutcome: planner,
      createMilestone: planner,
      updateMilestone: planner,
      saveMilestoneTask: planner,
      createCommitment: planner,
      settleCommitment: planner,
      readAllNotifications: resources.readAllNotification.credentials,
      archiveReadNotifications: resources.archiveReadNotification.credentials,
    } as Partial<Record<OperationId, Credentials>>,
  };
}

function requestFixtures(
  r: Awaited<ReturnType<typeof seedAccessResources>>,
  {
    approval,
    approvalToDisable,
    document,
    clientId,
    enableTotp,
    disableTotp,
    regenerateRecoveryCodes,
    connectGitHub,
    replaceGitHubPrivateKey,
  }: {
    approval: OAuthClientApproval;
    approvalToDisable: OAuthClientApproval;
    document: OAuthClientDocumentPreview;
    clientId: string;
    enableTotp: RequestFixtures["enableTotp"]["body"];
    disableTotp: RequestFixtures["disableTotp"]["body"];
    regenerateRecoveryCodes: RequestFixtures["regenerateRecoveryCodes"]["body"];
    connectGitHub: RequestFixtures["connectGitHub"]["body"];
    replaceGitHubPrivateKey: RequestFixtures["replaceGitHubPrivateKey"]["body"];
  },
) {
  const key = r.project.key;
  const ref = r.task.id;
  const projectId = r.project.id;
  const saml = { slug: r.saml.slug };
  const oidc = { slug: r.oidcProvider.slug };
  const webhook = { id: r.webhook.id };
  const agent = { id: r.managedAgent.id };
  const member = { id: r.member.id };
  const chat = { id: r.chat.id };
  const oauthClient = { id: r.managedClient.id };
  const approvalParams = { id: approval.id };
  const view = { id: r.view.id };

  return {
    getLiveness: {},
    getReadiness: {},
    getOpenApiDocument: {},
    getInstance: {},
    completeSetup: {
      body: {
        token: "setup-completed",
        workspaceName: "Access",
        admin: {
          handle: "installer",
          displayName: "Installer",
          email: "installer@example.test",
          password: memberPassword,
        },
      },
    },
    logIn: { body: { email: probeEmail, password: memberPassword } },
    logOut: {},
    getSignInLink: { params: { token: r.signInToken } },
    signInWithLink: { params: { token: r.signInTokenToUse } },
    previewSignInLink: { body: { token: r.signInToken } },
    signInWithLinkToken: { body: { token: r.signInTokenToUseInBody } },
    startSingleSignOn: { params: oidc, query: {} },
    finishSingleSignOn: { params: oidc, query: {} },
    startSamlSignOn: { params: saml, query: {} },
    finishSamlSignOn: { params: saml, form: { SAMLResponse: "c2FtbA==" } },
    finishSamlIdentityLink: { params: saml },
    getSamlServiceProviderMetadata: { params: saml },
    getMe: {},
    updateMe: { body: { displayName: "Updated name" } },
    listPersonalAccessTokens: { query: {} },
    createPersonalAccessToken: { body: { name: "New key", scopes: ["read"] } },
    revokePersonalAccessToken: { params: { id: r.personalKey.id } },
    listLinkedIdentities: { query: {} },
    startIdentityLink: { params: saml },
    unlinkIdentity: { params: { id: r.identity.id } },
    getOAuthConsent: { query: { request: r.consent } },
    listOAuthGrants: {},
    revokeOAuthGrant: { params: { id: r.grant.id } },
    getTotp: {},
    startTotpEnrollment: { body: { password: memberPassword } },
    enableTotp: { body: enableTotp },
    disableTotp: { body: disableTotp },
    regenerateRecoveryCodes: { body: regenerateRecoveryCodes },
    listInvites: { query: {} },
    createInvite: { body: validBodies.createInvite },
    deleteInvite: { params: { id: r.pending.id } },
    getInvite: { params: { token: r.inviteToken } },
    acceptInvite: {
      params: { token: r.inviteTokenToAccept },
      body: {
        handle: "invited",
        displayName: "Invited",
        password: memberPassword,
      },
    },
    previewInvite: { body: { token: r.inviteToken } },
    acceptInviteWithToken: {
      body: {
        token: r.inviteTokenToAcceptInBody,
        handle: "invited-in-body",
        displayName: "Invited",
        password: memberPassword,
      },
    },
    listUsers: { query: {} },
    updateUser: {
      params: { id: r.userToPromote.id },
      body: validBodies.updateUser,
    },
    resetUserTotp: { params: { id: r.userToPromote.id } },
    getAuthPolicy: {},
    updateAuthPolicy: { body: validBodies.updateAuthPolicy },
    approveOAuthClientDocument: {
      body: {
        ...validBodies.approveOAuthClientDocument,
        preview: document.preview,
      },
    },
    disableOAuthClientApproval: {
      params: { id: approvalToDisable.id },
      body: validBodies.disableOAuthClientApproval,
    },
    getOAuthClientApproval: { params: approvalParams },
    listOAuthClientApprovals: { query: {} },
    previewOAuthClientApproval: { body: { clientId } },
    getOAuthClientPolicy: {},
    updateOAuthClientPolicy: { body: validBodies.updateOAuthClientPolicy },
    listAdminOAuthClients: { query: {} },
    registerAdminOAuthClient: { body: validBodies.registerAdminOAuthClient },
    getAdminOAuthClient: { params: oauthClient },
    updateAdminOAuthClient: {
      params: oauthClient,
      body: validBodies.updateAdminOAuthClient,
    },
    rotateAdminOAuthClientSecret: { params: oauthClient },
    getWorkspace: {},
    updateWorkspace: { body: validBodies.updateWorkspace },
    listAgents: { query: {} },
    createAgent: { body: validBodies.createAgent },
    getAgent: { params: agent },
    updateAgent: { params: agent, body: validBodies.updateAgent },
    rotateAgentSecret: { params: { id: r.rotatingAgent.id } },
    listAgentOAuthGrants: { params: agent, query: {} },
    revokeAgentOAuthGrant: {
      params: { ...agent, grantId: r.agentGrant.grantId },
    },
    listAgentTokens: { params: agent, query: {} },
    revokeAgentToken: { params: { ...agent, tokenId: r.managedToken.id } },
    getAgentWebhook: { params: agent },
    setAgentWebhook: { params: agent, body: validBodies.setAgentWebhook },
    deleteAgentWebhook: { params: { id: r.rotatingAgent.id } },
    listActors: { query: {} },
    getActor: { params: member },
    listTeams: { query: {} },
    createTeam: { body: { name: "New team", key: "NEWT" } },
    getTeam: { params: { key } },
    getTeamDeletionPreview: { params: { key } },
    deleteTeam: {
      params: { key: r.empty.key },
      headers: { "idempotency-key": "delete" },
      body: { key: r.empty.key, token: r.preview.token },
    },
    listDeletedTeams: { query: {} },
    restoreTeam: {
      params: { id: r.deleted.id },
      headers: { "idempotency-key": "restore" },
      body: { generation: 1 },
    },
    updateTeam: { params: { key }, body: { name: "Renamed access team" } },
    listTeamMembers: { params: { key }, query: {} },
    setTeamMember: {
      params: { key, actorId: r.member.id },
      body: { role: "member" },
    },
    removeTeamMember: { params: { key, actorId: r.member.id } },
    joinTeam: { params: { key } },
    listJoinableTeams: { query: {} },
    listTeamStatuses: { params: { key } },
    createTeamStatus: {
      params: { key },
      body: { name: "Probe team status", color, type: "started" },
    },
    listProjects: { query: {} },
    createProject: { body: projectBody },
    getProject: { params: { key } },
    updateProject: {
      params: { key },
      body: { name: "Renamed access project" },
    },
    listProjectMembers: { params: { key }, query: {} },
    setProjectMember: {
      params: { key, actorId: r.member.id },
      body: { role: "member" },
    },
    removeProjectMember: { params: { key, actorId: r.memberToRemove.id } },
    joinProject: { params: { key } },
    listStatuses: { params: { key } },
    createStatus: {
      params: { key },
      body: { name: "Probe status", color, type: "started" },
    },
    updateStatus: {
      params: { id: r.status.id },
      body: { name: "Renamed status" },
    },
    deleteStatus: {
      params: { id: r.statusToDelete.id },
      query: { moveTo: r.moveTo },
    },
    listLabelGroups: { query: {} },
    createLabelGroup: { body: { name: "Probe group", projectId } },
    updateLabelGroup: {
      params: { id: r.labelGroup.id },
      body: { name: "Renamed group" },
    },
    listLabels: { query: {} },
    createLabel: { body: { name: "Probe label", projectId, color } },
    updateLabel: {
      params: { id: r.label.id },
      body: { name: "Renamed label" },
    },
    deleteLabel: { params: { id: r.labelToDelete.id } },
    listOutcomeUpdates: { params: { id: r.outcome.id }, query: {} },
    createOutcomeUpdate: {
      params: { id: r.outcome.id },
      headers: {},
      body: { body: "Ready", health: "onTrack" },
    },
    editOutcomeUpdate: {
      params: { id: r.outcome.id, updateId: r.update.id },
      headers: { "if-match": '"1"' },
      body: { body: "Edited" },
    },
    deleteOutcomeUpdate: {
      params: { id: r.outcome.id, updateId: r.updateToDelete.id },
      headers: { "if-match": '"1"' },
    },
    setOutcomeUpdateReaction: {
      params: { id: r.outcome.id, updateId: r.update.id },
      body: { emoji: "👍", active: true },
    },
    listOutcomes: { query: {} },
    listInitiatives: { params: { id: r.outcome.id }, query: {} },
    createInitiative: {
      params: { id: r.outcome.id },
      ...r.newInitiative,
    },
    getInitiative: { params: { id: r.initiative.id } },
    updateInitiative: {
      params: { id: r.initiative.id },
      headers: {
        "idempotency-key": "probe edit",
        "if-match": r.initiative.etag,
      },
      body: { name: "Updated" },
    },
    listInitiativeTasks: { params: { id: r.initiative.id }, query: {} },
    getInitiativeTask: { params: r.plannedTask },
    saveInitiativeTask: {
      params: r.plannedTask,
      headers: { "idempotency-key": "probe-task", "if-match": r.plannedTag },
      body: { included: false },
    },
    listInitiativeOutcomes: { params: { id: r.initiative.id }, query: {} },
    getInitiativeOutcome: { params: r.homeLink },
    saveInitiativeOutcome: {
      params: r.homeLink,
      headers: { "idempotency-key": "probe-link", "if-match": r.homeLinkTag },
      body: { linked: true },
    },
    listMilestones: { params: { id: r.outcome.id }, query: {} },
    createMilestone: { params: { id: r.outcome.id }, ...r.newMilestone },
    getMilestone: { params: { id: r.milestone.id } },
    updateMilestone: {
      params: { id: r.milestone.id },
      headers: {
        "idempotency-key": "probe milestone edit",
        "if-match": r.milestone.etag,
      },
      body: { name: "Updated" },
    },
    listMilestoneTasks: { params: { id: r.milestone.id }, query: {} },
    getMilestoneTask: { params: r.inMilestone },
    saveMilestoneTask: {
      params: r.inMilestone,
      headers: {
        "idempotency-key": "probe milestone task",
        "if-match": r.inMilestoneTag,
      },
      body: { included: false },
    },
    listCommitments: { params: { id: r.outcome.id }, query: {} },
    createCommitment: { params: { id: r.outcome.id }, ...r.newCommitment },
    getCommitment: {
      params: { id: r.outcome.id, commitmentId: r.commitment.id },
    },
    settleCommitment: {
      params: { id: r.outcome.id, commitmentId: r.commitment.id },
      headers: {
        "idempotency-key": "probe settlement",
        "if-match": r.commitment.etag,
      },
      body: { settlement: "Done" },
    },
    getOutcome: { params: { id: r.outcome.id }, query: {} },
    createOutcome: {
      headers: {},
      body: { name: "Probe", leadTeamId: projectId },
    },
    updateOutcome: {
      params: { id: r.outcome.id },
      headers: {},
      body: { name: "Updated" },
    },
    archiveOutcome: { params: { id: r.outcomeToArchive.id } },
    restoreOutcome: { params: { id: r.archivedOutcome.id } },
    listActivityTasks: {
      query: { mode: "report", since: new Date().toISOString() },
    },
    listActivity: { query: { actorId: r.operatorId, kind: ["created"] } },
    listTasks: { query: {} },
    getAgentTaskCounts: {},
    listAgentTasks: { query: {} },
    listTaskSpans: { query: { since: new Date().toISOString() } },
    createTask: { headers: {}, body: { title: "Probe task", projectId } },
    getTask: { params: { ref }, query: {} },
    reorderTask: { params: { key }, body: { taskId: ref, before: null } },
    updateTask: {
      params: { ref },
      headers: {},
      body: { title: "Renamed task" },
    },
    archiveTask: { params: { ref: r.taskToArchive.id }, headers: {} },
    restoreTask: { params: { ref: r.archived.id }, headers: {} },
    setTaskArchiveState: {
      params: { ref: r.untouched.id },
      headers: { "idempotency-key": "archive-state", "if-match": '"1"' },
      body: { archived: false },
    },
    createDependency: {
      params: { ref },
      headers: {},
      body: { blockerId: r.blocker.id },
    },
    deleteDependency: {
      params: { ref, blockerRef: r.existingBlocker.id },
      headers: {},
    },
    getTaskTimeline: { params: { ref }, query: {} },
    getTaskGraph: { params: { ref }, query: {} },
    listComments: { params: { ref }, query: {} },
    createComment: {
      params: { ref },
      headers: {},
      body: { body: "Probe comment" },
    },
    updateComment: {
      params: { id: r.comment.id },
      headers: {},
      body: { body: "Revised comment" },
    },
    deleteComment: { params: { id: r.commentToDelete.id } },
    resolveComment: { params: { id: r.comment.id } },
    reopenComment: { params: { id: r.comment.id } },
    setCommentReaction: {
      params: { id: r.comment.id },
      body: { emoji: "👍", active: true },
    },
    listTaskSubscribers: { params: { ref }, query: {} },
    subscribeToTask: { params: { ref, userId: r.operatorId } },
    unsubscribeFromTask: {
      params: { ref: r.taskToUnsubscribe.id, userId: r.operatorId },
    },
    listNotifications: { query: {} },
    updateNotification: { params: { id: r.inbox.id }, body: { read: true } },
    archiveNotification: { params: { id: r.archive.id } },
    restoreNotification: { params: { id: r.archive.id }, query: {} },
    readAllNotifications: {
      body: { upToId: r.readAllNotification.notification.id },
    },
    readTaskNotifications: { params: { ref }, body: { upToEventSeq: 0 } },
    archiveReadNotifications: {
      body: { upToId: r.archiveReadNotification.notification.id },
      query: {},
    },
    listOutcomeNotices: {},
    updateOutcomeNotice: {
      params: { id: r.outcomeNotice.id },
      body: { read: true },
    },
    readAllOutcomeNotices: { body: { through: r.outcomeNotice.id } },
    getNotificationSettings: {},
    updateNotificationSettings: {
      body: { notificationChannelPreferences: { email: true } },
    },
    unsubscribeFromEmail: {
      query: { token: emailUnsubscribeToken(secretKey, r.operatorId) },
    },
    listPushSubscriptions: { query: {} },
    createPushSubscription: { body: r.pushBody },
    deletePushSubscription: { params: { id: r.push.id } },
    testPushSubscriptions: {},
    listTemplates: { query: { team: r.project.key } },
    createTemplate: { body: { teamId: projectId, name: "Review" } },
    updateTemplate: {
      params: { id: r.template.id },
      headers: {},
      body: { title: "Review" },
    },
    deleteTemplate: { params: { id: r.templateToDelete.id }, headers: {} },
    previewWorkspaceView: { body: { filter: [], timeZone: "UTC" } },
    listWorkspaceViews: { query: {} },
    createWorkspaceView: { headers: {}, body: { name: "Probe" } },
    getWorkspaceView: { params: { id: r.workspaceView.id } },
    updateWorkspaceView: {
      params: { id: r.workspaceView.id },
      headers: { "if-match": '"1"' },
      body: { name: "Renamed" },
    },
    deleteWorkspaceView: { params: { id: r.workspaceView.id }, headers: {} },
    listViews: { query: {} },
    createView: { headers: {}, body: { name: "Probe", teamId: projectId } },
    getView: { params: { id: r.savedView.id } },
    updateView: {
      params: { id: r.savedView.id },
      headers: {},
      body: { name: "Updated" },
    },
    deleteView: { params: { id: r.savedViewToDelete.id }, headers: {} },
    listViewPreferences: { query: { viewType: "myTasks" } },
    createViewPreferences: {
      body: {
        type: "user",
        viewType: "myTasksCreatedByMe",
        preferences: { taskGrouping: "priority" },
      },
    },
    updateViewPreferences: {
      params: view,
      body: { preferences: { taskGrouping: "none" } },
    },
    deleteViewPreferences: { params: { id: r.viewToDelete.id } },
    listFavorites: { query: {} },
    createFavorite: { body: { type: "view", id: r.savedView.id } },
    moveFavorite: {
      params: { id: r.favorite.id },
      body: { before: r.favorite.id },
    },
    deleteFavorite: { params: { id: r.favorite.id } },
    listEvents: { query: {} },
    listWebhooks: { query: {} },
    createWebhook: { body: validBodies.createWebhook },
    getWebhook: { params: webhook },
    updateWebhook: { params: webhook, body: validBodies.updateWebhook },
    deleteWebhook: { params: { id: r.webhookToDelete.id } },
    rotateWebhookSecret: { params: webhook },
    listWebhookDeliveries: { params: webhook, query: {} },
    replayWebhook: { params: webhook, body: validBodies.replayWebhook },
    pingWebhook: { params: webhook },
    listTeamChatIntegrations: { params: { key }, query: {} },
    createTeamChatIntegration: { params: { key }, body: r.chatBody },
    listProjectChatIntegrations: { params: { key }, query: {} },
    createProjectChatIntegration: { params: { key }, body: r.chatBody },
    listMyChatIntegrations: { query: {} },
    createMyChatIntegration: { body: { ...r.chatBody, mentions: true } },
    updateChatIntegration: { params: chat, body: { types: ["task.assigned"] } },
    deleteChatIntegration: { params: { id: r.chatToDelete.id } },
    pingChatIntegration: { params: chat },
    listIdentityProviderPresets: {},
    listIdentityProviders: { query: {} },
    createIdentityProvider: { body: validBodies.createIdentityProvider },
    updateIdentityProvider: {
      params: { id: r.saml.id },
      body: validBodies.updateIdentityProvider,
    },
    refreshIdentityProviderMetadata: { params: { id: r.saml.id } },
    deleteIdentityProvider: { params: { id: r.providerToDelete.id } },
    listConnectionEvents: { query: {} },
    listAuditEntries: { query: {} },
    listAuditEntryTypes: {},
    createGitHubManifest: { body: validBodies.createGitHubManifest },
    connectGitHub: { body: connectGitHub },
    getGitHubConnection: {},
    replaceGitHubPrivateKey: { body: replaceGitHubPrivateKey },
    replaceGitHubWebhookSecret: {},
    disconnectGitHub: {},
  } satisfies RequestFixtures;
}

export type ProbeKind =
  | "anonymous"
  | "missing scope"
  | "member session"
  | "personal key"
  | "agent"
  | "MCP"
  | "allowed";
export type Observation = { status: number; type?: string; caller: ProbeKind };

export function accessViolations(
  access: Access,
  observed: Observation,
): string[] {
  const { caller, status, type } = observed;
  const sessionOnly = access.credentials === "session";
  let requiredOutcome: AnonymousOutcome | undefined;
  switch (caller) {
    case "anonymous":
      requiredOutcome =
        access.credentials === "none"
          ? access.anonymous
          : { status: 401, problem: "unauthenticated" };
      break;
    case "missing scope":
      requiredOutcome = {
        status: 403,
        problem: sessionOnly ? "session-required" : "forbidden",
      };
      break;
    case "member session":
    case "MCP":
      requiredOutcome = { status: 403, problem: "forbidden" };
      break;
    case "personal key":
      requiredOutcome = { status: 403, problem: "session-required" };
      break;
    case "agent":
      requiredOutcome = {
        status: 403,
        problem: sessionOnly ? "session-required" : "humans-only",
      };
      break;
    case "allowed":
      break;
  }

  const received = `${caller}: got ${status}${type ? ` ${type}` : ""}`;
  if (requiredOutcome) {
    const { status: expectedStatus, problem } = requiredOutcome;
    return status === expectedStatus &&
      type === (problem ? problemType(problem) : undefined)
      ? []
      : [
          `${received}, expected ${expectedStatus}${problem ? ` ${problem}` : ""}`,
        ];
  }
  const authorizationProblems: readonly string[] = (
    ["forbidden", "session-required", "humans-only"] as const
  ).map(problemType);
  if (
    status === 401 ||
    (status === 403 && authorizationProblems.includes(type ?? ""))
  ) {
    return [`${received}, expected access`];
  }
  if (
    (caller === "allowed" && status >= 400) ||
    status >= 500 ||
    status === 429 ||
    type === problemType("validation")
  ) {
    return [`${received}, expected a valid request to reach the operation`];
  }
  return [];
}
