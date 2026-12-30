import { EventsPage, Project, problemType } from "@resolay/schema";
import { expect, test } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, dispatcherFor, send } from "./client.ts";
import {
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { startReceiver } from "./receiver.ts";
import { person } from "./task-fixtures.ts";

const mcp = { "Resolay-Client": "mcp" };

async function setup() {
  const workspace = await setUpWorkspace();
  const lead = await person(workspace, "lead");
  const mia = await person(workspace, "mia");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const closed = await createProject(workspace, lead.credentials, "CLOSED");
  const open = await createProject(workspace, lead.credentials, "OPEN");
  await workspace.pool.query(
    "UPDATE project SET visibility = 'public' WHERE id = $1",
    [open.id],
  );
  await createProject(workspace, ada.credentials, "ADAS");
  return { workspace, lead, mia, ada, closed, open };
}

async function joinable(
  { app }: Workspace,
  as: Credentials,
  options: { query?: string; headers?: Record<string, string> } = {},
) {
  const sent = await send(
    app,
    "GET",
    `/api/v1/joinable-teams${options.query ?? ""}`,
    { as, headers: options.headers ?? {} },
  );
  expect(sent.status, sent.text).toBe(200);
  return sent.body as { data: { key: string }[]; nextCursor: string | null };
}

function join(
  { app }: Workspace,
  as: Credentials,
  key: string,
  headers: Record<string, string> = {},
) {
  return send(app, "POST", `/api/v1/teams/${key}/join`, { as, headers });
}

async function roleIn({ app }: Workspace, as: Credentials, key: string) {
  const sent = await send(app, "GET", `/api/v1/teams/${key}`, { as });
  return sent.status === 200 ? Project.parse(sent.body).myRole : sent.status;
}

test("the list of teams to join names each team the caller has not joined and may join", async () => {
  const { workspace, mia, ada, closed, open } = await setup();
  const first = await send(workspace.app, "GET", "/api/v1/teams/ACM", {
    as: workspace.admin,
  });
  const entries = [
    {
      id: Project.parse(first.body).id,
      key: "ACM",
      name: "Acme",
      description: null,
      visibility: "private",
    },
    {
      id: closed.id,
      key: "CLOSED",
      name: "CLOSED project",
      description: null,
      visibility: "private",
    },
    {
      id: open.id,
      key: "OPEN",
      name: "OPEN project",
      description: null,
      visibility: "public",
    },
  ];
  expect(await joinable(workspace, ada.credentials)).toEqual({
    data: entries,
    nextCursor: null,
  });
  expect(await joinable(workspace, mia.credentials)).toEqual({
    data: [entries[2]],
    nextCursor: null,
  });
  expect(await joinable(workspace, ada.credentials, { headers: mcp })).toEqual({
    data: [entries[2]],
    nextCursor: null,
  });
  expect(
    (await joinable(workspace, workspace.admin)).data.map(({ key }) => key),
  ).toEqual(["CLOSED", "OPEN", "ADAS"]);

  const page = await joinable(workspace, ada.credentials, {
    query: "?limit=2",
  });
  expect(page.data).toEqual(entries.slice(0, 2));
  expect(
    await joinable(workspace, ada.credentials, {
      query: `?limit=2&cursor=${page.nextCursor}`,
    }),
  ).toEqual({ data: [entries[2]], nextCursor: null });
});

test("private descriptions follow team read access, and only team managers change them", async () => {
  const { workspace, lead, mia, ada, closed, open } = await setup();
  const { app, admin: owner } = workspace;
  expect((await join(workspace, owner, closed.key)).status).toBe(204);
  const privateText = "Coordinate private work";
  const publicText = "Coordinate public work";
  const receiver = await startReceiver();
  expect(
    (
      await send(app, "POST", "/api/v1/webhooks", {
        as: owner,
        body: { resource: "team", teamId: closed.id, url: receiver.url },
      })
    ).status,
  ).toBe(201);
  const change = (key: string, as: Credentials, description: string) =>
    send(app, "PATCH", `/api/v1/teams/${key}`, { as, body: { description } });
  expect((await change(open.key, lead.credentials, publicText)).status).toBe(
    200,
  );
  expect((await change(open.key, mia.credentials, "Other")).status).toBe(404);
  expect((await change(closed.key, ada.credentials, "Other")).status).toBe(404);
  expect((await change(closed.key, owner, "Previous purpose")).status).toBe(
    200,
  );
  expect((await change(closed.key, lead.credentials, privateText)).status).toBe(
    200,
  );

  const read = (path: string, as: Credentials) =>
    send(app, "GET", `/api/v1/${path}`, { as });
  const updates = "events?types=project.updated&limit=500";
  for (const as of [mia.credentials, ada.credentials]) {
    const listed = await read("teams", as);
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      data: expect.arrayContaining([
        expect.objectContaining({ key: open.key, description: publicText }),
      ]),
    });
    expect(listed.text).not.toContain(closed.id);
    const joinable = await read("joinable-teams", as);
    expect(joinable.status).toBe(200);
    expect(joinable.body).toMatchObject({
      data: expect.arrayContaining([
        expect.objectContaining({ key: open.key, description: publicText }),
      ]),
    });
    expect(joinable.text).not.toContain(privateText);
    expect((await read(`teams/${closed.key}`, as)).status).toBe(404);
    const found = await read(`tasks?q=${encodeURIComponent(privateText)}`, as);
    expect([found.status, found.body]).toMatchObject([200, { data: [] }]);
    const feed = await read(updates, as);
    expect(feed.status).toBe(200);
    expect(feed.text).toContain(publicText);
    expect(feed.text).not.toContain(closed.id);
    expect(feed.text).not.toContain(privateText);
  }
  expect((await read("joinable-teams", ada.credentials)).body).toMatchObject({
    data: expect.arrayContaining([
      expect.objectContaining({ key: closed.key, description: null }),
    ]),
  });
  expect((await read("joinable-teams", owner)).text).not.toContain(closed.id);
  expect((await read(`teams/${closed.key}`, owner)).body).toMatchObject({
    description: privateText,
  });
  const changed = expect.objectContaining({
    type: "project.updated",
    data: {
      object: expect.objectContaining({
        id: closed.id,
        description: privateText,
      }),
      previous: { description: "Previous purpose" },
    },
  });
  expect((await read(updates, lead.credentials)).body).toMatchObject({
    data: expect.arrayContaining([changed]),
  });
  await dispatchOnce(dispatcherFor(workspace));
  expect(receiver.received.map(({ body }) => JSON.parse(body))).toContainEqual(
    changed,
  );
  expect((await read("me", lead.credentials)).body).toMatchObject({
    teams: expect.arrayContaining([
      expect.objectContaining({ key: closed.key, description: privateText }),
    ]),
  });
  expect((await join(workspace, ada.credentials, closed.key)).status).toBe(204);
  expect(
    (await read(`teams/${closed.key}`, ada.credentials)).body,
  ).toMatchObject({
    description: privateText,
  });
  expect(
    (await change(closed.key, ada.credentials, "New purpose")).status,
  ).toBe(200);
  await setMember(workspace, closed.key, mia.id, "member", lead.credentials);
  expect((await change(closed.key, mia.credentials, "Other")).status).toBe(403);
});

test("a browser session joins a team as a member, and a token gets 403 session-required", async () => {
  const { workspace, mia, ada } = await setup();
  const { app } = workspace;
  const token = await personalToken(workspace, ada.credentials, [
    "read",
    "tasks:write",
    "admin",
  ]);
  for (const sent of [
    await join(workspace, token, "CLOSED"),
    await join(workspace, token, "OPEN"),
    await send(app, "GET", "/api/v1/joinable-teams", { as: token }),
  ]) {
    expect([sent.status, sent.body]).toMatchObject([
      403,
      { type: problemType("session-required") },
    ]);
  }
  expect(await roleIn(workspace, ada.credentials, "CLOSED")).toBe(404);
  expect(await roleIn(workspace, ada.credentials, "OPEN")).toBeNull();

  expect((await join(workspace, ada.credentials, "CLOSED", mcp)).status).toBe(
    404,
  );
  expect((await join(workspace, mia.credentials, "CLOSED")).status).toBe(404);
  expect((await join(workspace, ada.credentials, "NONE")).status).toBe(404);
  expect(await roleIn(workspace, ada.credentials, "CLOSED")).toBe(404);

  const joined = await join(workspace, ada.credentials, "CLOSED");
  expect([joined.status, joined.text]).toEqual([204, ""]);
  expect(await roleIn(workspace, ada.credentials, "CLOSED")).toBe("member");
  expect(
    (await joinable(workspace, ada.credentials)).data.map(({ key }) => key),
  ).toEqual(["ACM", "OPEN"]);

  expect((await join(workspace, mia.credentials, "OPEN")).status).toBe(204);
  expect(await roleIn(workspace, mia.credentials, "OPEN")).toBe("member");
  const twin = await send(app, "POST", "/api/v1/projects/OPEN/join", {
    as: ada.credentials,
  });
  expect(twin.status).toBe(204);
  expect(await roleIn(workspace, ada.credentials, "OPEN")).toBe("member");
});

test("an admin whom a team owner removed joins again, and a member reads each step as an event", async () => {
  const { workspace, lead, ada, closed } = await setup();
  const { app } = workspace;
  expect((await join(workspace, ada.credentials, "CLOSED")).status).toBe(204);
  expect((await join(workspace, ada.credentials, "CLOSED")).status).toBe(204);
  expect((await join(workspace, lead.credentials, "CLOSED")).status).toBe(204);
  expect(await roleIn(workspace, lead.credentials, "CLOSED")).toBe("admin");
  const removed = await send(
    app,
    "DELETE",
    `/api/v1/teams/CLOSED/members/${ada.id}`,
    { as: lead.credentials },
  );
  expect(removed.status).toBe(204);
  expect(await roleIn(workspace, ada.credentials, "CLOSED")).toBe(404);
  expect((await join(workspace, ada.credentials, "CLOSED")).status).toBe(204);
  expect(await roleIn(workspace, ada.credentials, "CLOSED")).toBe("member");

  const read = await send(
    app,
    "GET",
    "/api/v1/events?types=project.member_added,project.member_removed&limit=500",
    { as: lead.credentials },
  );
  expect(read.status).toBe(200);
  expect(
    EventsPage.parse(read.body)
      .data.filter((event) => event.projectId === closed.id)
      .map((event) => [
        event.type,
        event.actor.id,
        event.subject,
        "object" in event.data ? event.data.object : null,
      ]),
  ).toEqual(
    [
      ["project.member_added", lead.id, lead.id, "admin"],
      ["project.member_added", ada.id, ada.id, "member"],
      ["project.member_removed", lead.id, ada.id, "member"],
      ["project.member_added", ada.id, ada.id, "member"],
    ].map(([type, by, member, role]) => [
      type,
      by,
      { type: "project", id: closed.id },
      { actor: expect.objectContaining({ id: member }), role },
    ]),
  );
});

test("a member who joins again while a removal of them commits is not added back", async () => {
  const { workspace, lead, mia, closed } = await setup();
  await setMember(workspace, "CLOSED", mia.id, "member", lead.credentials);
  const removal = await heldTransaction(workspace);
  await removal.query("LOCK TABLE project_member IN SHARE ROW EXCLUSIVE MODE");
  const joining = join(workspace, mia.credentials, "CLOSED");
  settledBeforeTeardown(joining);
  await untilWaitingOnALock(workspace, {
    waiters: [joining],
    blockedBy: removal.pid,
  }).catch(() => joining);
  await removal.query(
    "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [closed.id, mia.id],
  );
  await removal.end("COMMIT");
  expect((await joining).status).toBe(204);
  expect(await roleIn(workspace, mia.credentials, "CLOSED")).toBe(404);
});
