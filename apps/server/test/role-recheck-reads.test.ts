import { OAuthConsent } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { appFor, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import { addUser, createProject, setUpWorkspace } from "./fixtures.ts";
import { consentRequest, registered } from "./oauth-flow.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { act, commentOn, newTask, person } from "./task-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const app = appFor(workspace, { oauthClientRegistration: true });
  const owner = await person(workspace, "owner");
  const eve = await addUser(workspace, "eve", "admin");
  const team = await createProject(workspace, owner.credentials, "LEAD");
  await act(workspace, eve.credentials, "POST", "/api/v1/teams/LEAD/join");
  const task = await newTask(workspace, eve.credentials, {
    projectId: team.id,
    title: "Export",
  });
  await commentOn(workspace, owner.credentials, task.id, "Noted");
  await fanOut(database(workspace.pool));
  await act(
    workspace,
    eve.credentials,
    "DELETE",
    `/api/v1/teams/LEAD/members/${eve.id}`,
  );
  const read = (path: string, as = eve.credentials) =>
    send(app, "GET", path, { as });
  const readWhileRoleChanges = (
    table: string,
    path: string,
    { id, credentials } = eve,
    role = "member",
  ) =>
    requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`LOCK TABLE ${sql.identifier(table)} IN ACCESS EXCLUSIVE MODE`,
        ),
      request: () => read(path, credentials),
      beforeCommit: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET role = ${role}, owner = ${role === "admin"} WHERE actor_id = ${id}`,
        ),
    });
  return { workspace, app, eve, read, readWhileRoleChanges };
}

const answer = ({ status, body }: Sent) => ({ status, body });

test.each([
  ["the task list", "task", "/api/v1/tasks"],
  ["a Team", "project", "/api/v1/teams/LEAD"],
  ["the list of Teams", "project", "/api/v1/teams"],
  ["the inbox", "notification", "/api/v1/notifications"],
])(
  "%s answers a person who stopped being a workspace admin after the request began as it answers a member",
  async (_, table, path) => {
    const { read, readWhileRoleChanges } = await setup();
    const asAdmin = answer(await read(path));
    const demoted = answer(await readWhileRoleChanges(table, path));
    const asMember = answer(await read(path));
    expect(demoted).toEqual(asMember);
    expect(demoted).toEqual(asAdmin);
  },
  30000,
);

test("the task list answers a person who became a workspace admin after the request began as it answers a member", async () => {
  const { workspace, read, readWhileRoleChanges } = await setup();
  const mia = await person(workspace, "mia");
  const path = "/api/v1/tasks";
  const asMember = answer(await read(path, mia.credentials));
  const promoted = answer(
    await readWhileRoleChanges("task", path, mia, "admin"),
  );
  expect(promoted).toEqual(asMember);
  expect(answer(await read(path, mia.credentials))).toEqual(asMember);
}, 30000);

test("the webhook list shows a person who stopped being a workspace admin after the request began no webhook", async () => {
  const { workspace, eve, read, readWhileRoleChanges } = await setup();
  const subscribe = async (as = workspace.admin) => {
    const { id } = await addOlderWebhook(workspace, as, {
      url: "http://127.0.0.1/hook",
    });
    return id;
  };
  const ids = ({ body }: Sent) =>
    (body as { data: { id: string }[] }).data.map(({ id }) => id).sort();
  await subscribe();
  const own = await subscribe(eve.credentials);
  expect(ids(await read("/api/v1/webhooks"))).toEqual([own]);
  const demoted = await readWhileRoleChanges(
    "webhook_subscription",
    "/api/v1/webhooks",
  );
  expect(ids(demoted)).toEqual([]);
}, 30000);

test("the consent API offers no agents to a person who stopped being a workspace admin after the request began", async () => {
  const { app, eve, read, readWhileRoleChanges } = await setup();
  const client = await registered(app);
  const { request } = await consentRequest(
    app,
    eve.credentials,
    client.client_id,
  );
  const path = `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`;
  expect(OAuthConsent.parse((await read(path)).body).agents).toEqual([]);
  const demoted = await readWhileRoleChanges("agent", path);
  expect(demoted.status).toBe(200);
  OAuthConsent.parse(demoted.body);
  expect(demoted.body).not.toHaveProperty("agents");
  expect(answer(demoted)).toEqual(answer(await read(path)));
}, 30000);
