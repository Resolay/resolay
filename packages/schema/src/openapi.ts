import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from "@asteasolutions/zod-to-openapi";
import { createRoute, z } from "@hono/zod-openapi";
import { listActivityRoute, listActivityTasksRoute } from "./activity.ts";
import {
  createAgentRoute,
  deleteAgentWebhookRoute,
  getAgentRoute,
  getAgentWebhookRoute,
  listAgentOAuthGrantsRoute,
  listAgentsRoute,
  listAgentTokensRoute,
  revokeAgentOAuthGrantRoute,
  revokeAgentTokenRoute,
  rotateAgentSecretRoute,
  setAgentWebhookRoute,
  updateAgentRoute,
} from "./agents.ts";
import { listAuditEntriesRoute, listAuditEntryTypesRoute } from "./audit.ts";
import {
  createTokenRoute,
  getSignInLinkRoute,
  instanceRoute,
  listTokensRoute,
  loginRoute,
  logoutRoute,
  previewSignInLinkRoute,
  revokeTokenRoute,
  sessionCookieName,
  setupRoute,
  signInWithLinkRoute,
  signInWithLinkTokenRoute,
} from "./auth.ts";
import {
  createMyChatIntegrationRoute,
  createProjectChatIntegrationRoute,
  deleteChatIntegrationRoute,
  listMyChatIntegrationsRoute,
  listProjectChatIntegrationsRoute,
  pingChatIntegrationRoute,
  updateChatIntegrationRoute,
} from "./chat-integrations.ts";
import {
  createCommentRoute,
  deleteCommentRoute,
  listCommentsRoute,
  reopenCommentRoute,
  resolveCommentRoute,
  setCommentReactionRoute,
  updateCommentRoute,
} from "./comments.ts";
import { getActorRoute, listActorsRoute } from "./directory.ts";
import { listConnectionEventsRoute, listEventsRoute } from "./events.ts";
import {
  createFavoriteRoute,
  deleteFavoriteRoute,
  listFavoritesRoute,
  moveFavoriteRoute,
} from "./favorites.ts";
import {
  connectGitHubRoute,
  createGitHubManifestRoute,
  disconnectGitHubRoute,
  getGitHubConnectionRoute,
  replaceGitHubPrivateKeyRoute,
  replaceGitHubWebhookSecretRoute,
} from "./github.ts";
import { healthzRoute, readyzRoute } from "./health.ts";
import { JitProvisioningInput, OidcScopesInput } from "./identity-providers.ts";
import {
  getInitiativeTaskRoute,
  saveInitiativeTaskRoute,
} from "./initiative-tasks.ts";
import {
  createInitiativeRoute,
  getInitiativeRoute,
  listInitiativesRoute,
  updateInitiativeRoute,
} from "./initiatives.ts";
import {
  createLabelGroupRoute,
  createLabelRoute,
  deleteLabelRoute,
  listLabelGroupsRoute,
  listLabelsRoute,
  updateLabelGroupRoute,
  updateLabelRoute,
} from "./labels.ts";
import { mcpReadOnlyRoute, mcpRoute } from "./mcp.ts";
import { meRoute, updateMeRoute } from "./me.ts";
import {
  archiveNotificationRoute,
  archiveReadNotificationsRoute,
  getNotificationSettingsRoute,
  listNotificationsRoute,
  listOutcomeNoticesRoute,
  listTaskSubscribersRoute,
  readAllNotificationsRoute,
  readAllOutcomeNoticesRoute,
  readTaskNotificationsRoute,
  restoreNotificationRoute,
  subscribeToTaskRoute,
  unsubscribeFromEmailRoute,
  unsubscribeFromTaskRoute,
  updateNotificationRoute,
  updateNotificationSettingsRoute,
  updateOutcomeNoticeRoute,
} from "./notifications.ts";
import {
  approveOAuthClientDocumentRoute,
  authorizationServerMetadataRoute,
  disableOAuthClientApprovalRoute,
  getAdminOAuthClientRoute,
  getOAuthClientApprovalRoute,
  getOAuthClientPolicyRoute,
  getOAuthConsentRoute,
  listAdminOAuthClientsRoute,
  listOAuthClientApprovalsRoute,
  listOAuthGrantsRoute,
  mcpReadOnlyResourceMetadataRoute,
  mcpResourceMetadataRoute,
  oauthAuthorizeRoute,
  oauthDecisionRoute,
  oauthRegisterRoute,
  oauthRevokeRoute,
  oauthTokenRoute,
  previewOAuthClientApprovalRoute,
  registerAdminOAuthClientRoute,
  revokeOAuthGrantRoute,
  rotateAdminOAuthClientSecretRoute,
  updateAdminOAuthClientRoute,
  updateOAuthClientPolicyRoute,
} from "./oauth.ts";
import {
  archiveOutcomeRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  deleteOutcomeUpdateRoute,
  editOutcomeUpdateRoute,
  getOutcomeRoute,
  listOutcomesRoute,
  listOutcomeUpdatesRoute,
  restoreOutcomeRoute,
  setOutcomeUpdateReactionRoute,
  updateOutcomeRoute,
} from "./outcomes.ts";
import {
  bodyTooLargeResponse,
  problemMediaType,
  retryAfterHeader,
} from "./problem.ts";
import {
  createProjectRoute,
  getProjectRoute,
  joinProjectRoute,
  listJoinableTeamsRoute,
  listProjectMembersRoute,
  listProjectsRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  updateProjectRoute,
} from "./projects.ts";
import {
  createPushSubscriptionRoute,
  deletePushSubscriptionRoute,
  listPushSubscriptionsRoute,
  testPushSubscriptionsRoute,
} from "./push-subscriptions.ts";
import { listInitiativeTasksRoute } from "./required-work.ts";
import {
  createIdentityProviderRoute,
  deleteIdentityProviderRoute,
  linkIdentityRoute,
  listIdentitiesRoute,
  listIdentityProviderPresetsRoute,
  listIdentityProvidersRoute,
  refreshIdentityProviderMetadataRoute,
  samlAcsRoute,
  samlLinkRoute,
  samlMetadataRoute,
  samlStartRoute,
  ssoCallbackRoute,
  ssoStartRoute,
  unlinkIdentityRoute,
  updateIdentityProviderRoute,
} from "./sso.ts";
import {
  createStatusRoute,
  deleteStatusRoute,
  listStatusesRoute,
  updateStatusRoute,
} from "./statuses.ts";
import {
  ActorRef,
  archiveTaskRoute,
  createDependencyRoute,
  createTaskRoute,
  DueOn,
  deleteDependencyRoute,
  getAgentTaskCountsRoute,
  getTaskGraphRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  HandoffComment,
  listAgentTasksRoute,
  listTaskSpansRoute,
  listTasksRoute,
  reorderTaskRoute,
  restoreTaskRoute,
  setTaskArchiveStateRoute,
  updateTaskRoute,
} from "./tasks.ts";
import {
  deleteTeamRoute,
  getTeamDeletionPreviewRoute,
  listDeletedTeamsRoute,
  restoreTeamRoute,
} from "./team-deletion.ts";
import { documentTeamAliases } from "./team-openapi.ts";
import * as templates from "./templates.ts";
import {
  disableTotpRoute,
  enableTotpRoute,
  getTotpRoute,
  regenerateRecoveryCodesRoute,
  resetUserTotpRoute,
  startTotpEnrollmentRoute,
} from "./totp.ts";
import {
  acceptInviteRoute,
  acceptInviteWithTokenRoute,
  createInviteRoute,
  deleteInviteRoute,
  getAuthPolicyRoute,
  getInviteRoute,
  listInvitesRoute,
  listUsersRoute,
  previewInviteRoute,
  updateAuthPolicyRoute,
  updateUserRoute,
} from "./users.ts";
import {
  createViewPreferencesRoute,
  deleteViewPreferencesRoute,
  listViewPreferencesRoute,
  updateViewPreferencesRoute,
} from "./view-preferences.ts";
import {
  createViewRoute,
  createWorkspaceViewRoute,
  deleteViewRoute,
  deleteWorkspaceViewRoute,
  getViewRoute,
  getWorkspaceViewRoute,
  listViewsRoute,
  listWorkspaceViewsRoute,
  previewWorkspaceViewRoute,
  updateViewRoute,
  updateWorkspaceViewRoute,
  ViewFilter,
} from "./views.ts";
import {
  createWebhookRoute,
  deleteWebhookRoute,
  getWebhookRoute,
  listDeliveriesRoute,
  listWebhooksRoute,
  pingWebhookRoute,
  replayWebhookRoute,
  rotateWebhookSecretRoute,
  updateWebhookRoute,
  WebhookFilterInput,
} from "./webhooks.ts";
import { getWorkspaceRoute, updateWorkspaceRoute } from "./workspace.ts";

export const OpenApiDocument = z
  .looseObject({ openapi: z.string() })
  .openapi("OpenApiDocument");
export type OpenApiDocument = z.infer<typeof OpenApiDocument>;

export const openApiDocumentRoute = createRoute({
  method: "get",
  path: "/api/v1/openapi.json",
  operationId: "getOpenApiDocument",
  responses: {
    200: {
      description: "This OpenAPI document.",
      content: { "application/json": { schema: OpenApiDocument } },
    },
  },
});

const teamOperationIds = {
  listProjects: "listTeams",
  createProject: "createTeam",
  getProject: "getTeam",
  updateProject: "updateTeam",
  listProjectMembers: "listTeamMembers",
  setProjectMember: "setTeamMember",
  removeProjectMember: "removeTeamMember",
  joinProject: "joinTeam",
  listStatuses: "listTeamStatuses",
  createStatus: "createTeamStatus",
  listProjectChatIntegrations: "listTeamChatIntegrations",
  createProjectChatIntegration: "createTeamChatIntegration",
} as const;

type ProjectPath = `/api/v1/projects${"" | `/${string}`}`;
type TeamPath<Path extends ProjectPath> =
  Path extends `/api/v1/projects${infer Suffix}`
    ? `/api/v1/teams${Suffix}`
    : never;

function teamTwin<
  const Route extends Pick<ContractRoute, "method" | "responses"> & {
    path: ProjectPath;
    operationId: string;
  },
>({ path, operationId, ...route }: Route) {
  const twinId: string =
    teamOperationIds[operationId as keyof typeof teamOperationIds];
  if (twinId === undefined)
    throw new Error(`Missing Team operation for ${operationId}`);
  return createRoute({
    ...route,
    path: path.replace("/api/v1/projects", "/api/v1/teams") as TeamPath<
      Route["path"]
    >,
    operationId: twinId,
  });
}

export const listTeamsRoute = teamTwin(listProjectsRoute);
export const createTeamRoute = teamTwin(createProjectRoute);
export const getTeamRoute = teamTwin(getProjectRoute);
export const updateTeamRoute = teamTwin(updateProjectRoute);
export const listTeamMembersRoute = teamTwin(listProjectMembersRoute);
export const setTeamMemberRoute = teamTwin(setProjectMemberRoute);
export const removeTeamMemberRoute = teamTwin(removeProjectMemberRoute);
export const joinTeamRoute = teamTwin(joinProjectRoute);
export const listTeamStatusesRoute = teamTwin(listStatusesRoute);
export const createTeamStatusRoute = teamTwin(createStatusRoute);
export const listTeamChatIntegrationsRoute = teamTwin(
  listProjectChatIntegrationsRoute,
);
export const createTeamChatIntegrationRoute = teamTwin(
  createProjectChatIntegrationRoute,
);

export const contractRoutes = [
  healthzRoute,
  readyzRoute,
  openApiDocumentRoute,
  instanceRoute,
  setupRoute,
  loginRoute,
  logoutRoute,
  getSignInLinkRoute,
  signInWithLinkRoute,
  previewSignInLinkRoute,
  signInWithLinkTokenRoute,
  ssoStartRoute,
  ssoCallbackRoute,
  samlStartRoute,
  samlAcsRoute,
  samlLinkRoute,
  samlMetadataRoute,
  meRoute,
  updateMeRoute,
  listTokensRoute,
  createTokenRoute,
  revokeTokenRoute,
  listIdentitiesRoute,
  linkIdentityRoute,
  unlinkIdentityRoute,
  getOAuthConsentRoute,
  listOAuthGrantsRoute,
  revokeOAuthGrantRoute,
  getTotpRoute,
  startTotpEnrollmentRoute,
  enableTotpRoute,
  disableTotpRoute,
  regenerateRecoveryCodesRoute,
  listInvitesRoute,
  createInviteRoute,
  deleteInviteRoute,
  getInviteRoute,
  acceptInviteRoute,
  previewInviteRoute,
  acceptInviteWithTokenRoute,
  listUsersRoute,
  updateUserRoute,
  resetUserTotpRoute,
  getAuthPolicyRoute,
  updateAuthPolicyRoute,
  approveOAuthClientDocumentRoute,
  disableOAuthClientApprovalRoute,
  getOAuthClientApprovalRoute,
  listOAuthClientApprovalsRoute,
  previewOAuthClientApprovalRoute,
  getOAuthClientPolicyRoute,
  updateOAuthClientPolicyRoute,
  listAdminOAuthClientsRoute,
  registerAdminOAuthClientRoute,
  getAdminOAuthClientRoute,
  updateAdminOAuthClientRoute,
  rotateAdminOAuthClientSecretRoute,
  getWorkspaceRoute,
  updateWorkspaceRoute,
  listAgentsRoute,
  createAgentRoute,
  getAgentRoute,
  updateAgentRoute,
  rotateAgentSecretRoute,
  listAgentOAuthGrantsRoute,
  revokeAgentOAuthGrantRoute,
  listAgentTokensRoute,
  revokeAgentTokenRoute,
  getAgentWebhookRoute,
  setAgentWebhookRoute,
  deleteAgentWebhookRoute,
  listActorsRoute,
  getActorRoute,
  listProjectsRoute,
  createProjectRoute,
  getProjectRoute,
  updateProjectRoute,
  listProjectMembersRoute,
  setProjectMemberRoute,
  removeProjectMemberRoute,
  joinProjectRoute,
  listJoinableTeamsRoute,
  listStatusesRoute,
  createStatusRoute,
  updateStatusRoute,
  deleteStatusRoute,
  listLabelGroupsRoute,
  createLabelGroupRoute,
  updateLabelGroupRoute,
  listLabelsRoute,
  createLabelRoute,
  updateLabelRoute,
  deleteLabelRoute,
  listOutcomesRoute,
  listOutcomeUpdatesRoute,
  createOutcomeUpdateRoute,
  editOutcomeUpdateRoute,
  deleteOutcomeUpdateRoute,
  setOutcomeUpdateReactionRoute,
  listOutcomeNoticesRoute,
  updateOutcomeNoticeRoute,
  readAllOutcomeNoticesRoute,
  createOutcomeRoute,
  getOutcomeRoute,
  updateOutcomeRoute,
  archiveOutcomeRoute,
  restoreOutcomeRoute,
  listInitiativesRoute,
  createInitiativeRoute,
  getInitiativeRoute,
  updateInitiativeRoute,
  listInitiativeTasksRoute,
  getInitiativeTaskRoute,
  saveInitiativeTaskRoute,
  getAgentTaskCountsRoute,
  listAgentTasksRoute,
  listTasksRoute,
  listTaskSpansRoute,
  createTaskRoute,
  getTaskRoute,
  reorderTaskRoute,
  updateTaskRoute,
  archiveTaskRoute,
  restoreTaskRoute,
  setTaskArchiveStateRoute,
  createDependencyRoute,
  deleteDependencyRoute,
  getTaskTimelineRoute,
  getTaskGraphRoute,
  listCommentsRoute,
  createCommentRoute,
  updateCommentRoute,
  deleteCommentRoute,
  resolveCommentRoute,
  reopenCommentRoute,
  setCommentReactionRoute,
  listTaskSubscribersRoute,
  subscribeToTaskRoute,
  unsubscribeFromTaskRoute,
  listNotificationsRoute,
  updateNotificationRoute,
  archiveNotificationRoute,
  restoreNotificationRoute,
  readAllNotificationsRoute,
  readTaskNotificationsRoute,
  archiveReadNotificationsRoute,
  getNotificationSettingsRoute,
  updateNotificationSettingsRoute,
  unsubscribeFromEmailRoute,
  listPushSubscriptionsRoute,
  createPushSubscriptionRoute,
  deletePushSubscriptionRoute,
  testPushSubscriptionsRoute,
  listViewPreferencesRoute,
  createViewPreferencesRoute,
  updateViewPreferencesRoute,
  deleteViewPreferencesRoute,
  templates.listTemplatesRoute,
  templates.createTemplateRoute,
  templates.updateTemplateRoute,
  templates.deleteTemplateRoute,
  listViewsRoute,
  previewWorkspaceViewRoute,
  createViewRoute,
  getViewRoute,
  updateViewRoute,
  deleteViewRoute,
  listFavoritesRoute,
  createFavoriteRoute,
  moveFavoriteRoute,
  deleteFavoriteRoute,
  listEventsRoute,
  listConnectionEventsRoute,
  listWebhooksRoute,
  createWebhookRoute,
  getWebhookRoute,
  updateWebhookRoute,
  deleteWebhookRoute,
  rotateWebhookSecretRoute,
  listDeliveriesRoute,
  replayWebhookRoute,
  pingWebhookRoute,
  listProjectChatIntegrationsRoute,
  createProjectChatIntegrationRoute,
  listMyChatIntegrationsRoute,
  createMyChatIntegrationRoute,
  updateChatIntegrationRoute,
  deleteChatIntegrationRoute,
  pingChatIntegrationRoute,
  listIdentityProviderPresetsRoute,
  listIdentityProvidersRoute,
  createIdentityProviderRoute,
  updateIdentityProviderRoute,
  refreshIdentityProviderMetadataRoute,
  deleteIdentityProviderRoute,
  listAuditEntriesRoute,
  listAuditEntryTypesRoute,
  createGitHubManifestRoute,
  connectGitHubRoute,
  getGitHubConnectionRoute,
  replaceGitHubPrivateKeyRoute,
  replaceGitHubWebhookSecretRoute,
  disconnectGitHubRoute,
  listTeamsRoute,
  createTeamRoute,
  getTeamRoute,
  getTeamDeletionPreviewRoute,
  deleteTeamRoute,
  listDeletedTeamsRoute,
  restoreTeamRoute,
  updateTeamRoute,
  listTeamMembersRoute,
  setTeamMemberRoute,
  removeTeamMemberRoute,
  joinTeamRoute,
  listTeamStatusesRoute,
  createTeamStatusRoute,
  listTeamChatIntegrationsRoute,
  createTeamChatIntegrationRoute,
  listActivityRoute,
  listActivityTasksRoute,
  listWorkspaceViewsRoute,
  createWorkspaceViewRoute,
  getWorkspaceViewRoute,
  updateWorkspaceViewRoute,
  deleteWorkspaceViewRoute,
] as const;

const componentsSeenNullableFirst = { ActorRef, DueOn, HandoffComment };

export const openApiDocumentConfig = {
  openapi: "3.1.0",
  info: { title: "Resolay API", version: "1" },
} satisfies Parameters<OpenApiGeneratorV31["generateDocument"]>[0];

const integerHeader = (description: string) => ({
  description,
  required: true,
  schema: { type: "integer" as const },
});

const rateLimitedResponse = {
  description:
    "`rate-limited`: the caller is over its hourly request limit. Every answer to a request with a token or without credentials carries the three `X-RateLimit-Requests-*` headers.",
  headers: {
    "Retry-After": retryAfterHeader,
    "X-RateLimit-Requests-Limit": integerHeader(
      "Requests the caller may make in an hour.",
    ),
    "X-RateLimit-Requests-Remaining": integerHeader(
      "Requests the caller has left now.",
    ),
    "X-RateLimit-Requests-Reset": integerHeader(
      "When the caller has the whole limit again, in UTC epoch milliseconds.",
    ),
  },
  content: {
    [problemMediaType]: { schema: { $ref: "#/components/schemas/Problem" } },
  },
};

const overHourlyLimitAtTokenEndpoint =
  "`invalid_request` with `error_description` `Rate limited`: the address is over its hourly request limit. Every answer carries the three `X-RateLimit-Requests-*` headers.";

const overHourlyLimit = [
  { prefix: "/api/v1/", description: rateLimitedResponse.description },
  { prefix: "/oauth/token", description: overHourlyLimitAtTokenEndpoint },
  { prefix: "/oauth/revoke", description: overHourlyLimitAtTokenEndpoint },
  { prefix: "/oauth/", description: rateLimitedResponse.description },
];

type ContractRoute = Parameters<OpenAPIRegistry["registerPath"]>[0];

function withRateLimitedResponse(route: ContractRoute): ContractRoute {
  const counted = overHourlyLimit.find(({ prefix }) =>
    route.path.startsWith(prefix),
  );
  if (!counted) return route;
  const own = route.responses[429];
  return {
    ...route,
    responses: {
      ...route.responses,
      429:
        own && "description" in own
          ? {
              ...own,
              description: `${own.description} Or ${counted.description}`,
            }
          : { $ref: "#/components/responses/RateLimited" },
    },
  };
}

export function openApiDocument(): ReturnType<
  OpenApiGeneratorV31["generateDocument"]
> {
  const registry = new OpenAPIRegistry();
  registry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
    description:
      "A personal access token, `rsp_…`, or an agent's access token, `rso_…`, from `POST /oauth/token`. An access token from OAuth sign-in, also `rso_…`, works only on the MCP endpoint its grant names.",
  });
  registry.registerComponent("securitySchemes", "sessionCookie", {
    type: "apiKey",
    in: "cookie",
    name: sessionCookieName,
  });
  registry.registerComponent("responses", "RateLimited", rateLimitedResponse);
  for (const [name, schema] of Object.entries(componentsSeenNullableFirst)) {
    registry.register(name, schema);
  }
  registry.register("OidcScopesInput", OidcScopesInput);
  registry.register("JitProvisioningInput", JitProvisioningInput);
  registry.register("WebhookFilterInput", WebhookFilterInput);
  registry.register("ViewFilter", ViewFilter);
  for (const route of [
    ...contractRoutes,
    oauthTokenRoute,
    oauthRevokeRoute,
    oauthRegisterRoute,
    oauthAuthorizeRoute,
    oauthDecisionRoute,
  ]) {
    registry.registerPath(
      withRateLimitedResponse(
        "request" in route && "body" in route.request
          ? {
              ...route,
              responses: { ...route.responses, 413: bodyTooLargeResponse },
            }
          : route,
      ),
    );
  }
  for (const route of [
    mcpRoute,
    mcpReadOnlyRoute,
    mcpResourceMetadataRoute,
    mcpReadOnlyResourceMetadataRoute,
    authorizationServerMetadataRoute,
  ]) {
    registry.registerPath(route);
  }
  return documentTeamAliases(
    new OpenApiGeneratorV31(registry.definitions).generateDocument(
      openApiDocumentConfig,
    ),
  );
}
