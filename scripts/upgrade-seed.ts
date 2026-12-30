import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  acceptInviteRoute,
  archiveTaskRoute,
  type CommentType,
  createAgentRoute,
  createCommentRoute,
  createDependencyRoute,
  createFavoriteRoute,
  createIdentityProviderRoute,
  createInviteRoute,
  createLabelGroupRoute,
  createLabelRoute,
  createMyChatIntegrationRoute,
  createProjectChatIntegrationRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  createTokenRoute,
  createViewRoute,
  createWebhookRoute,
  deleteCommentRoute,
  getAgentRoute,
  getAgentWebhookRoute,
  getAuthPolicyRoute,
  getInviteRoute,
  getNotificationSettingsRoute,
  getProjectRoute,
  getTaskGraphRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  getViewRoute,
  getWebhookRoute,
  getWorkspaceRoute,
  instanceRoute,
  listActorsRoute,
  listAgentsRoute,
  listCommentsRoute,
  listDeliveriesRoute,
  listEventsRoute,
  listFavoritesRoute,
  listIdentityProvidersRoute,
  listInvitesRoute,
  listLabelGroupsRoute,
  listLabelsRoute,
  listMyChatIntegrationsRoute,
  listNotificationsRoute,
  listProjectChatIntegrationsRoute,
  listProjectMembersRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTaskSubscribersRoute,
  listTasksRoute,
  listTokensRoute,
  listUsersRoute,
  listViewsRoute,
  listWebhooksRoute,
  loginRoute,
  meRoute,
  oauthTokenRoute,
  openApiDocumentRoute,
  pingChatIntegrationRoute,
  pingWebhookRoute,
  setAgentWebhookRoute,
  setProjectMemberRoute,
  setupRoute,
  subscribeToTaskRoute,
  updateCommentRoute,
  updateNotificationRoute,
  updateNotificationSettingsRoute,
  updateTaskRoute,
  updateWorkspaceRoute,
} from "@resolay/schema";
import type { ContractRoute, RequestOptions } from "@resolay/sdk";
import { listenAddress, required } from "./agent-common.ts";
import {
  type ApiCaller,
  type CallerName,
  type ChatEndpoint,
  type Credential,
  type Delivery,
  differencesFromSeeded,
  type ExpectedGroup,
  everyItem,
  type FieldPath,
  firstReleaseWithSection,
  groupsMissingFrom,
  type HandOffTarget,
  type IdentityFixture,
  identityFixtureRows,
  itemsAt,
  type Json,
  type Manifest,
  manifestGaps,
  memberAccountSince,
  messageOf,
  numberAt,
  type OptionsArgument,
  offeredRoutes,
  ok,
  pathOf,
  pingChat,
  planSection,
  type Receiver,
  type RouteKey,
  readEventLog,
  receiverUrlFor,
  routeKey,
  type SectionName,
  type SignedIn,
  type Snapshot,
  sessionCaller,
  signIn,
  startPointFromEnvironment,
  startReceiver,
  teamWebhookSince,
  textAt,
  type WebhookEndpoint,
  withoutField,
  writeManifest,
} from "./upgrade-common.ts";

const baseUrl = required("RESOLAY_URL");
const setupToken = required("RESOLAY_SETUP_TOKEN");
const receiverUrl = new URL(required("UPGRADE_RECEIVER_URL"));
const listen = listenAddress("UPGRADE_RECEIVER_LISTEN", receiverUrl);
const manifestPath = required("UPGRADE_MANIFEST");
const startPoint = startPointFromEnvironment();
const settleMs = 30_000;

const adminAccount = {
  email: "admin@example.test",
  handle: "admin",
  displayName: "Avery Admin",
  password: "upgrade admin password",
};
const memberAccount = {
  email: "member@example.test",
  handle: "member",
  displayName: "Morgan Member",
  password: "upgrade member password",
};
const agentProfile = {
  handle: "upgrade-agent",
  displayName: "Upgrade agent",
  description: "Seeded before the upgrade.",
};
const passwordOf = (account: typeof adminAccount): Credential => ({
  kind: "password",
  email: account.email,
  password: account.password,
});

type SnapshotRequest = {
  caller: CallerName;
  path: string;
  without: readonly FieldPath[];
  expected: (body: Json) => Json;
};

function read<R extends ContractRoute & { method: "get" }>(
  caller: CallerName,
  route: R,
  ...options: OptionsArgument<R>
): SnapshotRequest {
  const path = pathOf(route, options[0]);
  return { caller, path, without: [], expected: (body) => body };
}

const whole = { limit: 200 } as const;

const lastUseMovesWhenTheCheckCallsWithTheToken: FieldPath = [
  "data",
  everyItem,
  "lastUsedAt",
];
const sessionEndMovesWhenTheCheckSignsIn: FieldPath = ["session", "endsAt"];
const passwordSessionCountGrows: FieldPath = ["passwordSessions", "sessions"];
const timelineLastSeqIsTaskScoped: FieldPath = ["lastSeq"];

type SeededProject = {
  id: string;
  key: string;
  statusIds: Map<string, string>;
};

type SeededTasks = {
  csvExport: string;
  exportApi: string;
  exportButton: string;
  certificates: string;
  retiredExporter: string;
};

type World = {
  openApiDocument: Json;
  signedIn: Map<CallerName, SignedIn & { credential: Credential }>;
  projects?: { engineering: SeededProject; operations: SeededProject };
  labels?: { api: string; web: string; flaky: string };
  tasks?: SeededTasks;
  pendingInvite?: { token: string; preview: Json };
};

type ExpectedInbox = { caller: CallerName; groups: ExpectedGroup[] };

type SeededPart = {
  snapshots: SnapshotRequest[];
  webhooks?: Omit<WebhookEndpoint, "section">[];
  chats?: Omit<ChatEndpoint, "section">[];
  handOff?: HandOffTarget;
  identityFixture?: IdentityFixture;
  projectCounters?: Manifest["projectCounters"];
  inboxes?: ExpectedInbox[];
};

type Section = {
  name: SectionName;
  needs: readonly RouteKey[];
  seed(world: World): Promise<SeededPart>;
};

async function enlist(
  world: World,
  name: CallerName,
  credential: Credential,
): Promise<SignedIn> {
  const signedIn = await signIn(baseUrl, name, credential);
  world.signedIn.set(name, { ...signedIn, credential });
  return signedIn;
}

function callerOf(world: World, name: CallerName): SignedIn {
  const found = world.signedIn.get(name);
  if (!found) throw new Error(`No earlier section signed in the ${name}.`);
  return found;
}

function seeded<Key extends "projects" | "labels" | "tasks">(
  world: World,
  key: Key,
): NonNullable<World[Key]> {
  const found = world[key];
  if (!found) throw new Error(`No earlier section seeded the ${key}.`);
  return found;
}

function statusId(project: SeededProject, name: string): string {
  const id = project.statusIds.get(name);
  if (!id) throw new Error(`${project.key} has no status named ${name}.`);
  return id;
}

async function seedProject(
  admin: ApiCaller,
  body: { key: string; name: string; agentGuidance: string | null },
  extraStatus: { name: string; type: "started"; color: string } | null,
): Promise<SeededProject> {
  const project = await admin.call(createProjectRoute, { body });
  if (extraStatus) {
    await admin.call(createStatusRoute, {
      params: { key: body.key },
      body: extraStatus,
    });
  }
  const statuses = await admin.call(listStatusesRoute, {
    params: { key: body.key },
  });
  return {
    id: textAt(project, "id"),
    key: body.key,
    statusIds: new Map(
      itemsAt(statuses, "data").map((status) => [
        textAt(status, "name"),
        textAt(status, "id"),
      ]),
    ),
  };
}

function taskReads(caller: CallerName, ref: string): SnapshotRequest[] {
  return [
    read(caller, getTaskRoute, {
      params: { ref },
      query: { include: "relay,graph,comments" },
    }),
    {
      ...read(caller, getTaskTimelineRoute, { params: { ref } }),
      without: [timelineLastSeqIsTaskScoped],
    },
    read(caller, getTaskGraphRoute, { params: { ref } }),
  ];
}

const commentRecipes: Record<CommentType, (world: World) => Promise<void>> = {
  comment: async (world) => {
    const admin = callerOf(world, "admin").caller;
    const member = callerOf(world, "member").caller;
    const { csvExport, exportButton } = seeded(world, "tasks");
    const question = await member.call(createCommentRoute, {
      params: { ref: csvExport },
      body: {
        body: `@${agentProfile.handle} the header row needs the task URL.`,
      },
    });
    await admin.call(createCommentRoute, {
      params: { ref: csvExport },
      body: {
        body: `@${memberAccount.handle} agreed, add it.`,
        parentId: textAt(question, "id"),
      },
    });
    await member.call(updateCommentRoute, {
      params: { id: textAt(question, "id") },
      body: {
        body: `@${agentProfile.handle} the header row needs the task URL and the status.`,
      },
    });
    const draft = await admin.call(createCommentRoute, {
      params: { ref: exportButton },
      body: { body: "A draft note that gets deleted." },
    });
    await admin.call(deleteCommentRoute, {
      params: { id: textAt(draft, "id") },
    });
  },
  handoff: async (world) => {
    await callerOf(world, "admin").caller.call(updateTaskRoute, {
      params: { ref: seeded(world, "tasks").exportButton },
      body: {
        delegateId: callerOf(world, "agent").id,
        handoffNote: "Wire the button to the export API.",
      },
    });
  },
  agent_progress: async (world) => {
    await callerOf(world, "agent").caller.call(createCommentRoute, {
      params: { ref: seeded(world, "tasks").csvExport },
      body: {
        type: "agent_progress",
        body: "The CSV writer works; tests next.",
      },
    });
  },
};

function hasCommentRecipe(type: string): type is CommentType {
  return Object.hasOwn(commentRecipes, type);
}

function commentTypesOffered(openApiDocument: Json): string[] {
  return itemsAt(
    openApiDocument,
    "components",
    "schemas",
    "CommentType",
    "enum",
  ).map((type) => String(type));
}

const sections: Section[] = [
  {
    name: "workspace",
    needs: [
      updateWorkspaceRoute,
      getWorkspaceRoute,
      instanceRoute,
      getAuthPolicyRoute,
    ],
    seed: async (world) => {
      await callerOf(world, "admin").caller.call(updateWorkspaceRoute, {
        body: {
          agentGuidance: "Link the pull request in every hand-off note.",
          eventRetentionDays: 400,
        },
      });
      return {
        snapshots: [
          read("admin", getWorkspaceRoute),
          read("admin", instanceRoute),
          {
            ...read("admin", getAuthPolicyRoute),
            without: [passwordSessionCountGrows],
          },
        ],
      };
    },
  },
  {
    name: "people",
    needs: [
      createInviteRoute,
      acceptInviteRoute,
      loginRoute,
      meRoute,
      listUsersRoute,
      listInvitesRoute,
      listActorsRoute,
    ],
    seed: async (world) => {
      const admin = callerOf(world, "admin").caller;
      const invite = await admin.call(createInviteRoute, {
        body: { email: memberAccount.email, role: "member" },
      });
      const token = new URLSearchParams(
        new URL(textAt(invite, "url")).hash.slice(1),
      ).get("token");
      if (!token) throw new Error("The invite URL carries no token.");
      await sessionCaller(baseUrl, "member").call(acceptInviteRoute, {
        params: { token },
        body: {
          handle: memberAccount.handle,
          displayName: memberAccount.displayName,
          password: memberAccount.password,
        },
      });
      await enlist(world, "member", passwordOf(memberAccount));
      ok("the invited member accepts and signs in with a password");
      const pending = await admin.call(createInviteRoute, {
        body: { email: "invitee@example.test", role: "admin" },
      });
      const pendingToken = new URLSearchParams(
        new URL(textAt(pending, "url")).hash.slice(1),
      ).get("token");
      if (!pendingToken)
        throw new Error("The pending invite URL carries no token.");
      world.pendingInvite = {
        token: pendingToken,
        preview: {
          email: "invitee@example.test",
          role: "admin",
          expiresAt: textAt(pending, "expiresAt"),
          passwordSignIn: true,
        },
      };
      return {
        snapshots: [
          {
            ...read("admin", meRoute),
            without: [sessionEndMovesWhenTheCheckSignsIn],
          },
          {
            ...read("member", meRoute),
            without: [sessionEndMovesWhenTheCheckSignsIn],
            expected: (me) => memberAccountSince(me, startPoint),
          },
          read("admin", listUsersRoute, { query: whole }),
          read("admin", listInvitesRoute, { query: whole }),
          read("member", listActorsRoute, { query: whole }),
        ],
      };
    },
  },
  {
    name: "pending invitation",
    needs: [getInviteRoute, listInvitesRoute],
    seed: async (world) => {
      if (!world.pendingInvite)
        throw new Error("The pending invitation was not seeded.");
      const preview = await sessionCaller(baseUrl, "admin").call(
        getInviteRoute,
        { params: { token: world.pendingInvite.token } },
      );
      if (differencesFromSeeded(world.pendingInvite.preview, preview).length)
        throw new Error(
          "The pending invitation preview does not match the invitation.",
        );
      world.pendingInvite.preview = preview;
      return { snapshots: [read("admin", listInvitesRoute, { query: whole })] };
    },
  },
  {
    name: "identity providers",
    needs: [createIdentityProviderRoute, listIdentityProvidersRoute],
    seed: async (world) => {
      const clientSecret = "upgrade identity provider client secret";
      const provider = await callerOf(world, "admin").caller.call(
        createIdentityProviderRoute,
        {
          body: {
            preset: "generic-oidc",
            slug: "upgrade-idp",
            displayName: "Upgrade identity provider",
            fields: {
              issuer: `https://${receiverUrl.hostname}/`,
              clientId: "resolay-upgrade",
              clientSecret,
            },
          },
        },
      );
      return {
        identityFixture: {
          providerId: textAt(provider, "id"),
          clientSecret,
          userId: callerOf(world, "member").id,
          ...identityFixtureRows,
        },
        snapshots: [
          read("admin", listIdentityProvidersRoute, { query: whole }),
        ],
      };
    },
  },
  {
    name: "personal access token",
    needs: [createTokenRoute, listTokensRoute],
    seed: async (world) => {
      const member = callerOf(world, "member");
      const created = await member.caller.call(createTokenRoute, {
        body: {
          name: "Upgrade check",
          scopes: ["read", "tasks:write", "comments:write"],
          expiresInDays: 365,
        },
      });
      const signedIn = await enlist(world, "memberToken", {
        kind: "personalAccessToken",
        token: textAt(created, "secret"),
      });
      if (signedIn.id !== member.id) {
        throw new Error("The personal access token signs in as another actor.");
      }
      ok("the member's personal access token signs in as the member");
      return {
        snapshots: [
          read("memberToken", meRoute),
          {
            ...read("member", listTokensRoute, { query: whole }),
            without: [lastUseMovesWhenTheCheckCallsWithTheToken],
          },
        ],
      };
    },
  },
  {
    name: "agent",
    needs: [createAgentRoute, getAgentRoute, listAgentsRoute, oauthTokenRoute],
    seed: async (world) => {
      const created = await callerOf(world, "admin").caller.call(
        createAgentRoute,
        { body: agentProfile },
      );
      const agent = await enlist(world, "agent", {
        kind: "clientCredentials",
        clientId: textAt(created, "clientId"),
        clientSecret: textAt(created, "clientSecret"),
      });
      ok("the agent signs in with its client ID and secret");
      return {
        snapshots: [
          read("admin", listAgentsRoute, { query: whole }),
          read("admin", getAgentRoute, { params: { id: agent.id } }),
          read("agent", meRoute),
        ],
      };
    },
  },
  {
    name: "projects",
    needs: [
      createProjectRoute,
      getProjectRoute,
      listProjectsRoute,
      setProjectMemberRoute,
      listProjectMembersRoute,
      createStatusRoute,
      listStatusesRoute,
    ],
    seed: async (world) => {
      const admin = callerOf(world, "admin").caller;
      const engineering = await seedProject(
        admin,
        {
          key: "ENG",
          name: "Engineering",
          agentGuidance: "Run the tests before every hand-off.",
        },
        { name: "In review", type: "started", color: "#5e6ad2" },
      );
      const operations = await seedProject(
        admin,
        { key: "OPS", name: "Operations", agentGuidance: null },
        null,
      );
      const join = (
        project: SeededProject,
        actor: CallerName,
        role: "admin" | "member",
      ) =>
        admin.call(setProjectMemberRoute, {
          params: { key: project.key, actorId: callerOf(world, actor).id },
          body: { role },
        });
      await join(engineering, "member", "member");
      await join(engineering, "agent", "member");
      await join(operations, "member", "admin");
      world.projects = { engineering, operations };
      return {
        snapshots: [
          read("admin", listProjectsRoute, { query: whole }),
          read("member", listProjectsRoute, { query: whole }),
          read("agent", listProjectsRoute, { query: whole }),
          ...[engineering, operations].flatMap(({ key }) => [
            read("admin", getProjectRoute, { params: { key } }),
            read("admin", listProjectMembersRoute, {
              params: { key },
              query: whole,
            }),
            read("member", listStatusesRoute, { params: { key } }),
          ]),
        ],
      };
    },
  },
  {
    name: "saved views",
    needs: [
      createViewRoute,
      createFavoriteRoute,
      listViewsRoute,
      getViewRoute,
      listFavoritesRoute,
    ],
    seed: async (world) => {
      const admin = callerOf(world, "admin").caller;
      const teamId = seeded(world, "projects").engineering.id;
      const saved = await admin.call(createViewRoute, {
        body: { name: "Open", teamId, shared: true },
      });
      const id = textAt(saved, "id");
      await admin.call(createFavoriteRoute, { body: { type: "view", id } });
      return {
        snapshots: [
          read("admin", listViewsRoute, { query: whole }),
          read("admin", getViewRoute, { params: { id } }),
          read("admin", listFavoritesRoute, { query: {} }),
        ],
      };
    },
  },
  {
    name: "labels",
    needs: [
      createLabelGroupRoute,
      createLabelRoute,
      listLabelGroupsRoute,
      listLabelsRoute,
    ],
    seed: async (world) => {
      const admin = callerOf(world, "admin").caller;
      const { engineering } = seeded(world, "projects");
      const area = await admin.call(createLabelGroupRoute, {
        body: { name: "Area" },
      });
      const label = async (body: {
        name: string;
        color: string;
        groupId?: string;
        projectId?: string;
      }) => textAt(await admin.call(createLabelRoute, { body }), "id");
      world.labels = {
        api: await label({
          name: "api",
          color: "#1f6feb",
          groupId: textAt(area, "id"),
        }),
        web: await label({
          name: "web",
          color: "#8250df",
          groupId: textAt(area, "id"),
        }),
        flaky: await label({
          name: "flaky",
          color: "#d1242f",
          projectId: engineering.id,
        }),
      };
      return {
        snapshots: [
          read("member", listLabelsRoute, {
            query: { ...whole, project: engineering.key },
          }),
          read("member", listLabelGroupsRoute, {
            query: { ...whole, project: engineering.key },
          }),
          read("admin", listLabelsRoute, { query: whole }),
        ],
      };
    },
  },
  {
    name: "agent webhook",
    needs: [
      setAgentWebhookRoute,
      getAgentWebhookRoute,
      listDeliveriesRoute,
      pingWebhookRoute,
    ],
    seed: async (world) => {
      const agentId = callerOf(world, "agent").id;
      const receiverPath = "/webhooks/agent";
      const webhook = await callerOf(world, "admin").caller.call(
        setAgentWebhookRoute,
        {
          params: { id: agentId },
          body: { url: receiverUrlFor(receiverUrl, receiverPath) },
        },
      );
      const webhookId = textAt(webhook, "id");
      return {
        webhooks: [
          { webhookId, receiverPath, secret: textAt(webhook, "secret") },
        ],
        snapshots: [
          read("admin", getAgentWebhookRoute, { params: { id: agentId } }),
          read("admin", listDeliveriesRoute, {
            params: { id: webhookId },
            query: whole,
          }),
        ],
      };
    },
  },
  {
    name: "workspace webhook",
    needs: [
      createWebhookRoute,
      getWebhookRoute,
      listWebhooksRoute,
      listDeliveriesRoute,
      pingWebhookRoute,
    ],
    seed: async (world) => {
      const receiverPath = "/webhooks/workspace";
      const { engineering } = seeded(world, "projects");
      const webhook = await callerOf(world, "admin").caller.send(
        "POST",
        createWebhookRoute.path,
        {
          url: receiverUrlFor(receiverUrl, receiverPath),
          description: "Task and comment events of Engineering",
          ...teamWebhookSince(startPoint, engineering.id),
        },
      );
      const webhookId = textAt(webhook, "id");
      return {
        webhooks: [
          { webhookId, receiverPath, secret: textAt(webhook, "secret") },
        ],
        snapshots: [
          read("admin", listWebhooksRoute, { query: whole }),
          read("admin", getWebhookRoute, { params: { id: webhookId } }),
          read("admin", listDeliveriesRoute, {
            params: { id: webhookId },
            query: whole,
          }),
        ],
      };
    },
  },
  {
    name: "tasks and hand-offs",
    needs: [
      createTaskRoute,
      updateTaskRoute,
      getTaskRoute,
      getTaskTimelineRoute,
      getTaskGraphRoute,
      createDependencyRoute,
      archiveTaskRoute,
      listTasksRoute,
    ],
    seed: async (world) => {
      const admin = callerOf(world, "admin");
      const member = callerOf(world, "member");
      const agent = callerOf(world, "agent");
      const { engineering, operations } = seeded(world, "projects");
      const labels = seeded(world, "labels");
      const highestNumbers = new Map<string, number>();
      const create = async (
        as: SignedIn,
        body: RequestOptions<typeof createTaskRoute>["body"],
      ) => {
        const result = await as.caller.call(createTaskRoute, { body });
        const number = numberAt(result, "task", "number");
        highestNumbers.set(
          body.projectId,
          Math.max(highestNumbers.get(body.projectId) ?? 0, number),
        );
        return textAt(result, "task", "id");
      };
      const update = (
        as: SignedIn,
        ref: string,
        body: RequestOptions<typeof updateTaskRoute>["body"],
      ) => as.caller.call(updateTaskRoute, { params: { ref }, body });
      const handOff = (
        as: SignedIn,
        ref: string,
        to: SignedIn | null,
        handoffNote: string,
      ) => update(as, ref, { delegateId: to?.id ?? null, handoffNote });

      const csvExport = await create(admin, {
        projectId: engineering.id,
        title: "Add CSV export",
        description: `Export the task list as CSV. @${memberAccount.handle} checks the header row.`,
        assigneeId: admin.id,
        priority: 2,
        dueOn: "2027-03-31",
        labelIds: [labels.api, labels.flaky],
      });
      await handOff(
        admin,
        csvExport,
        agent,
        "Add the CSV export; the spec is in the description.",
      );
      await update(agent, csvExport, {
        statusId: statusId(engineering, "In review"),
      });
      await handOff(
        agent,
        csvExport,
        null,
        "Should the export include archived tasks?",
      );
      await handOff(
        admin,
        csvExport,
        member,
        "Please answer the question about archived tasks.",
      );
      await handOff(member, csvExport, null, "Leave archived tasks out.");

      const exportApi = await create(agent, {
        projectId: engineering.id,
        title: "Export API",
        parentId: csvExport,
        assigneeId: agent.id,
      });
      const exportButton = await create(admin, {
        projectId: engineering.id,
        title: "Export button",
        parentId: csvExport,
        assigneeId: member.id,
        labelIds: [labels.web],
      });
      await member.caller.call(createDependencyRoute, {
        params: { ref: exportButton },
        body: { blockerId: exportApi },
      });
      const certificates = await create(member, {
        projectId: operations.id,
        title: "Rotate certificates",
        assigneeId: member.id,
        priority: 1,
      });
      await member.caller.call(createDependencyRoute, {
        params: { ref: certificates },
        body: { blockerId: csvExport },
      });
      await update(agent, exportApi, {
        statusId: statusId(engineering, "Done"),
      });
      const retiredExporter = await create(admin, {
        projectId: engineering.id,
        title: "Retire the old exporter",
        assigneeId: member.id,
      });
      await admin.caller.call(archiveTaskRoute, {
        params: { ref: retiredExporter },
      });
      ok(
        "the tasks went through four hand-offs, sub-tasks, dependencies and an archive",
      );

      world.tasks = {
        csvExport,
        exportApi,
        exportButton,
        certificates,
        retiredExporter,
      };
      return {
        projectCounters: [engineering, operations].map(({ id, key }) => ({
          id,
          key,
          nextNumber: (highestNumbers.get(id) ?? 0) + 1,
        })),
        handOff: {
          taskId: csvExport,
          agentId: agent.id,
          agentHandle: agentProfile.handle,
        },
        snapshots: [
          ...[
            csvExport,
            exportApi,
            exportButton,
            retiredExporter,
            certificates,
          ].flatMap((ref) => taskReads("admin", ref)),
          ...taskReads("agent", csvExport),
          ...taskReads("member", certificates),
          read("admin", listTasksRoute, {
            query: { ...whole, project: engineering.key },
          }),
          read("admin", listTasksRoute, {
            query: { ...whole, archived: "true" },
          }),
          read("member", listTasksRoute, { query: { ...whole, holder: "me" } }),
          read("agent", listTasksRoute, { query: whole }),
        ],
      };
    },
  },
  {
    name: "comments",
    needs: [
      createCommentRoute,
      updateCommentRoute,
      deleteCommentRoute,
      listCommentsRoute,
      updateTaskRoute,
    ],
    seed: async (world) => {
      for (const type of commentTypesOffered(world.openApiDocument)) {
        if (!hasCommentRecipe(type)) {
          throw new Error(
            `The server offers comment type ${type}, and the seed has no recipe for it.`,
          );
        }
        await commentRecipes[type](world);
        ok(`wrote comments of type ${type}`);
      }
      const tasks = seeded(world, "tasks");
      return {
        snapshots: [
          tasks.csvExport,
          tasks.exportApi,
          tasks.exportButton,
          tasks.certificates,
        ].map((ref) =>
          read("admin", listCommentsRoute, { params: { ref }, query: whole }),
        ),
      };
    },
  },
  {
    name: "notifications",
    needs: [
      subscribeToTaskRoute,
      listTaskSubscribersRoute,
      listNotificationsRoute,
      updateNotificationRoute,
      getNotificationSettingsRoute,
      updateNotificationSettingsRoute,
    ],
    seed: async (world) => {
      const admin = callerOf(world, "admin").caller;
      const member = callerOf(world, "member");
      const tasks = seeded(world, "tasks");
      await admin.call(subscribeToTaskRoute, {
        params: { ref: tasks.exportApi, userId: member.id },
      });
      const memberInbox: ExpectedInbox = {
        caller: "member",
        groups: [
          {
            taskId: tasks.csvExport,
            because: "the CSV export, which the admin handed to the member",
          },
          {
            taskId: tasks.exportButton,
            because:
              "the export button, which the admin assigned to the member",
          },
          {
            taskId: tasks.retiredExporter,
            because: "the old exporter, which the admin assigned to the member",
          },
        ],
      };
      const adminInbox: ExpectedInbox = {
        caller: "admin",
        groups: [
          {
            taskId: tasks.csvExport,
            because:
              "the CSV export the admin created, on which the member commented",
          },
          {
            taskId: tasks.exportButton,
            because:
              "the export button the admin created, which the finished export API unblocked",
          },
        ],
      };
      const inbox = await settledInbox(world, memberInbox);
      const [newest, second] = inbox;
      if (!newest || !second) {
        throw new Error(
          `The member's inbox holds ${inbox.length} groups; the seed needs two.`,
        );
      }
      await member.caller.call(updateNotificationRoute, {
        params: { id: textAt(newest, "id") },
        body: { read: true },
      });
      await member.caller.call(updateNotificationRoute, {
        params: { id: textAt(second, "id") },
        body: { snoozedUntilAt: "2099-01-01T00:00:00Z" },
      });
      await member.caller.call(updateNotificationSettingsRoute, {
        body: {
          notificationCategoryPreferences: {
            statusChanges: { desktop: false },
          },
        },
      });
      ok(
        `the member's inbox holds ${inbox.length} groups; one is read and one snoozed`,
      );
      return {
        inboxes: [memberInbox, adminInbox],
        snapshots: [
          ...Object.values(tasks).map((ref) =>
            read("admin", listTaskSubscribersRoute, {
              params: { ref },
              query: whole,
            }),
          ),
          read("member", listNotificationsRoute, {
            query: { ...whole, includeSnoozed: "true" },
          }),
          read("member", listNotificationsRoute, { query: whole }),
          read("member", listNotificationsRoute, {
            query: { ...whole, unreadOnly: "true" },
          }),
          read("admin", listNotificationsRoute, {
            query: { ...whole, includeSnoozed: "true" },
          }),
          read("member", getNotificationSettingsRoute),
        ],
      };
    },
  },
  {
    name: "chat integrations",
    needs: [
      createProjectChatIntegrationRoute,
      createMyChatIntegrationRoute,
      listProjectChatIntegrationsRoute,
      listMyChatIntegrationsRoute,
      pingChatIntegrationRoute,
    ],
    seed: async (world) => {
      const { engineering } = seeded(world, "projects");
      const projectPath = "/chat/project";
      const memberPath = "/chat/member";
      const projectChannel = await callerOf(world, "admin").caller.call(
        createProjectChatIntegrationRoute,
        {
          params: { key: engineering.key },
          body: {
            target: "slack",
            url: receiverUrlFor(receiverUrl, projectPath),
            types: ["task.created", "task.delegated"],
          },
        },
      );
      const memberChannel = await callerOf(world, "member").caller.call(
        createMyChatIntegrationRoute,
        {
          body: {
            target: "discord",
            url: receiverUrlFor(receiverUrl, memberPath),
            mentions: true,
          },
        },
      );
      return {
        chats: [
          {
            integrationId: textAt(projectChannel, "id"),
            target: "slack",
            manager: "admin",
            receiverPath: projectPath,
          },
          {
            integrationId: textAt(memberChannel, "id"),
            target: "discord",
            manager: "member",
            receiverPath: memberPath,
          },
        ],
        snapshots: [
          read("admin", listProjectChatIntegrationsRoute, {
            params: { key: engineering.key },
            query: whole,
          }),
          read("member", listMyChatIntegrationsRoute, { query: whole }),
        ],
      };
    },
  },
  {
    name: "event log views",
    needs: [listEventsRoute],
    seed: async () => ({
      snapshots: (["member", "agent"] as const).map((caller) =>
        read(caller, listEventsRoute, { query: { after: 0, limit: 500 } }),
      ),
    }),
  },
];

function signedWith(delivery: Delivery, secret: string): boolean {
  const {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signatures = "",
  } = delivery.headers;
  const expected = createHmac(
    "sha256",
    Buffer.from(secret.replace(/^whsec_/, ""), "base64"),
  )
    .update(`${id}.${timestamp}.${delivery.body}`)
    .digest();
  return signatures.split(" ").some((entry) => {
    const [version, signature = ""] = entry.split(",");
    const given = Buffer.from(signature, "base64");
    return (
      version === "v1" &&
      given.length === expected.length &&
      timingSafeEqual(given, expected)
    );
  });
}

async function deliveriesSettled(
  admin: ApiCaller,
  webhook: WebhookEndpoint,
): Promise<number> {
  const deadline = Date.now() + settleMs;
  for (;;) {
    const states = itemsAt(
      await admin.call(listDeliveriesRoute, {
        params: { id: webhook.webhookId },
        query: whole,
      }),
      "data",
    ).map((delivery) => textAt(delivery, "state"));
    if (states.includes("dead")) {
      throw new Error(`The ${webhook.section} has a dead delivery.`);
    }
    if (!states.includes("pending")) return states.length;
    if (Date.now() > deadline) {
      throw new Error(
        `The ${webhook.section} still had pending deliveries after ${settleMs / 1000} s.`,
      );
    }
    await sleep(250);
  }
}

async function settledInbox(
  world: World,
  { caller, groups }: ExpectedInbox,
): Promise<Json[]> {
  const owner = callerOf(world, caller).caller;
  const deadline = Date.now() + settleMs;
  let previousRead: string | undefined;
  for (;;) {
    const inbox = itemsAt(
      await owner.call(listNotificationsRoute, {
        query: { ...whole, includeSnoozed: "true" },
      }),
      "data",
    );
    const missing = groupsMissingFrom(inbox, groups);
    const read = JSON.stringify(inbox);
    if (missing.length === 0 && read === previousRead) return inbox;
    if (Date.now() > deadline) {
      throw new Error(
        missing.length > 0
          ? `After ${settleMs / 1000} s the ${caller}'s inbox still lacks the group of ${missing.map((group) => group.because).join("; ")}.`
          : `After ${settleMs / 1000} s the ${caller}'s inbox still changes between two reads.`,
      );
    }
    previousRead = read;
    await sleep(250);
  }
}

async function settleWebhook(
  admin: ApiCaller,
  receiver: Receiver,
  webhook: WebhookEndpoint,
): Promise<void> {
  const ping = await admin.call(pingWebhookRoute, {
    params: { id: webhook.webhookId },
  });
  const pingSeq = String(numberAt(ping, "seq"));
  await receiver.waitFor(
    `the ping of the ${webhook.section} at ${webhook.receiverPath}`,
    () => {
      const arrived = receiver.at(webhook.receiverPath);
      const forged = arrived.find(
        (delivery) => !signedWith(delivery, webhook.secret),
      );
      if (forged) {
        throw new Error(
          `The ${webhook.section} delivered event ${forged.headers["webhook-id"]} with a signature its secret does not make.`,
        );
      }
      return arrived.find(
        (delivery) => delivery.headers["resolay-event-seq"] === pingSeq,
      );
    },
  );
  const delivered = await deliveriesSettled(admin, webhook);
  ok(
    `the ${webhook.section} delivered ${delivered} events, each signed with its secret, and none is pending`,
  );
}

async function settleChat(
  world: World,
  receiver: Receiver,
  chat: ChatEndpoint,
): Promise<void> {
  await pingChat(receiver, chat, () =>
    callerOf(world, chat.manager).caller.call(pingChatIntegrationRoute, {
      params: { id: chat.integrationId },
    }),
  );
  ok(
    `the ${chat.target} integration at ${chat.receiverPath} posts its own ping to its sealed URL`,
  );
}

function assertWholeList(request: SnapshotRequest, body: Json): void {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return;
  const limit = new URLSearchParams(request.path.split("?")[1]).get("limit");
  const { data, nextCursor } = body;
  if (
    typeof nextCursor === "string" ||
    (limit !== null && Array.isArray(data) && data.length >= Number(limit))
  ) {
    throw new Error(
      `GET ${request.path} as ${request.caller} fills a page, so its snapshot would miss items.`,
    );
  }
}

const receiver = await startReceiver(listen);
try {
  const anonymous = sessionCaller(baseUrl, "admin");
  const openApiDocument = await anonymous.call(openApiDocumentRoute);
  const offered = offeredRoutes(openApiDocument);
  await anonymous.call(setupRoute, {
    body: {
      token: setupToken,
      workspaceName: "Upgrade check",
      admin: adminAccount,
    },
  });
  const world: World = { openApiDocument, signedIn: new Map() };
  await enlist(world, "admin", passwordOf(adminAccount));
  ok("setup creates the workspace, and its admin signs in with a password");

  const parts: (SeededPart & { section: SectionName })[] = [];
  for (const section of sections) {
    const missing = section.needs
      .map(routeKey)
      .filter((route) => !offered.has(route));
    const plan = planSection(
      { name: section.name, since: firstReleaseWithSection[section.name] },
      missing,
      startPoint,
    );
    if (plan.decision === "fail") {
      throw new Error(`The ${section.name} section must run: ${plan.because}.`);
    }
    if (plan.decision === "skip") {
      console.log(`skipped: ${section.name}, ${plan.because}`);
      continue;
    }
    parts.push({ section: section.name, ...(await section.seed(world)) });
    ok(`seeded ${section.name}`);
  }

  const admin = callerOf(world, "admin").caller;
  const webhooks = parts.flatMap(({ section, webhooks = [] }) =>
    webhooks.map((webhook) => ({ section, ...webhook })),
  );
  const chats = parts.flatMap(({ section, chats = [] }) =>
    chats.map((chat) => ({ section, ...chat })),
  );
  for (const webhook of webhooks) await settleWebhook(admin, receiver, webhook);
  for (const chat of chats) await settleChat(world, receiver, chat);
  for (const { inboxes = [] } of parts) {
    for (const inbox of inboxes) {
      await settledInbox(world, inbox);
      ok(
        `the ${inbox.caller}'s inbox holds the ${inbox.groups.length} groups the seed's writes make and reads the same twice`,
      );
    }
  }

  const snapshots: Snapshot[] = [];
  for (const { section, snapshots: requests } of parts) {
    for (const request of requests) {
      const body = await callerOf(world, request.caller).caller.send(
        "GET",
        request.path,
      );
      assertWholeList(request, body);
      snapshots.push({
        section,
        caller: request.caller,
        path: request.path,
        body: request.expected(request.without.reduce(withoutField, body)),
      });
    }
  }
  ok(`read ${snapshots.length} snapshots, each as its caller`);
  const events = await readEventLog(admin, 0);
  ok(`the admin reads ${events.length} events`);

  const manifest: Manifest = {
    sections: parts.map((part) => part.section),
    callers: Object.fromEntries(
      [...world.signedIn].map(([name, { credential }]) => [name, credential]),
    ),
    signedIn: Object.fromEntries(
      [...world.signedIn].map(([name, { caller, id }]) => [
        name,
        { id, headers: caller.heldHeaders() },
      ]),
    ),
    snapshots,
    webhooks: webhooks.map((webhook) => ({
      ...webhook,
      lastSeq: Math.max(
        ...receiver
          .at(webhook.receiverPath)
          .map(({ headers }) => Number(headers["resolay-event-seq"])),
      ),
    })),
    chats,
    handOff: parts.find((part) => part.handOff)?.handOff ?? null,
    identityFixture:
      parts.find((part) => part.identityFixture)?.identityFixture ?? null,
    pendingInvite: parts.some((part) => part.section === "pending invitation")
      ? (world.pendingInvite ?? null)
      : null,
    projectCounters:
      parts.find((part) => part.projectCounters)?.projectCounters ?? [],
    events,
  };
  const gaps = manifestGaps(manifest, startPoint);
  if (gaps.length > 0) {
    throw new Error(
      `The manifest would lack ${gaps.join("; ")}, so the seed does not write it.`,
    );
  }
  writeManifest(manifestPath, manifest);
  ok(
    `wrote the manifest of the ${manifest.sections.length} sections that ran to ${manifestPath}`,
  );
  console.log("upgrade seed: passed");
} catch (error) {
  console.error(`upgrade seed: failed\n${messageOf(error)}`);
  process.exitCode = 1;
} finally {
  await receiver.close();
}
