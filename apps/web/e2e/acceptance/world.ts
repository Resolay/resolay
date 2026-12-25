import { type Browser, expect } from "@playwright/test";
import {
  type ActorId,
  createAgentRoute,
  createCommentRoute,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createTokenRoute,
  createWebhookRoute,
  deleteInviteRoute,
  listAgentsRoute,
  listCommentsRoute,
  listInvitesRoute,
  listLabelsRoute,
  listNotificationsRoute,
  listOAuthGrantsRoute,
  listOutcomesRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTasksRoute,
  listTokensRoute,
  listUsersRoute,
  listWebhooksRoute,
  type Priority,
  type Project,
  rotateAgentSecretRoute,
  type Scope,
  setProjectMemberRoute,
  subscribeToTaskRoute,
  type TaskIdentifier,
  type UpdateTask,
  updateNotificationRoute,
  updateTaskRoute,
  updateUserRoute,
  updateWebhookRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { agentApi, signedInApi } from "../api.ts";
import { admin, databaseUrlVariable, serverUrl } from "../instance.ts";
import { testClient } from "../mcp-client.ts";
import { passphrases } from "../passphrases.ts";
import { joinByInvite, type Person } from "../people.ts";
import { signIn } from "../sign-in.ts";
import { fromItsOwnAddress } from "../test.ts";

export const personas = {
  viewer: {
    displayName: "Mira Castell",
    handle: "mira",
    email: "mira@example.test",
    password: passphrases.viewer,
    role: "admin",
  },
  member: {
    displayName: "Teo Varga",
    handle: "teo",
    email: "teo@example.test",
    password: passphrases.member,
    role: "member",
  },
  newcomer: {
    displayName: "Noor Haddad",
    handle: "noor",
    email: "noor@example.test",
    password: passphrases.newcomer,
    role: "member",
  },
} as const satisfies Record<string, Person>;

export type PersonaId = keyof typeof personas;

const colleague = {
  displayName: "Lena Brandt",
  handle: "lena",
  email: "lena@example.test",
  password: passphrases.colleague,
  role: "member",
} as const satisfies Person;

const people = { ...personas, colleague };

type PersonId = keyof typeof people;

const agent = {
  displayName: "Atlas",
  handle: "atlas",
  description: "Plans and carries out routine site work.",
};

const acceptanceProject = { key: "WEB", name: "Website Relaunch" };

const emptyProject = { key: "RES", name: "Research" };

const labelColors = {
  Design: "#8b5cf6",
  Frontend: "#0ea5e9",
  Content: "#f59e0b",
} as const;

type LabelName = keyof typeof labelColors;

type StatusName = "Backlog" | "Todo" | "In Progress" | "Done" | "Canceled";

type Teller = "viewer" | "member" | "colleague" | "agent";

type Holding = {
  status?: StatusName;
  priority?: Priority;
  assignee?: Teller | null;
  delegate?: Teller | null;
  handoffNote?: string;
};

type Comment = { by: Teller; comment: string };

type Step =
  | { by: Teller; change: Holding }
  | Comment
  | { by: "agent"; progress: string }
  | { by: Exclude<Teller, "agent">; subscribe: true };

type Story = {
  id: string;
  title: string;
  description?: string;
  createdBy: Exclude<Teller, "agent">;
  opening: Holding & { status: StatusName; priority: Priority };
  labels?: readonly LabelName[];
  pullRequests?: UpdateTask["pullRequests"];
  steps?: readonly [...Step[], Comment];
  readByViewer?: true;
};

const taskText = {
  description:
    "The new CDN resizes images at the edge, so the pipeline no longer needs its own resize step.",
  reply: "Thanks. Starting the cutover on Thursday morning.",
};

const stories = [
  {
    id: "navigationAudit",
    title: "Audit the navigation labels",
    createdBy: "viewer",
    opening: { status: "Todo", priority: 2, assignee: "viewer" },
    labels: ["Design"],
  },
  {
    id: "launchPost",
    title: "Write the launch announcement",
    createdBy: "viewer",
    opening: { status: "Backlog", priority: 3, assignee: "colleague" },
    labels: ["Content"],
    steps: [
      { by: "colleague", comment: "First draft is in the shared folder." },
    ],
    readByViewer: true,
  },
  {
    id: "heroImages",
    title: "Compress the hero images",
    createdBy: "viewer",
    opening: {
      status: "In Progress",
      priority: 2,
      assignee: "member",
      delegate: "agent",
      handoffNote: "Keep every image under 200 KB.",
    },
    labels: ["Frontend"],
  },
  {
    id: "pricingOverflow",
    title: "Fix the pricing table overflow on small screens",
    createdBy: "member",
    opening: { status: "In Progress", priority: 1, assignee: "viewer" },
    labels: ["Frontend"],
  },
  {
    id: "imagePipeline",
    title: "Move the image pipeline to the new CDN",
    description: `${taskText.description}\n\n- Keep every existing image URL working\n- Compare the cache hit rate for a week after the move`,
    createdBy: "viewer",
    opening: { status: "Todo", priority: 0, assignee: "viewer" },
    pullRequests: [
      { url: "https://github.com/acme/web/pull/128", title: "Use the new CDN" },
      { url: "https://github.com/acme/image-pipeline/pull/7" },
    ],
    steps: [
      { by: "member", change: { priority: 2 } },
      {
        by: "viewer",
        change: {
          delegate: "agent",
          handoffNote: "Plan the cutover first, then wait for review.",
        },
      },
      {
        by: "agent",
        progress: "Listed the 214 image routes the old pipeline serves.",
      },
      { by: "agent", progress: "Drafted the cutover plan with a rollback." },
      {
        by: "member",
        comment: "The old bucket stays read-only until Friday.",
      },
      { by: "agent", progress: "The cutover plan is ready for review." },
      {
        by: "agent",
        change: {
          delegate: null,
          handoffNote: "The plan is ready. The cutover needs your go-ahead.",
        },
      },
      { by: "viewer", change: { status: "In Progress" } },
      { by: "viewer", comment: taskText.reply },
    ],
  },
  {
    id: "blogRedirects",
    title: "Set up redirects from the old blog",
    createdBy: "member",
    opening: { status: "Todo", priority: 4 },
    steps: [
      { by: "viewer", subscribe: true },
      {
        by: "colleague",
        comment: "The old blog has 312 posts. I exported the list.",
      },
    ],
  },
  {
    id: "cookieBanner",
    title: "Review the cookie banner copy",
    createdBy: "member",
    opening: {
      status: "Todo",
      priority: 3,
      assignee: "member",
      delegate: "viewer",
      handoffNote: "Check the wording against the privacy page.",
    },
    labels: ["Content"],
  },
  {
    id: "structuredData",
    title: "Add structured data to product pages",
    createdBy: "colleague",
    opening: { status: "Backlog", priority: 0 },
  },
  {
    id: "analyticsProvider",
    title: "Choose the analytics provider",
    createdBy: "viewer",
    opening: { status: "Done", priority: 3, assignee: "viewer" },
  },
  {
    id: "accessibilityStatement",
    title: "Draft the accessibility statement",
    createdBy: "colleague",
    opening: { status: "Backlog", priority: 4, assignee: "viewer" },
    labels: ["Content"],
    readByViewer: true,
  },
  {
    id: "mobileCheckout",
    title: "Test checkout on older phones",
    createdBy: "member",
    opening: { status: "Canceled", priority: 3, assignee: "member" },
  },
  {
    id: "releaseChecklist",
    title: "Prepare the release checklist",
    createdBy: "viewer",
    opening: { status: "Todo", priority: 1, assignee: "colleague" },
    steps: [
      { by: "colleague", comment: "Added the rollback and the DNS steps." },
    ],
    readByViewer: true,
  },
] as const satisfies readonly Story[];

type StoryId = (typeof stories)[number]["id"];

const personalApiKey = {
  name: "Release automation",
  scopes: ["read", "tasks:write"] satisfies Scope[],
};

const unusedMcpClient = "Test client";

export const frozenNow = new Date("2026-03-06T17:00:00Z");

const firstMoment = new Date("2026-03-02T08:00:00Z");

const minutesBetweenMoments = 97;

export type World = {
  project: { key: string; name: string };
  outcome: { id: string; name: string };
  emptyProject: { key: string; name: string };
  tasks: Record<StoryId, string>;
  taskText: { description: string; reply: string };
  unreadInbox: Record<PersonaId, number>;
};

export async function seedAcceptanceWorld(browser: Browser): Promise<World> {
  const adminApi = await signedInApi(admin);
  const ids = await ensurePeople(adminApi);
  await adminApi.request(updateUserRoute, {
    params: { id: ids.viewer },
    body: { workspaceRole: "owner" },
  });
  const viewerApi = await signedInApi(personas.viewer);
  const clients: Record<Exclude<Teller, "agent">, Client> = {
    viewer: viewerApi,
    member: await signedInApi(personas.member),
    colleague: await signedInApi(colleague),
  };
  const project = await ensureProject(viewerApi, acceptanceProject);
  await ensureProject(viewerApi, emptyProject);
  const outcomeName = "Website delivery";
  const outcome =
    (
      await viewerApi.requestAll(listOutcomesRoute, { query: { limit: 200 } })
    ).find((item) => item.name === outcomeName) ??
    (await viewerApi.request(createOutcomeRoute, {
      body: { name: outcomeName, leadTeamId: project.id },
    }));
  const atlas = await ensureAgent(viewerApi);
  for (const member of [ids.member, ids.newcomer, ids.colleague, atlas.id]) {
    await viewerApi.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: member },
      body: { role: "member" },
    });
  }
  const labelIds = await ensureLabels(viewerApi, project);
  const statusIds = await statusesOf(viewerApi, project);
  const actorIds: Record<Teller, ActorId> = { ...ids, agent: atlas.id };
  let asAgent: Promise<Client> | undefined;
  const clientOf = (teller: Teller): Promise<Client> => {
    if (teller !== "agent") return Promise.resolve(clients[teller]);
    asAgent ??= atlas
      .credentials()
      .then((credentials) => agentApi(credentials));
    return asAgent;
  };
  const holding = (wanted: Holding) => ({
    ...(wanted.status === undefined
      ? {}
      : { statusId: statusIds(wanted.status) }),
    ...(wanted.priority === undefined ? {} : { priority: wanted.priority }),
    ...(wanted.assignee === undefined
      ? {}
      : {
          assigneeId:
            wanted.assignee === null ? null : actorIds[wanted.assignee],
        }),
    ...(wanted.delegate === undefined
      ? {}
      : {
          delegateId:
            wanted.delegate === null ? null : actorIds[wanted.delegate],
        }),
    ...(wanted.handoffNote === undefined
      ? {}
      : { handoffNote: wanted.handoffNote }),
  });

  async function tell(story: Story): Promise<string> {
    const author = await clientOf(story.createdBy);
    const { task } = await author.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: story.title,
        pullRequests: story.pullRequests,
        ...(story.description === undefined
          ? {}
          : { description: story.description }),
        ...holding(story.opening),
        ...(story.labels === undefined
          ? {}
          : { labelIds: story.labels.map((name) => labelIds[name]) }),
      },
    });
    const params = { ref: task.identifier };
    for (const step of story.steps ?? []) {
      const actor = await clientOf(step.by);
      if ("change" in step) {
        await actor.request(updateTaskRoute, {
          params,
          body: holding(step.change),
        });
      } else if ("comment" in step) {
        await actor.request(createCommentRoute, {
          params,
          body: { body: step.comment },
        });
      } else if ("progress" in step) {
        await actor.request(createCommentRoute, {
          params,
          body: { type: "agent_progress", body: step.progress },
        });
      } else {
        await actor.request(subscribeToTaskRoute, {
          params: { ...params, userId: "me" },
        });
      }
    }
    return task.identifier;
  }

  async function toldInFull(
    identifier: TaskIdentifier,
    story: Story,
  ): Promise<string> {
    const said = (
      await viewerApi.requestAll(listCommentsRoute, {
        params: { ref: identifier },
      })
    )
      .filter((comment) => comment.type !== "handoff")
      .map((comment) => `${comment.authorId} said ${comment.body}`);
    const meant = (story.steps ?? []).flatMap((step) => {
      if ("comment" in step)
        return [`${actorIds[step.by]} said ${step.comment}`];
      if ("progress" in step)
        return [`${actorIds.agent} said ${step.progress}`];
      return [];
    });
    if (said.join("\n") !== meant.join("\n")) {
      throw new Error(
        `${identifier} "${story.title}" was told only in part: it holds the comments ${JSON.stringify(said)}, not ${JSON.stringify(meant)}. Each story ends with a comment, so one that stopped part way lacks at least that one. Seed the acceptance workspace into a fresh database.`,
      );
    }
    return identifier;
  }

  const told = new Map(
    (
      await viewerApi.requestAll(listTasksRoute, {
        query: { project: project.key, limit: 200 },
      })
    ).map((task) => [task.title, task.identifier]),
  );
  const tasks = {} as Record<StoryId, string>;
  for (const story of stories) {
    const identifier = told.get(story.title);
    tasks[story.id] =
      identifier === undefined
        ? await tell(story)
        : await toldInFull(identifier, story);
  }

  const keys = await viewerApi.requestAll(listTokensRoute, {
    query: { limit: 200 },
  });
  if (!keys.some((key) => key.name === personalApiKey.name)) {
    await viewerApi.request(createTokenRoute, {
      body: { ...personalApiKey, expiresInDays: null },
    });
  }
  const webhooks = await viewerApi.requestAll(listWebhooksRoute, {
    query: { limit: 200 },
  });
  if (
    !webhooks.some(
      (webhook) => webhook.resource === "team" && webhook.teamId === project.id,
    )
  ) {
    const created = await viewerApi.request(createWebhookRoute, {
      body: {
        resource: "team",
        teamId: project.id,
        url: "http://127.0.0.1:9/hooks/web",
        description: "Deploy alerts",
      },
    });
    await viewerApi.request(updateWebhookRoute, {
      params: { id: created.id },
      body: { disabledReason: "paused" },
    });
  }
  await ensureUnusedGrant(browser, viewerApi);

  await withDatabase(async (database) => {
    await expect
      .poll(() => notificationsCaughtUp(database), { timeout: 30_000 })
      .toBe(true);
    await markReadByViewer(viewerApi, tasks);
    await fixMoments(database, {
      taskIds: await taskIdsOf(viewerApi, project),
      personIds: Object.values(ids),
    });
  });

  const newcomerApi = await signedInApi(personas.newcomer);
  return {
    project: acceptanceProject,
    outcome: { id: outcome.id, name: outcome.name },
    emptyProject,
    tasks,
    taskText,
    unreadInbox: {
      viewer: await unreadCount(viewerApi),
      member: await unreadCount(clients.member),
      newcomer: await unreadCount(newcomerApi),
    },
  };
}

async function ensurePeople(
  adminApi: Client,
): Promise<Record<PersonId, ActorId>> {
  const users = await adminApi.requestAll(listUsersRoute, {
    query: { limit: 200 },
  });
  const invites = await adminApi.requestAll(listInvitesRoute, {
    query: { limit: 200 },
  });
  const ids = {} as Record<PersonId, ActorId>;
  for (const [name, person] of Object.entries(people) as [PersonId, Person][]) {
    const existing = users.find((user) => user.email === person.email);
    if (existing !== undefined) {
      ids[name] = existing.id;
      continue;
    }
    for (const stale of invites.filter(
      (invite) => invite.email === person.email,
    )) {
      await adminApi.request(deleteInviteRoute, { params: { id: stale.id } });
    }
    ids[name] = (await joinByInvite(adminApi, person)).id;
  }
  return ids;
}

async function ensureProject(
  api: Client,
  wanted: { key: string; name: string },
): Promise<Project> {
  const projects = await api.requestAll(listProjectsRoute);
  return (
    projects.find((project) => project.key === wanted.key) ??
    (await api.request(createProjectRoute, { body: wanted }))
  );
}

async function ensureAgent(api: Client) {
  const agents = await api.requestAll(listAgentsRoute, {
    query: { limit: 200 },
  });
  const existing = agents.find((each) => each.handle === agent.handle);
  if (existing !== undefined) {
    return {
      id: existing.id,
      credentials: () =>
        api.request(rotateAgentSecretRoute, { params: { id: existing.id } }),
    };
  }
  const created = await api.request(createAgentRoute, { body: agent });
  return { id: created.id, credentials: async () => created };
}

async function ensureUnusedGrant(browser: Browser, viewerApi: Client) {
  const { data: grants } = await viewerApi.request(listOAuthGrantsRoute);
  if (grants.some((grant) => grant.client.name === unusedMcpClient)) return;
  const context = await browser.newContext({ baseURL: serverUrl.origin });
  try {
    await fromItsOwnAddress(context);
    const page = await context.newPage();
    await signIn(page, personas.viewer);
    const client = await testClient(unusedMcpClient);
    await client.connect(page).finally(client.close);
  } finally {
    await context.close();
  }
}

async function ensureLabels(
  api: Client,
  project: Project,
): Promise<Record<LabelName, string>> {
  const listed = await api.requestAll(listLabelsRoute, {
    query: { project: project.key, limit: 200 },
  });
  const ids = {} as Record<LabelName, string>;
  for (const [name, color] of Object.entries(labelColors) as [
    LabelName,
    string,
  ][]) {
    ids[name] =
      listed.find(
        (label) => label.name === name && label.projectId === project.id,
      )?.id ??
      (
        await api.request(createLabelRoute, {
          body: { name, color, projectId: project.id },
        })
      ).id;
  }
  return ids;
}

async function statusesOf(api: Client, project: Project) {
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  return (name: StatusName) => {
    const status = data.find((each) => each.name === name);
    if (status === undefined) throw new Error(`No status ${name}`);
    return status.id;
  };
}

async function taskIdsOf(api: Client, project: Project): Promise<string[]> {
  const listed = await api.requestAll(listTasksRoute, {
    query: { project: project.key, limit: 200 },
  });
  return listed.map((task) => task.id);
}

async function markReadByViewer(
  viewerApi: Client,
  tasks: Record<StoryId, string>,
) {
  const inbox = await viewerApi.requestAll(listNotificationsRoute, {
    query: { limit: 200 },
  });
  for (const story of stories) {
    if (!("readByViewer" in story)) continue;
    const item = inbox.find((each) => each.task.identifier === tasks[story.id]);
    if (item === undefined) {
      throw new Error(`${story.title} is not in the viewer's Inbox`);
    }
    if (item.readAt === null) {
      await viewerApi.request(updateNotificationRoute, {
        params: { id: item.id },
        body: { read: true },
      });
    }
  }
}

async function unreadCount(api: Client): Promise<number> {
  const unread = await api.requestAll(listNotificationsRoute, {
    query: { unreadOnly: "true", limit: 200 },
  });
  return unread.length;
}

type Database = {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
};

export async function withDatabase<Result>(
  use: (database: Database) => Promise<Result>,
): Promise<Result> {
  const address = process.env[databaseUrlVariable];
  if (address === undefined) {
    throw new Error(`${databaseUrlVariable} is unset; global setup sets it`);
  }
  const url = new URL(address);
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const client = new EmbeddedPostgres({
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    port: Number(url.port),
  }).getPgClient(url.pathname.slice(1), url.hostname);
  await client.connect();
  try {
    return await use(client);
  } finally {
    await client.end();
  }
}

async function notificationsCaughtUp(database: Database): Promise<boolean> {
  const { rows } = await database.query(
    "SELECT (SELECT fanout_seq FROM notification_fanout) >= (SELECT coalesce(max(seq), 0) FROM event) AS caught_up",
  );
  return rows[0]?.caught_up === true;
}

type MomentColumn = {
  table: string;
  column: string;
  owner: { key: string; kind: "task" | "person" };
};

const shownMoments: MomentColumn[] = [
  { table: "task", column: "created_at", owner: { key: "id", kind: "task" } },
  { table: "task", column: "updated_at", owner: { key: "id", kind: "task" } },
  {
    table: "task",
    column: "completed_at",
    owner: { key: "id", kind: "task" },
  },
  { table: "task", column: "canceled_at", owner: { key: "id", kind: "task" } },
  {
    table: "task_change",
    column: "created_at",
    owner: { key: "task_id", kind: "task" },
  },
  {
    table: "comment",
    column: "created_at",
    owner: { key: "task_id", kind: "task" },
  },
  {
    table: "notification",
    column: "created_at",
    owner: { key: "task_id", kind: "task" },
  },
  {
    table: "api_token",
    column: "created_at",
    owner: { key: "actor_id", kind: "person" },
  },
  {
    table: "oauth_grant",
    column: "created_at",
    owner: { key: "user_id", kind: "person" },
  },
];

async function fixMoments(
  database: Database,
  owners: { taskIds: string[]; personIds: string[] },
) {
  const ownerIds = { task: owners.taskIds, person: owners.personIds };
  const ownerParameter = { task: "$1::uuid[]", person: "$2::uuid[]" };
  const seeded = shownMoments
    .map(
      ({ table, column, owner }) =>
        `SELECT ${column} AS at FROM ${table} WHERE ${owner.key} = ANY(${ownerParameter[owner.kind]}) AND ${column} IS NOT NULL`,
    )
    .join(" UNION ");
  await database.query("BEGIN");
  try {
    await database.query(
      "CREATE TEMP TABLE acceptance_moment (at timestamptz PRIMARY KEY, fixed timestamptz NOT NULL) ON COMMIT DROP",
    );
    await database.query(
      `INSERT INTO acceptance_moment SELECT at, $3::timestamptz + make_interval(mins => ($4::int * (row_number() OVER (ORDER BY at) - 1))::int) FROM (${seeded}) AS seeded`,
      [
        owners.taskIds,
        owners.personIds,
        firstMoment.toISOString(),
        minutesBetweenMoments,
      ],
    );
    for (const { table, column, owner } of shownMoments) {
      await database.query(
        `UPDATE ${table} SET ${column} = moment.fixed FROM acceptance_moment AS moment WHERE ${table}.${column} = moment.at AND ${table}.${owner.key} = ANY($1::uuid[])`,
        [ownerIds[owner.kind]],
      );
    }
    const { rows } = await database.query(
      "SELECT max(fixed) AS last FROM acceptance_moment",
    );
    const last = rows[0]?.last;
    if (!(last instanceof Date) || last >= frozenNow) {
      throw new Error(
        `The seeded moments run to ${String(last)}, not before the frozen clock at ${frozenNow.toISOString()}`,
      );
    }
    await database.query("COMMIT");
  } catch (error) {
    await database.query("ROLLBACK");
    throw error;
  }
}
