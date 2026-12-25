import { ChatIntegration, Label, LabelGroup, User } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import { addUser, createProject, setUpWorkspace } from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import {
  act,
  addStatus,
  commentOn,
  link,
  newTask,
  person,
  statusIdOf,
} from "./task-fixtures.ts";

const writtenTables = [
  "project",
  "project_key",
  "project_member",
  "status",
  "label_group",
  "label",
  "chat_integration",
  "chat_ping",
  "task",
  "task_change",
  "dependency",
  "comment",
  "task_subscriber",
  "view_preferences",
  "event",
];

async function setup() {
  const workspace = await setUpWorkspace();
  const owner = await person(workspace, "owner");
  const eve = await addUser(workspace, "eve", "admin");
  const team = await createProject(workspace, owner.credentials, "LEAD");
  const as = eve.credentials;
  const created = async (path: string, body: unknown) => {
    const sent = await send(workspace.app, "POST", path, { as, body });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return sent.body;
  };
  const task = (title: string) =>
    newTask(workspace, as, { projectId: team.id, title });
  const blocked = await task("Blocked");
  const blocker = await task("Blocker");
  const spare = await task("Spare");
  expect((await link(workspace, as, blocked.id, blocker.id)).status).toBe(201);
  const comment = await commentOn(workspace, as, blocked.id, "Noted");
  await act(workspace, as, "PUT", `/api/v1/tasks/${blocked.id}/subscribers/me`);
  const color = "#eb5757";
  const fixtures = {
    owner: owner.id,
    eve: eve.id,
    team: team.id,
    blocked: blocked.id,
    blocker: blocker.id,
    spare: spare.id,
    comment: comment.id,
    status: (await addStatus(workspace, "LEAD", "Review", "started")).id,
    backlog: await statusIdOf(workspace, "LEAD", "backlog"),
    teamGroup: LabelGroup.parse(
      await created("/api/v1/label-groups", { name: "Area", teamId: team.id }),
    ).id,
    teamLabel: Label.parse(
      await created("/api/v1/labels", { name: "bug", color, teamId: team.id }),
    ).id,
    sharedLabel: Label.parse(
      await created("/api/v1/labels", { name: "urgent", color }),
    ).id,
    channel: ChatIntegration.parse(
      await created("/api/v1/teams/LEAD/chat-integrations", {
        target: "discord",
        url: "http://127.0.0.1/hook",
      }),
    ).id,
    view: (
      (await created("/api/v1/view-preferences", {
        type: "workspace",
        viewType: "allTasks",
        team: "LEAD",
        preferences: { layout: "board" },
      })) as { id: string }
    ).id,
  };
  await act(workspace, workspace.admin, "PATCH", "/api/v1/workspace", {
    teamCreation: "admins",
  });
  const stored = async () => {
    const { rows } = await workspace.pool.query(
      writtenTables
        .map(
          (table) =>
            `SELECT '${table}' AS name, json_agg(stored ORDER BY stored::text) AS rows FROM ${table} stored`,
        )
        .join(" UNION ALL "),
    );
    return rows;
  };
  return { workspace, eve, fixtures, stored };
}

type Fixtures = Awaited<ReturnType<typeof setup>>["fixtures"];
type Write = [
  name: string,
  refusal: 403 | 404,
  method: string,
  path: (fixtures: Fixtures) => string,
  body?: (fixtures: Fixtures) => unknown,
];

const writes: Write[] = [
  [
    "creating a Team",
    403,
    "POST",
    () => "teams",
    () => ({ name: "Operations", key: "OPS" }),
  ],
  [
    "renaming a Team",
    404,
    "PATCH",
    () => "teams/LEAD",
    () => ({ name: "Led" }),
  ],
  [
    "removing a Team member",
    404,
    "DELETE",
    ({ owner }) => `teams/LEAD/members/${owner}`,
  ],
  [
    "adding a status",
    404,
    "POST",
    () => "teams/LEAD/statuses",
    () => ({ name: "Blocked", type: "started", color: "#f2994a" }),
  ],
  [
    "renaming a status",
    404,
    "PATCH",
    ({ status }) => `statuses/${status}`,
    () => ({ name: "In review" }),
  ],
  [
    "deleting a status",
    404,
    "DELETE",
    ({ status, backlog }) => `statuses/${status}?moveTo=${backlog}`,
  ],
  [
    "adding a workspace label group",
    403,
    "POST",
    () => "label-groups",
    () => ({ name: "Kind" }),
  ],
  [
    "renaming a Team label group",
    404,
    "PATCH",
    ({ teamGroup }) => `label-groups/${teamGroup}`,
    () => ({ name: "Component" }),
  ],
  [
    "adding a workspace label",
    403,
    "POST",
    () => "labels",
    () => ({ name: "later", color: "#eb5757" }),
  ],
  [
    "renaming a Team label",
    404,
    "PATCH",
    ({ teamLabel }) => `labels/${teamLabel}`,
    () => ({ name: "defect" }),
  ],
  [
    "deleting a workspace label",
    403,
    "DELETE",
    ({ sharedLabel }) => `labels/${sharedLabel}`,
  ],
  [
    "adding a Team chat integration",
    404,
    "POST",
    () => "teams/LEAD/chat-integrations",
    () => ({ target: "slack", url: "http://127.0.0.1/other" }),
  ],
  [
    "changing a Team chat integration",
    404,
    "PATCH",
    ({ channel }) => `chat-integrations/${channel}`,
    () => ({ url: "http://127.0.0.1/moved" }),
  ],
  [
    "pinging a Team chat integration",
    404,
    "POST",
    ({ channel }) => `chat-integrations/${channel}/ping`,
  ],
  [
    "deleting a Team chat integration",
    404,
    "DELETE",
    ({ channel }) => `chat-integrations/${channel}`,
  ],
  [
    "creating a task",
    404,
    "POST",
    () => "tasks",
    ({ team }) => ({ teamId: team, title: "Import" }),
  ],
  [
    "changing a task",
    404,
    "PATCH",
    ({ blocked }) => `tasks/${blocked}`,
    () => ({ title: "Waiting" }),
  ],
  [
    "adding a dependency",
    404,
    "POST",
    ({ spare }) => `tasks/${spare}/dependencies`,
    ({ blocker }) => ({ blockerId: blocker }),
  ],
  [
    "removing a dependency",
    404,
    "DELETE",
    ({ blocked, blocker }) => `tasks/${blocked}/dependencies/${blocker}`,
  ],
  [
    "adding a comment",
    404,
    "POST",
    ({ blocked }) => `tasks/${blocked}/comments`,
    () => ({ body: "Seen" }),
  ],
  [
    "changing a comment",
    404,
    "PATCH",
    ({ comment }) => `comments/${comment}`,
    () => ({ body: "Noted twice" }),
  ],
  ["deleting a comment", 404, "DELETE", ({ comment }) => `comments/${comment}`],
  [
    "subscribing to a task",
    404,
    "PUT",
    ({ spare }) => `tasks/${spare}/subscribers/me`,
  ],
  [
    "unsubscribing from a task",
    404,
    "DELETE",
    ({ blocked }) => `tasks/${blocked}/subscribers/me`,
  ],
  ["archiving a task", 404, "POST", ({ spare }) => `tasks/${spare}/archive`],
  [
    "changing shared view preferences of a Team",
    404,
    "PATCH",
    ({ view }) => `view-preferences/${view}`,
    () => ({ preferences: { layout: "list" } }),
  ],
  [
    "saving shared view preferences of a Team",
    404,
    "POST",
    () => "view-preferences",
    () => ({
      type: "workspace",
      viewType: "allTasks",
      team: "LEAD",
      preferences: { layout: "list" },
    }),
  ],
  [
    "adding a Team member",
    404,
    "PUT",
    ({ eve }) => `teams/LEAD/members/${eve}`,
    () => ({ role: "member" }),
  ],
  ["joining a Team", 404, "POST", () => "teams/LEAD/join"],
];

function requestOf(
  { workspace, eve, fixtures }: Awaited<ReturnType<typeof setup>>,
  [, , method, path, body]: Write,
) {
  return () =>
    send(workspace.app, method, `/api/v1/${path(fixtures)}`, {
      as: eve.credentials,
      ...(body ? { body: body(fixtures) } : {}),
    });
}

test("a workspace admin outside the Team may make each write", async () => {
  const context = await setup();
  for (const write of writes) {
    const sent = await requestOf(context, write)();
    expect(sent.status, `${write[0]}: ${sent.text}`).toBeLessThan(300);
  }
}, 60000);

test.each(writes)(
  "%s waits for a role change of its caller and then answers %i and stores nothing",
  async (...write) => {
    const context = await setup();
    const { workspace, eve, stored } = context;
    const before = await stored();
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET role = 'member' WHERE actor_id = ${eve.id}`,
        ),
      request: requestOf(context, write),
    });
    expect(sent.status, sent.text).toBe(write[1]);
    expect(await stored()).toEqual(before);
  },
  30000,
);

test("a write that holds the role of its caller commits before a role change that began later", async () => {
  const { workspace, eve, fixtures } = await setup();
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT 1 FROM project WHERE id = $1 FOR UPDATE", [
    fixtures.team,
  ]);
  const [renamed, demoted] = await runInLockOrder(
    workspace,
    gate,
    () =>
      send(workspace.app, "PATCH", "/api/v1/teams/LEAD", {
        as: eve.credentials,
        body: { name: "Led" },
      }),
    () =>
      send(workspace.app, "PATCH", `/api/v1/users/${eve.id}`, {
        as: workspace.admin,
        body: { role: "member" },
      }),
  );
  expect(renamed.status, renamed.text).toBe(200);
  expect(User.parse(demoted.body).role).toBe("member");
  const { rows } = await workspace.pool.query(
    "SELECT name FROM project WHERE id = $1",
    [fixtures.team],
  );
  expect(rows).toEqual([{ name: "Led" }]);
}, 30000);
