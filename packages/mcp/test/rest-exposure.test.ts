import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ActorId, contractRoutes } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { beforeAll, expect, test } from "vitest";
import { createMcpServer } from "../src/index.ts";

type Step = [operationId: string, input: Record<string, unknown>];

const id = "0190f6a0-0000-7000-8000-000000000001";
const key = "ENG";
const task = "ENG-1";
const text = "Checked.";
const since = "2026-12-01T00:00:00Z";
const update = { outcomeId: id, updateId: id };
const bulk = (item: Record<string, unknown>) => ({
  idempotencyKey: "retry",
  items: [{ identifier: task, ...item }],
});

const stepsByTool: Record<string, Step[]> = {
  get_task: [["getTask", { id: task }]],
  get_task_report: [["listActivityTasks", { since }]],
  list_tasks: [["listTasks", {}]],
  reorder_task: [["reorderTask", { team: key, taskId: id, before: null }]],
  save_task: [
    ["createTask", { teamId: id, title: text }],
    ["updateTask", { id: task, title: text }],
  ],
  update_tasks: [
    ["updateTask", bulk({ statusId: id })],
    ["createComment", bulk({ comment: text })],
  ],
  list_comments: [["listComments", { taskId: task }]],
  save_comment: [
    ["createComment", { taskId: task, body: text }],
    ["updateComment", { id, body: text }],
    ["resolveComment", { id, resolved: true }],
    ["reopenComment", { id, resolved: false }],
    ["setCommentReaction", { id, addReaction: "👍" }],
  ],
  delete_comment: [["deleteComment", { id }]],
  list_events: [["listEvents", {}]],
  list_projects: [["listProjects", {}]],
  get_project: [["getProject", { query: key }]],
  list_teams: [["listTeams", {}]],
  get_team: [["getTeam", { query: key }]],
  list_outcomes: [["listOutcomes", {}]],
  get_outcome: [["getOutcome", { id }]],
  save_outcome: [
    ["createOutcome", { name: text, leadTeamId: id }],
    ["updateOutcome", { id, version: 1, name: text }],
  ],
  list_outcome_updates: [["listOutcomeUpdates", { outcomeId: id }]],
  save_outcome_update: [
    ["createOutcomeUpdate", { outcomeId: id, health: "onTrack", body: text }],
    ["editOutcomeUpdate", { ...update, version: 1, body: text }],
    ["setOutcomeUpdateReaction", { ...update, addReaction: "👍" }],
  ],
  list_templates: [["listTemplates", { team: key }]],
  list_views: [
    ["listViews", { team: key }],
    ["listWorkspaceViews", { scope: "workspace" }],
  ],
  save_view: [
    ["createView", { teamId: id, name: text }],
    ["updateView", { id, version: 1, name: text }],
  ],
  save_workspace_view: [
    ["createWorkspaceView", { name: text }],
    ["updateWorkspaceView", { id, version: 1, name: text }],
  ],
  list_task_statuses: [
    ["listStatuses", { team: key }],
    ["listStatuses", { project: key }],
  ],
  get_task_status: [
    ["listStatuses", { team: key, name: text }],
    ["listStatuses", { project: key, name: text }],
  ],
  list_task_labels: [["listLabels", {}]],
  save_task_label: [
    ["createLabel", { name: text, color: "#123456" }],
    ["updateLabel", { id, name: text }],
  ],
  list_users: [["listActors", {}]],
  get_user: [["getActor", { query: id }]],
  whoami: [["getMe", {}]],
  get_workspace: [["getWorkspace", {}]],
  get_notifications: [["listNotifications", {}]],
  mark_notification: [["updateNotification", { id, read: true }]],
};

const steps = Object.entries(stepsByTool).flatMap(([tool, inputs]) =>
  inputs.map(([operationId, input]) => ({ tool, operationId, input })),
);

const operationsNoStepRequests = [
  "getLiveness",
  "getReadiness",
  "getOpenApiDocument",
  "getInstance",
  "completeSetup",
  "logIn",
  "logOut",
  "getSignInLink",
  "signInWithLink",
  "previewSignInLink",
  "signInWithLinkToken",
  "startSingleSignOn",
  "finishSingleSignOn",
  "startSamlSignOn",
  "finishSamlSignOn",
  "finishSamlIdentityLink",
  "getSamlServiceProviderMetadata",
  "updateMe",
  "listPersonalAccessTokens",
  "createPersonalAccessToken",
  "revokePersonalAccessToken",
  "listLinkedIdentities",
  "startIdentityLink",
  "unlinkIdentity",
  "getOAuthConsent",
  "listOAuthGrants",
  "revokeOAuthGrant",
  "getTotp",
  "startTotpEnrollment",
  "enableTotp",
  "disableTotp",
  "regenerateRecoveryCodes",
  "listInvites",
  "createInvite",
  "deleteInvite",
  "getInvite",
  "acceptInvite",
  "previewInvite",
  "acceptInviteWithToken",
  "listUsers",
  "updateUser",
  "resetUserTotp",
  "getAuthPolicy",
  "updateAuthPolicy",
  "approveOAuthClientDocument",
  "disableOAuthClientApproval",
  "getOAuthClientApproval",
  "listOAuthClientApprovals",
  "previewOAuthClientApproval",
  "getOAuthClientPolicy",
  "updateOAuthClientPolicy",
  "listAdminOAuthClients",
  "registerAdminOAuthClient",
  "getAdminOAuthClient",
  "updateAdminOAuthClient",
  "rotateAdminOAuthClientSecret",
  "updateWorkspace",
  "listAgents",
  "createAgent",
  "getAgent",
  "updateAgent",
  "rotateAgentSecret",
  "listAgentOAuthGrants",
  "revokeAgentOAuthGrant",
  "listAgentTokens",
  "revokeAgentToken",
  "getAgentWebhook",
  "setAgentWebhook",
  "deleteAgentWebhook",
  "createProject",
  "updateProject",
  "listProjectMembers",
  "setProjectMember",
  "removeProjectMember",
  "joinProject",
  "listJoinableTeams",
  "createStatus",
  "updateStatus",
  "deleteStatus",
  "listLabelGroups",
  "createLabelGroup",
  "updateLabelGroup",
  "deleteLabel",
  "deleteOutcomeUpdate",
  "listOutcomeNotices",
  "updateOutcomeNotice",
  "readAllOutcomeNotices",
  "archiveOutcome",
  "restoreOutcome",
  "getAgentTaskCounts",
  "listAgentTasks",
  "listTaskSpans",
  "archiveTask",
  "restoreTask",
  "setTaskArchiveState",
  "createDependency",
  "deleteDependency",
  "getTaskTimeline",
  "getTaskGraph",
  "listTaskSubscribers",
  "subscribeToTask",
  "unsubscribeFromTask",
  "archiveNotification",
  "restoreNotification",
  "readAllNotifications",
  "readTaskNotifications",
  "archiveReadNotifications",
  "getNotificationSettings",
  "updateNotificationSettings",
  "unsubscribeFromEmail",
  "listPushSubscriptions",
  "createPushSubscription",
  "deletePushSubscription",
  "testPushSubscriptions",
  "listViewPreferences",
  "createViewPreferences",
  "updateViewPreferences",
  "deleteViewPreferences",
  "createTemplate",
  "updateTemplate",
  "deleteTemplate",
  "previewWorkspaceView",
  "getView",
  "deleteView",
  "listFavorites",
  "createFavorite",
  "moveFavorite",
  "deleteFavorite",
  "listConnectionEvents",
  "listWebhooks",
  "createWebhook",
  "getWebhook",
  "updateWebhook",
  "deleteWebhook",
  "rotateWebhookSecret",
  "listWebhookDeliveries",
  "replayWebhook",
  "pingWebhook",
  "listProjectChatIntegrations",
  "createProjectChatIntegration",
  "listMyChatIntegrations",
  "createMyChatIntegration",
  "updateChatIntegration",
  "deleteChatIntegration",
  "pingChatIntegration",
  "listIdentityProviderPresets",
  "listIdentityProviders",
  "createIdentityProvider",
  "updateIdentityProvider",
  "refreshIdentityProviderMetadata",
  "deleteIdentityProvider",
  "listAuditEntries",
  "listAuditEntryTypes",
  "createGitHubManifest",
  "connectGitHub",
  "getGitHubConnection",
  "replaceGitHubPrivateKey",
  "replaceGitHubWebhookSecret",
  "disconnectGitHub",
  "createTeam",
  "getTeamDeletionPreview",
  "deleteTeam",
  "listDeletedTeams",
  "restoreTeam",
  "updateTeam",
  "listTeamMembers",
  "setTeamMember",
  "removeTeamMember",
  "joinTeam",
  "listTeamStatuses",
  "createTeamStatus",
  "listTeamChatIntegrations",
  "createTeamChatIntegration",
  "listActivity",
  "getWorkspaceView",
  "deleteWorkspaceView",
];

function operationsAt(method: string, pathname: string): string[] {
  const asked = pathname.split("/");
  const found = contractRoutes.filter((route) => {
    const parts = route.path.split("/");
    return (
      route.method === method &&
      parts.length === asked.length &&
      parts.every((part, at) => part.startsWith("{") || part === asked[at])
    );
  });
  return found.length
    ? found.map((route) => route.operationId)
    : [`${method} ${pathname}`];
}

async function recordSteps() {
  const sent: string[] = [];
  const api = createClient({
    baseUrl: "http://resolay.test",
    fetch: async (url, init) => {
      const method = (init?.method ?? "GET").toLowerCase();
      sent.push(...operationsAt(method, new URL(String(url)).pathname));
      return new Response(null, { status: 403 });
    },
  });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const actor = { id: ActorId.parse(id), kind: "human" as const };
  await createMcpServer(api, { actor }).connect(serverSide);
  const client = new Client({ name: "recorder", version: "1" });
  await client.connect(clientSide);
  try {
    const { tools } = await client.listTools();
    const requests: [tool: string, operationIds: string[]][] = [];
    for (const { tool, input } of steps) {
      await client.callTool({ name: tool, arguments: input });
      requests.push([tool, sent.splice(0)]);
    }
    return { listed: tools.map(({ name }) => name), requests };
  } finally {
    await client.close();
  }
}

let recorded: Awaited<ReturnType<typeof recordSteps>>;

beforeAll(async () => {
  recorded = await recordSteps();
});

test("every listed tool has a step and every step names a listed tool", () => {
  const { listed } = recorded;
  const stepped = new Set(steps.map(({ tool }) => tool));
  expect({
    withoutStep: listed.filter((tool) => !stepped.has(tool)),
    unlisted: [...stepped].filter((tool) => !listed.includes(tool)),
  }).toEqual({ withoutStep: [], unlisted: [] });
});

test("each refused step sends one request, for the operation it names", () => {
  const { requests } = recorded;
  expect(requests).toEqual(
    steps.map(({ tool, operationId }) => [tool, [operationId]]),
  );
});

test("every contract operation is requested by a step or named as not requested", () => {
  const { requests } = recorded;
  const requested = new Set(requests.flatMap(([, sent]) => sent));
  expect(
    contractRoutes
      .map(({ operationId }) => operationId)
      .filter((operationId) => !requested.has(operationId)),
  ).toEqual(operationsNoStepRequests);
});
