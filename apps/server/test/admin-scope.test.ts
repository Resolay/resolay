import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ActorSummary,
  EventsPage,
  OutcomeId,
  page,
  User,
} from "@resolay/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { outcomeVisibility } from "../src/db/outcome-visibility.ts";
import { readsTeam } from "../src/db/projects.ts";
import { event, task as taskTable } from "../src/db/schema.ts";
import { locateCurrentTask } from "../src/db/tasks.ts";
import { findUser } from "../src/db/users.ts";
import { dispatchOnce, fanOut } from "../src/events/dispatcher.ts";
import { toEvent } from "../src/events/log.ts";
import {
  matchableColumns,
  shownTo,
  subscriptionMatches,
  type Viewer,
} from "../src/events/matching.ts";
import { viewerOf } from "../src/events/viewer.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { dispatcherFor, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  createProject,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  commentOn,
  newTask,
  patchTask,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

const memberScopes = ["read", "tasks:write", "comments:write"];

type Access = NonNullable<Parameters<typeof send>[3]>;
type Request = [kind: string, method: string, path: string, body?: unknown];

async function id(sent: ReturnType<typeof send>): Promise<string> {
  const { status, body } = await sent;
  expect(status, JSON.stringify(body)).toBe(201);
  return (body as { id: string }).id;
}

async function hiddenProject() {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia", "member", "mia@example.test");
  const noah = await addUser(workspace, "noah");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const own = await createProject(workspace, admin, "OWN");
  await setMember(workspace, "OWN", noah.id);
  await setMember(workspace, "OWN", ada.id);
  const ops = await createProject(workspace, mia.credentials, "OPS");
  const task = await newTask(workspace, mia.credentials, {
    projectId: ops.id,
    title: "Rotate the keys",
  });
  const as = mia.credentials;
  const outcome = await id(
    send(app, "POST", "/api/v1/outcomes", {
      as,
      body: { name: "Key rotation", leadTeamId: ops.id },
    }),
  );
  const view = await id(
    send(app, "POST", "/api/v1/view-preferences", {
      as,
      body: {
        type: "workspace",
        viewType: "allTasks",
        project: "OPS",
        preferences: { layout: "board" },
      },
    }),
  );
  const rootId = await adminId(workspace);
  await setMember(workspace, "OPS", rootId, "member", as);
  const comment = await id(
    send(app, "POST", `/api/v1/tasks/${task.id}/comments`, {
      as: admin,
      body: { body: "Check the staging keys." },
    }),
  );
  const blocked = await newTask(workspace, admin, {
    projectId: own.id,
    title: "Blocked",
  });
  const linked = await send(
    app,
    "POST",
    `/api/v1/tasks/${blocked.id}/dependencies`,
    { as: admin, body: { blockerId: task.id } },
  );
  expect(linked.status).toBe(201);
  await act(workspace, as, "DELETE", `/api/v1/teams/OPS/members/${rootId}`);

  async function requests(): Promise<Request[]> {
    const mine = await newTask(workspace, admin, {
      projectId: own.id,
      title: "Own task",
    });
    const at = `/api/v1/tasks/${task.identifier}`;
    const project = "/api/v1/projects/OPS";
    return [
      ["project", "GET", project],
      ["members", "GET", `${project}/members`],
      ["statuses", "GET", `${project}/statuses`],
      ["labels", "GET", "/api/v1/labels?project=OPS"],
      ["label groups", "GET", "/api/v1/label-groups?project=OPS"],
      [
        "view preferences",
        "GET",
        "/api/v1/view-preferences?viewType=allTasks&project=OPS",
      ],
      [
        "view preferences",
        "POST",
        "/api/v1/view-preferences",
        { type: "user", viewType: "allTasks", project: "OPS", preferences: {} },
      ],
      [
        "view preferences",
        "PATCH",
        `/api/v1/view-preferences/${view}`,
        { preferences: { layout: "list" } },
      ],
      ["tasks", "GET", "/api/v1/tasks?project=OPS"],
      ["tasks", "GET", `/api/v1/tasks?parent=${task.identifier}`],
      ["tasks", "GET", at],
      [
        "tasks",
        "POST",
        "/api/v1/tasks",
        { projectId: ops.id, title: "New task" },
      ],
      ["tasks", "PATCH", at, { priority: 2 }],
      ["tasks", "POST", `${at}/archive`],
      ["tasks", "POST", `${at}/restore`],
      ["timeline", "GET", `${at}/timeline`],
      ["graph", "GET", `${at}/graph`],
      ["comments", "GET", `${at}/comments`],
      ["comments", "POST", `${at}/comments`, { body: "Looks good." }],
      [
        "comments",
        "PATCH",
        `/api/v1/comments/${comment}`,
        { body: "Check every key." },
      ],
      ["subscribers", "GET", `${at}/subscribers`],
      ["subscribers", "PUT", `${at}/subscribers/me`],
      ["subscribers", "DELETE", `${at}/subscribers/me`],
      [
        "dependencies",
        "POST",
        `/api/v1/tasks/${mine.id}/dependencies`,
        { blockerId: task.id },
      ],
      [
        "dependencies",
        "DELETE",
        `/api/v1/tasks/${mine.id}/dependencies/${task.id}`,
      ],
      [
        "parent task",
        "PATCH",
        `/api/v1/tasks/${mine.id}`,
        { parentId: task.id },
      ],
      [
        "move into the project",
        "PATCH",
        `/api/v1/tasks/${mine.id}`,
        { projectId: ops.id },
      ],
      ["outcomes", "GET", "/api/v1/outcomes?team=OPS"],
      ["outcomes", "GET", `/api/v1/outcomes/${outcome}`],
      ["outcomes", "GET", `/api/v1/tasks?outcome=${outcome}`],
      [
        "outcomes",
        "POST",
        "/api/v1/outcomes",
        { name: `Goal ${randomUUID()}`, leadTeamId: ops.id },
      ],
      [
        "outcomes",
        "PATCH",
        `/api/v1/outcomes/${outcome}`,
        { description: "Rotate every key." },
      ],
      ["outcomes", "POST", `/api/v1/outcomes/${outcome}/archive`],
      ["outcomes", "POST", `/api/v1/outcomes/${outcome}/restore`],
    ];
  }

  const token = (scopes: string[]) => personalToken(workspace, admin, scopes);
  const limited = await token(memberScopes);
  const full = await token([...memberScopes, "admin"]);
  const mcp = { "Resolay-Client": "mcp" };
  return {
    workspace,
    app,
    mia,
    ada,
    own,
    ops,
    task,
    outcome,
    comment,
    blocked,
    rootId,
    requests,
    outsider: { as: noah.credentials } satisfies Access,
    limited: { as: limited } satisfies Access,
    asMember: {
      "token without admin": { as: limited },
      "token with admin through MCP": { as: full, headers: mcp },
      "session through MCP": { as: admin, headers: mcp },
      "OAuth token": {
        as: await oauthToken(workspace, rootId),
        mcpEndpoint: "/mcp",
      },
    } satisfies Record<string, Access>,
    asAdmin: {
      "token with admin": { as: full },
      session: { as: admin },
    } satisfies Record<string, Access>,
    asAdminNotOwner: {
      "token with admin of an admin who is not an owner": {
        as: await personalToken(workspace, ada.credentials, [
          ...memberScopes,
          "admin",
        ]),
      },
      "session of an admin who is not an owner": { as: ada.credentials },
    } satisfies Record<string, Access>,
  };
}

const accepted = [200, 201, 204];

test("outside joined private teams workspace owners and admins get a member's answers", async () => {
  const {
    workspace,
    app,
    requests,
    outsider,
    asMember,
    asAdmin,
    asAdminNotOwner,
  } = await hiddenProject();
  for (const [name, access] of Object.entries({
    ...asMember,
    ...asAdmin,
    ...asAdminNotOwner,
  })) {
    for (const [kind, method, path, body] of await requests()) {
      const context = `${name}: ${kind} ${method} ${path}`;
      const sent = await send(app, method, path, { ...access, body });
      const member = await send(app, method, path, { ...outsider, body });
      expect(sent.status, context).toBe(404);
      expect([sent.status, sent.body], context).toEqual([
        member.status,
        member.body,
      ]);
    }
  }
  await act(workspace, workspace.admin, "POST", "/api/v1/teams/OPS/join");
  for (const [name, access] of Object.entries(asAdmin)) {
    for (const [kind, method, path, body] of await requests()) {
      const sent = await send(app, method, path, { ...access, body });
      const context = `${name}: ${kind} ${method} ${path} ${sent.text}`;
      expect(accepted, context).toContain(sent.status);
    }
  }
}, 120_000);

test("a workspace admin without the admin scope works in a joined project as a member does", async () => {
  const { workspace, app, mia, requests, limited, rootId } =
    await hiddenProject();
  await setMember(workspace, "OPS", rootId, "member", mia.credentials);
  for (const [kind, method, path, body] of await requests()) {
    const sent = await send(app, method, path, { ...limited, body });
    const context = `${kind} ${method} ${path} ${sent.text}`;
    expect(accepted, context).toContain(sent.status);
  }
}, 60_000);

test.each(["private", "public"] as const)(
  "owners read a %s team through their session and admin token according to membership",
  async (visibility) => {
    const setup = await hiddenProject();
    const { workspace, app, mia, own, ops, task, blocked, rootId } = setup;
    const root = { as: workspace.admin };
    await setMember(workspace, "OPS", rootId, "member", mia.credentials);
    const shared = await id(
      send(app, "POST", "/api/v1/outcomes", {
        ...root,
        body: { name: "Shared", leadTeamId: ops.id, teamIds: [own.id] },
      }),
    );
    for (const projectId of [own.id, ops.id]) {
      await newTask(workspace, workspace.admin, {
        projectId,
        title: "Counted",
        outcomeId: shared,
      });
    }
    await newTask(workspace, mia.credentials, {
      projectId: ops.id,
      title: "Assigned",
      assigneeId: rootId,
    });
    await dispatchOnce(dispatcherFor(workspace));
    const left = await send(
      app,
      "DELETE",
      `/api/v1/projects/OPS/members/${rootId}`,
      { as: mia.credentials },
    );
    expect(left.status).toBe(204);
    const as = mia.credentials;
    if (visibility === "public") await makePublic(workspace, "OPS");
    const view = await id(
      send(app, "POST", "/api/v1/views", {
        as,
        body: { teamId: ops.id, name: "Operations", shared: true },
      }),
    );
    const saved = await id(
      send(app, "POST", "/api/v1/workspace-views", {
        as,
        body: {
          name: "Team work",
          shared: true,
          filter: [{ field: "team", operator: "is", values: [ops.id] }],
        },
      }),
    );
    const created = await send(app, "POST", "/api/v1/tasks", {
      as: await oauthToken(workspace, mia.id),
      mcpEndpoint: "/mcp",
      body: { projectId: ops.id, title: "Via app" },
    });
    expect(created.status).toBe(201);
    const appTask = (created.body as { task: { id: string } }).task.id;
    const receiver = await startReceiver();
    await addOlderWebhook(workspace, workspace.admin, {
      url: receiver.url,
      filter: { types: ["comment.created"], projectIds: [ops.id] },
    });
    const open = visibility === "public";
    await act(workspace, as, "PATCH", "/api/v1/teams/OPS", {
      description: "Operations details",
    });
    const joinable = await send(app, "GET", "/api/v1/joinable-teams", root);
    expect(joinable.body).toMatchObject({
      data: [
        expect.objectContaining({ id: ops.id, name: ops.name, visibility }),
      ],
    });
    if (!open)
      expect(joinable.body).toEqual({
        data: [
          {
            id: ops.id,
            key: ops.key,
            name: ops.name,
            description: null,
            visibility,
          },
        ],
        nextCursor: null,
      });
    const read = async (path: string, access: Access) => {
      const sent = await send(app, "GET", path, access);
      expect(sent.status, `${path} ${sent.text}`).toBe(200);
      return sent;
    };
    const graph = `/api/v1/tasks/${blocked.id}/graph`;
    const lists = [
      "/api/v1/projects",
      "/api/v1/tasks?limit=100",
      "/api/v1/tasks?q=keys",
      "/api/v1/activity",
      "/api/v1/outcomes",
      "/api/v1/notifications",
      graph,
    ];
    for (const joined of [false, true]) {
      if (joined)
        await act(workspace, workspace.admin, "POST", "/api/v1/teams/OPS/join");
      await commentOn(
        workspace,
        as,
        task.id,
        joined ? "After joining" : "Before joining",
      );
      await dispatchOnce(dispatcherFor(workspace));
      expect(receiver.received).toHaveLength(joined ? 1 : 0);
      const cases = joined
        ? setup.asAdmin
        : { ...setup.asAdmin, ...setup.asMember, ...setup.asAdminNotOwner };
      for (const [name, access] of Object.entries(cases)) {
        const owner = name in setup.asAdmin;
        const visible = joined || (open && !(name in setup.asMember));
        for (const path of [
          ...lists,
          "/api/v1/teams",
          "/api/v1/views",
          `/api/v1/workspace-views/${saved}`,
          `/api/v1/tasks?view=${saved}`,
        ]) {
          if (path.endsWith("notifications") && !owner) continue;
          expect(
            (await read(path, access)).text.includes(ops.id),
            `${name}: ${path}`,
          ).toBe(visible);
        }
        expect((await read(graph, access)).body, name).toMatchObject({
          nodes: expect.arrayContaining([
            visible
              ? expect.objectContaining({ id: task.id, projectId: ops.id })
              : { id: task.id, hidden: true },
          ]),
        });
        expect(
          (await read(`/api/v1/outcomes/${shared}`, access)).body,
          name,
        ).toMatchObject(
          visible
            ? { leadTeamId: ops.id, taskCounts: { backlog: 2 } }
            : {
                leadTeamId: null,
                teams: [{ id: own.id }],
                taskCounts: { backlog: 1 },
              },
        );
        if (!owner) continue;
        for (const path of [
          "teams/OPS",
          "teams/OPS/statuses",
          "labels?team=OPS",
          `tasks/${task.id}`,
          `tasks/${task.id}/comments`,
          `views/${view}`,
          `outcomes/${setup.outcome}`,
        ]) {
          const sent = await send(app, "GET", `/api/v1/${path}`, access);
          expect(sent.status, `${name}: ${path}`).toBe(visible ? 200 : 404);
        }
        expect(
          (await read("/api/v1/connection-events", access)).text.includes(
            appTask,
          ),
        ).toBe(visible);
        const events = await read("/api/v1/events?types=task.created", access);
        expect(events.text.includes(appTask)).toBe(visible);
        expect(events.text.includes(task.id)).toBe(joined);
      }
    }
  },
  60_000,
);

test("a public team opens its reads and its writes to the session of a person who has not joined, and changes no other answer of a session, a token without the admin scope, an MCP client or an agent", async () => {
  const setup = await hiddenProject();
  const { workspace, app, mia, ada, ops, task, blocked } = setup;
  const noah = setup.outsider.as;
  const { id: noahId } = User.parse(
    (await send(app, "GET", "/api/v1/me", setup.outsider)).body,
  );
  await setMember(workspace, "OPS", noahId, "member", mia.credentials);
  written(
    await patchTask(workspace, mia.credentials, task.id, {
      assigneeId: noahId,
    }),
  );
  await act(workspace, noah, "PUT", `/api/v1/tasks/${task.id}/subscribers/me`);
  await dispatchOnce(dispatcherFor(workspace));
  await act(
    workspace,
    mia.credentials,
    "DELETE",
    `/api/v1/teams/OPS/members/${noahId}`,
  );
  const bot = await addAgent(workspace, "bot");
  await setMember(workspace, "OWN", bot.id);
  const inTeam = await setup.requests();
  const sent: Request[] = [
    ...inTeam,
    ["teams", "GET", "/api/v1/teams"],
    ["task list", "GET", "/api/v1/tasks?limit=100"],
    ["search", "GET", "/api/v1/tasks?q=keys"],
    ["activity", "GET", "/api/v1/activity"],
    ["joined activity", "GET", "/api/v1/activity?joined=true"],
    ["outcome list", "GET", "/api/v1/outcomes"],
    ["related task", "GET", `/api/v1/tasks/${blocked.id}/graph`],
    ["notifications", "GET", "/api/v1/notifications"],
    ["events", "GET", "/api/v1/events?limit=500"],
  ];
  const sentReads = sent.filter(([, method]) => method === "GET");
  const answers = async (access: Access, requests = sent) => {
    const all: [request: string, status: number, body: unknown][] = [];
    for (const [kind, method, path, body] of requests) {
      const answer = await send(app, method, path, { ...access, body });
      all.push([`${kind} ${method}`, answer.status, answer.body]);
    }
    return all;
  };
  const automation: Record<string, Access> = {
    ...setup.asMember,
    "token of a person who has not joined": {
      as: await personalToken(workspace, noah, memberScopes),
    },
    "session through MCP of a person who has not joined": {
      as: noah,
      headers: { "Resolay-Client": "mcp" },
    },
    "token without admin of an admin who has not joined": {
      as: await personalToken(workspace, ada.credentials, memberScopes),
    },
    "agent that has not joined": { as: await agentToken(workspace, bot) },
  };
  const visitors: Record<string, Access> = {
    "session of a person who has not joined": setup.outsider,
    ...setup.asAdminNotOwner,
  };
  const before = new Map<string, Awaited<ReturnType<typeof answers>>>();
  for (const [name, access] of Object.entries({ ...automation, ...visitors })) {
    before.set(name, await answers(access));
  }
  await makePublic(workspace, "OPS");
  for (const [name, access] of Object.entries(automation)) {
    const open = await answers(access);
    expect(open, name).toEqual(before.get(name));
    expect(
      open.slice(0, inTeam.length).filter(([, status]) => status < 400),
      name,
    ).toEqual([]);
  }
  const reads = [
    "project GET",
    "members GET",
    "statuses GET",
    "labels GET",
    "label groups GET",
    "view preferences GET",
    "tasks GET",
    "tasks GET",
    "tasks GET",
    "timeline GET",
    "graph GET",
    "comments GET",
    "subscribers GET",
    "outcomes GET",
    "outcomes GET",
    "outcomes GET",
    "teams GET",
    "task list GET",
    "search GET",
    "activity GET",
    "outcome list GET",
    "related task GET",
  ];
  for (const [name, access] of Object.entries(visitors)) {
    const closed = (before.get(name) ?? []).filter(([request]) =>
      request.endsWith(" GET"),
    );
    const opened = (await answers(access, sentReads)).filter(
      (answer, index) => !isDeepStrictEqual(answer, closed[index]),
    );
    const expected =
      access === setup.outsider ? [...reads, "notifications GET"] : reads;
    expect(
      opened.map(([request]) => request),
      name,
    ).toEqual(expected);
    for (const [request, status] of opened) {
      expect(status, `${name}: ${request}`).toBe(200);
    }
    const listCount = access === setup.outsider ? 7 : 6;
    for (const [request, , body] of opened.slice(-listCount)) {
      expect(JSON.stringify(body), `${name}: ${request}`).toContain(ops.id);
    }
  }
  for (const [name, access] of Object.entries(visitors)) {
    for (const [kind, method, path, body] of await setup.requests()) {
      if (method === "GET") continue;
      const { status, text } = await send(app, method, path, {
        ...access,
        body,
      });
      const label = `${name}: ${kind} ${method} ${text}`;
      if (path === `/api/v1/comments/${setup.comment}`) {
        expect(status, label).toBe(403);
      } else expect(accepted, label).toContain(status);
    }
  }
}, 120_000);

type Level = "manager" | "member" | "visitor" | "none";

const levelOfAnswers: Record<string, Level> = {
  "200 200 200": "manager",
  "200 200 403": "member",
  "200 200 404": "visitor",
  "404 404 404": "none",
};

function makePublic({ pool }: Workspace, key: string) {
  return pool.query("UPDATE project SET visibility = 'public' WHERE key = $1", [
    key,
  ]);
}

async function privateTeam() {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const lead = await addUser(workspace, "lead");
  const mia = await addUser(workspace, "mia");
  const noah = await addUser(workspace, "noah");
  const olga = await addUser(workspace, "olga", "admin");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const ben = await adminWhoIsNotAnOwner(workspace, "ben");
  const bot = await addAgent(workspace, "bot");
  const idle = await addAgent(workspace, "idle");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  for (const { id } of [mia, olga, ben, bot]) {
    await setMember(workspace, "OPS", id, "member", lead.credentials);
  }
  const task = await newTask(workspace, lead.credentials, {
    projectId: ops.id,
    title: "Rotate the keys",
  });
  const mcp = { "Resolay-Client": "mcp" };
  const token = async (
    { credentials }: Pick<typeof lead, "credentials">,
    scopes = memberScopes,
  ): Promise<Access> => ({
    as: await personalToken(workspace, credentials, scopes),
  });
  const withAdmin = [...memberScopes, "admin"];
  const levelOf = async (access: Access): Promise<Level | string> => {
    const answers = [
      await send(app, "GET", "/api/v1/teams/OPS", access),
      await send(app, "GET", `/api/v1/tasks/${task.identifier}`, access),
      await send(app, "PUT", `/api/v1/teams/OPS/members/${mia.id}`, {
        ...access,
        body: { role: "member" },
      }),
    ]
      .map(({ status }) => status)
      .join(" ");
    return levelOfAnswers[answers] ?? answers;
  };
  const root = { credentials: admin };
  return {
    workspace,
    app,
    ops,
    task,
    lead,
    mia,
    noah,
    olga,
    ada,
    ben,
    bot,
    idle,
    root,
    mcp,
    token,
    withAdmin,
    levelOf,
  };
}

test("in a private and in a public team each caller has the level of its workspace role, its team role and its credential", async () => {
  const team = await privateTeam();
  const { workspace, lead, mia, noah, olga, ada, ben, root } = team;
  const { mcp, token, withAdmin, levelOf } = team;
  const session = ({ credentials }: typeof root): Access => ({
    as: credentials,
  });
  const rows: [who: string, access: Access, level: Level, open?: Level][] = [
    ["an owner's session", session(root), "none", "visitor"],
    [
      "an owner's token with admin",
      await token(root, withAdmin),
      "none",
      "visitor",
    ],
    ["an owner's token without admin", await token(root), "none"],
    [
      "an owner's session through MCP",
      { ...session(root), headers: mcp },
      "none",
    ],
    ["a joined owner's token without admin", await token(olga), "member"],
    [
      "a joined owner's session through MCP",
      { ...session(olga), headers: mcp },
      "member",
    ],
    ["a joined admin's session", session(ben), "manager"],
    [
      "a joined admin's token with admin",
      await token(ben, withAdmin),
      "manager",
    ],
    ["a joined admin's token without admin", await token(ben), "member"],
    [
      "a joined admin's session through MCP",
      { ...session(ben), headers: mcp },
      "member",
    ],
    ["an admin's session", session(ada), "none", "visitor"],
    [
      "an admin's token with admin",
      await token(ada, withAdmin),
      "none",
      "visitor",
    ],
    ["an admin's token without admin", await token(ada), "none"],
    [
      "an admin's session through MCP",
      { ...session(ada), headers: mcp },
      "none",
    ],
    ["the team owner's session", session(lead), "manager"],
    ["the team owner's token", await token(lead), "manager"],
    [
      "the team owner's session through MCP",
      { ...session(lead), headers: mcp },
      "manager",
    ],
    ["a member's session", session(mia), "member"],
    ["a member's token", await token(mia), "member"],
    [
      "the session of a person who has not joined",
      session(noah),
      "none",
      "visitor",
    ],
    ["the token of a person who has not joined", await token(noah), "none"],
    [
      "the session through MCP of a person who has not joined",
      { ...session(noah), headers: mcp },
      "none",
    ],
    ["a joined agent", { as: await agentToken(workspace, team.bot) }, "member"],
    [
      "an agent that has not joined",
      { as: await agentToken(workspace, team.idle) },
      "none",
    ],
  ];
  for (const [who, access, level] of rows) {
    expect(await levelOf(access), who).toBe(level);
  }
  await makePublic(workspace, "OPS");
  for (const [who, access, level, open = level] of rows) {
    expect(await levelOf(access), `${who}, public`).toBe(open);
  }
  const visited = await send(team.app, "GET", "/api/v1/teams", session(noah));
  expect(visited.body).toMatchObject({
    data: [{ id: team.ops.id, visibility: "public", myRole: null }],
  });
}, 120_000);

test("a read that began while a team was public answers as for a private team once the team is private", async () => {
  const { workspace, app, task, noah } = await privateTeam();
  await makePublic(workspace, "OPS");
  const read = () =>
    send(app, "GET", `/api/v1/tasks/${task.identifier}`, {
      as: noah.credentials,
    });
  expect((await read()).status).toBe(200);
  const late = await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`LOCK TABLE task IN ACCESS EXCLUSIVE MODE`),
    request: read,
    beforeCommit: (tx) =>
      tx.execute(sql`UPDATE project SET visibility = 'private'`),
  });
  expect(late.status).toBe(404);
}, 60_000);

test("a statement for a caller who reads public teams reads the teams once, however many tasks it tests", async () => {
  const { workspace, ops, lead, noah } = await privateTeam();
  await makePublic(workspace, "OPS");
  for (let n = 0; n < 12; n++) {
    await newTask(workspace, lead.credentials, {
      projectId: ops.id,
      title: `Rotate the keys ${n}`,
    });
  }
  await workspace.pool.query("ANALYZE");
  const db = database(workspace.pool);
  const actor = await findUser(db, noah.id);
  if (!actor) throw new Error("The account is missing");
  const reads = readsTeam(
    { actor, owner: false, authority: "full", visits: true },
    taskTable.projectId,
  );
  const plan = await db.execute<{ "QUERY PLAN": string }>(
    sql`explain (analyze, costs off, timing off) select ${taskTable.id} from ${taskTable} where ${reads} and ${taskTable.title} like all (array['%the%', '%keys%'])`,
  );
  const lines = plan.rows.map((row) => row["QUERY PLAN"]);
  expect(lines.join("\n")).toContain("rows=13.00");
  const teamScans = lines.filter((line) => / on project(_member)? /.test(line));
  expect(teamScans.length).toBeGreaterThan(0);
  for (const line of teamScans) expect(line).toContain("loops=1)");
}, 60_000);

test("a read for managers of a team that began for a joined workspace admin answers as for a member once the admin role is gone", async () => {
  const { workspace, app, mia, ben } = await privateTeam();
  const read = (as = ben.credentials) =>
    send(app, "GET", "/api/v1/teams/OPS/chat-integrations", { as });
  expect((await read()).status).toBe(200);
  const late = await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`LOCK TABLE project IN ACCESS EXCLUSIVE MODE`),
    request: read,
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE app_user SET role = 'member' WHERE actor_id = ${ben.id}`,
      ),
  });
  expect(late.status).toBe(403);
  expect((await read(mia.credentials)).status).toBe(403);
}, 60_000);

test("an older webhook does not expand to an unjoined public team while GET /events shows only public-period events to a browser session", async () => {
  const { workspace, app, mia, ops, task, outsider } = await teamEvents();
  await makePublic(workspace, "OPS");
  await commentOn(workspace, mia.credentials, task.id, "Rotated.");
  const db = database(workspace.pool);
  const { id: noahId } = User.parse(
    (await send(app, "GET", "/api/v1/me", outsider)).body,
  );
  const webhook = {
    id: randomUUID(),
    filter: { types: [], projectIds: [] },
    resource: "legacy" as const,
    owner: await viewerOf(db, noahId),
  };
  const ofTeam = await db
    .select(matchableColumns)
    .from(event)
    .where(eq(event.projectId, ops.id));
  expect(ofTeam.length).toBeGreaterThan(5);
  expect(ofTeam.filter((row) => subscriptionMatches(webhook, row))).toEqual([]);
  const read = await send(app, "GET", `/api/v1/tasks/${task.id}`, outsider);
  expect(read.status).toBe(200);
  const logged = await send(app, "GET", "/api/v1/events?limit=500", outsider);
  expect(
    EventsPage.parse(logged.body)
      .data.filter((each) => each.projectId === ops.id)
      .map((each) => each.type),
  ).toEqual(["comment.created"]);
}, 60_000);

test("a workspace admin who is not an owner manages a private team only after joining it", async () => {
  const { workspace, app, lead, ada, noah } = await privateTeam();
  const manage: Request[] = [
    ["team", "PATCH", "/api/v1/teams/OPS", { name: "Operations" }],
    [
      "members",
      "PUT",
      `/api/v1/teams/OPS/members/${noah.id}`,
      { role: "member" },
    ],
    [
      "statuses",
      "POST",
      "/api/v1/teams/OPS/statuses",
      { name: "Review", type: "started", color: "#f2994a" },
    ],
    [
      "chat channels",
      "POST",
      "/api/v1/teams/OPS/chat-integrations",
      { target: "discord", url: "http://127.0.0.1/hook" },
    ],
    ["chat channels", "GET", "/api/v1/teams/OPS/chat-integrations"],
  ];
  const answers = async () => {
    const statuses: [string, number][] = [];
    for (const [kind, method, path, body] of manage) {
      const sent = await send(app, method, path, { as: ada.credentials, body });
      statuses.push([`${kind} ${method}`, sent.status]);
    }
    return statuses;
  };
  const before = await answers();
  expect(before).toEqual(before.map(([request]) => [request, 404]));
  await setMember(workspace, "OPS", ada.id, "member", lead.credentials);
  const joined = await answers();
  for (const [request, status] of joined) {
    expect(accepted, request).toContain(status);
  }
}, 60_000);

test("a private team notifies no subscribers who have left, including workspace owners", async () => {
  const { workspace, app, lead, mia, olga, ben, task, root } =
    await privateTeam();
  const at = `/api/v1/tasks/${task.id}/subscribers`;
  expect(
    (await send(app, "PUT", `${at}/me`, { as: root.credentials })).status,
  ).toBe(404);
  expect(
    (
      await send(app, "PUT", `${at}/${await adminId(workspace)}`, {
        as: lead.credentials,
      })
    ).body,
  ).toMatchObject({ type: expect.stringContaining("actor-not-member") });
  for (const { credentials } of [mia, olga, ben]) {
    await act(workspace, credentials, "PUT", `${at}/me`);
  }
  await commentOn(workspace, lead.credentials, task.id, "Rotated.");
  for (const { id } of [mia, olga, ben]) {
    await act(
      workspace,
      lead.credentials,
      "DELETE",
      `/api/v1/teams/OPS/members/${id}`,
    );
  }
  const listed = await send(app, "GET", at, { as: lead.credentials });
  expect(
    page(ActorSummary)
      .parse(listed.body)
      .data.map(({ handle }) => handle)
      .sort(),
  ).toEqual(["lead"]);
  await fanOut(database(workspace.pool));
  const notified = await workspace.pool.query(
    "SELECT a.handle FROM notification n JOIN actor a ON a.id = n.user_id ORDER BY a.handle",
  );
  expect(notified.rows).toEqual([]);
}, 60_000);

test("a change in workspace ownership does not open a private task", async () => {
  const { workspace, task } = await privateTeam();
  const db = database(workspace.pool);
  const actor = await findUser(db, await adminId(workspace));
  if (!actor) throw new Error("The first account is missing");
  const locate = (owner: boolean) =>
    locateCurrentTask(db, { actor, owner, authority: "full" }, task.id);
  expect(await locate(true)).toBeNull();
  expect(await locate(false)).toBeNull();
}, 60_000);

async function teamEvents() {
  const setup = await hiddenProject();
  const { workspace, app, mia, ada } = setup;
  const bot = await addAgent(workspace, "bot");
  await setMember(workspace, "OPS", bot.id, "member", mia.credentials);
  await setMember(workspace, "OPS", ada.id, "member", mia.credentials);
  const removed = await send(
    app,
    "DELETE",
    `/api/v1/teams/OPS/members/${ada.id}`,
    { as: mia.credentials },
  );
  expect(removed.status).toBe(204);
  written(
    await patchTask(workspace, mia.credentials, setup.task.id, {
      statusId: await statusIdOf(
        workspace,
        "OPS",
        "completed",
        mia.credentials,
      ),
    }),
  );
  return { ...setup, bot };
}

test("the event log shows a workspace admin who is not an owner no event of a private team they have not joined, except their own removal, and an owner without the admin scope none", async () => {
  const { app, ada, ops, own, bot, asMember, asAdminNotOwner, workspace } =
    await teamEvents();
  const read = async (access: Access) => {
    const sent = await send(app, "GET", "/api/v1/events?limit=500", access);
    expect(sent.status, sent.text).toBe(200);
    return EventsPage.parse(sent.body).data;
  };
  const reference = await addUser(workspace, "reference", "admin");
  await setMember(workspace, "OWN", reference.id);
  await act(workspace, reference.credentials, "POST", "/api/v1/teams/OPS/join");
  const all = await read({ as: reference.credentials });
  const hidden = all.filter(
    (each) =>
      each.projectId !== null &&
      each.projectId !== own.id &&
      !(
        each.type === "project.member_removed" &&
        each.data.object.actor.id === ada.id
      ),
  );
  expect(hidden.length).toBeGreaterThan(5);
  for (const [name, access] of Object.entries(asAdminNotOwner)) {
    const shown = await read(access);
    expect(
      shown.map(({ id }) => id),
      name,
    ).toEqual(all.filter((each) => !hidden.includes(each)).map(({ id }) => id));
    expect(JSON.stringify(shown), name).not.toContain("Rotate the keys");
    expect(
      shown.filter((each) => each.projectId === ops.id),
      name,
    ).toMatchObject([
      {
        type: "project.member_removed",
        data: { object: { actor: { id: ada.id }, role: "member" } },
      },
    ]);
    expect(shown, name).toContainEqual(
      expect.objectContaining({
        type: "agent.project_access_changed",
        subject: { type: "actor", id: bot.id },
        data: { addedProjectIds: [ops.id], removedProjectIds: [] },
      }),
    );
    expect(shown.some((each) => each.projectId === own.id)).toBe(true);
    expect(shown.some((each) => each.type === "actor.created")).toBe(true);
  }
  for (const [name, access] of Object.entries(asMember)) {
    expect(
      (await read(access)).filter(
        (each) =>
          each.projectId === ops.id && each.type !== "project.member_removed",
      ),
      name,
    ).toEqual([]);
  }
}, 60_000);

test("an older webhook whose creator is a workspace admin and not an owner selects and shows what the event log shows that admin", async () => {
  const { workspace, ada, ops, task, blocked, outcome, rootId } =
    await teamEvents();
  const db = database(workspace.pool);
  const creator = await viewerOf(db, ada.id);
  const owner = await viewerOf(db, rootId);
  const selectedBy = async (viewer: Viewer) => {
    const rows = await db
      .select({ ...matchableColumns, id: event.id })
      .from(event)
      .orderBy(asc(event.seq));
    const webhook = {
      id: randomUUID(),
      filter: { types: [], projectIds: [] },
      resource: "legacy" as const,
      owner: viewer,
    };
    return rows.filter((row) => subscriptionMatches(webhook, row));
  };
  const selected = await selectedBy(creator);
  const page = await send(workspace.app, "GET", "/api/v1/events?limit=500", {
    as: ada.credentials,
  });
  expect(page.status, page.text).toBe(200);
  const logged = EventsPage.parse(page.body).data;
  expect(selected.map(({ id }) => id)).toEqual(logged.map(({ id }) => id));
  expect(
    selected.filter((row) => row.projectId === ops.id).map((row) => row.type),
  ).toEqual(["project.member_removed"]);
  const ofOwner = await selectedBy(owner);
  expect(
    ofOwner.filter((row) => row.projectId === ops.id).map((row) => row.type),
  ).toEqual(["project.member_removed"]);
  const [unblocked] = await db
    .select()
    .from(event)
    .where(and(eq(event.type, "task.unblocked"), eq(event.taskId, blocked.id)));
  if (!unblocked) throw new Error("The task was not unblocked");
  const blockersShownTo = (viewer: Viewer) => {
    const shown = shownTo(viewer, toEvent(unblocked), () => true);
    if (shown.type !== "task.unblocked") throw new Error(shown.type);
    return shown.data.blockers;
  };
  expect(blockersShownTo(creator)).toEqual([{ id: task.id, hidden: true }]);
  expect(blockersShownTo(owner)).toEqual([{ id: task.id, hidden: true }]);
  const showsOutcome = async (account: string) =>
    (await outcomeVisibility(db, { account }))(OutcomeId.parse(outcome));
  expect(await showsOutcome(ada.id)).toBe(false);
  expect(await showsOutcome(rootId)).toBe(false);
  expect(creator).toMatchObject({ isAdmin: true });
}, 60_000);
