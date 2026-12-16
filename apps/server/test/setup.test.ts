import { EventsPage, Instance, Project, User } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { prepareSetup } from "../src/auth/setup.ts";
import { database } from "../src/db/client.ts";
import { defaultProjectKey } from "../src/db/projects.ts";
import { appFor, send, session } from "./client.ts";
import { createDatabase } from "./database.ts";
import { adminPassword } from "./fixtures.ts";

const setupBody = (token: string) => ({
  token,
  workspaceName: "Acme",
  admin: {
    email: "Root@Example.com",
    handle: "root",
    displayName: "Root",
    password: adminPassword,
  },
});

async function freshInstance() {
  const testDatabase = await createDatabase();
  return {
    ...testDatabase,
    db: database(testDatabase.pool),
    app: appFor(testDatabase),
  };
}

describe("first-run setup", () => {
  test("an instance without a workspace reports setup as incomplete", async () => {
    const { app } = await freshInstance();
    const sent = await send(app, "GET", "/api/v1/instance");
    expect(Instance.parse(sent.body)).toEqual({
      setupComplete: false,
      workspaceName: null,
      ssoProviders: [],
      passwordSignIn: true,
      emailConfigured: false,
      vapidPublicKey: null,
    });
  });

  test("the setup token creates the workspace, the system actor, and a signed-in break-glass admin", async () => {
    const { app, db, pool } = await freshInstance();
    const token = await prepareSetup(db, null);
    expect(token).toMatch(/^[\w-]{43}$/);

    const sent = await send(app, "POST", "/api/v1/setup", {
      body: setupBody(token as string),
    });
    expect(sent.status).toBe(201);
    const admin = User.parse(sent.body);
    expect(admin).toMatchObject({
      email: "root@example.com",
      role: "admin",
      breakGlass: true,
    });

    const me = await send(app, "GET", "/api/v1/me", { as: session(sent) });
    expect(User.parse(me.body).id).toBe(admin.id);

    const instance = await send(app, "GET", "/api/v1/instance");
    expect(instance.body).toMatchObject({
      setupComplete: true,
      workspaceName: "Acme",
    });

    const { rows } = await pool.query(
      "SELECT kind, handle FROM actor ORDER BY kind",
    );
    expect(rows).toEqual([
      { kind: "human", handle: "root" },
      { kind: "system", handle: "system" },
    ]);
    const tokens = await pool.query(
      "SELECT count(*)::int AS n FROM setup_token",
    );
    expect(tokens.rows[0].n).toBe(0);
  });

  test("setup creates a default project named after the workspace, with the break-glass admin as its project admin", async () => {
    const { app, db } = await freshInstance();
    const token = (await prepareSetup(db, null)) as string;
    const sent = await send(app, "POST", "/api/v1/setup", {
      body: setupBody(token),
    });
    const admin = User.parse(sent.body);
    const as = session(sent);
    const project = await send(app, "GET", "/api/v1/projects/ACM", { as });
    expect(Project.parse(project.body)).toMatchObject({
      key: "ACM",
      name: "Acme",
      agentGuidance: null,
      myRole: "admin",
    });
    const members = await send(app, "GET", "/api/v1/projects/ACM/members", {
      as,
    });
    expect(members.body).toMatchObject({
      data: [{ actor: { id: admin.id }, role: "admin" }],
    });
    const statuses = await send(app, "GET", "/api/v1/projects/ACM/statuses", {
      as,
    });
    expect(
      (statuses.body as { data: { name: string }[] }).data.map((s) => s.name),
    ).toEqual(["Backlog", "Todo", "In Progress", "Done", "Canceled"]);
    const events = EventsPage.parse(
      (await send(app, "GET", "/api/v1/events", { as })).body,
    ).data;
    expect(
      events.map((event) => [event.type, event.actor.kind, event.projectId]),
    ).toEqual([
      ["actor.created", "system", null],
      ["project.created", "system", Project.parse(project.body).id],
      ["project.member_added", "system", Project.parse(project.body).id],
      ...Array(5).fill([
        "status.created",
        "system",
        Project.parse(project.body).id,
      ]),
    ]);
  });

  test.each([
    ["Acme", "ACM"],
    ["Résolay Labs", "RSO"],
    ["q2 team", "Q2T"],
    ["Ab", "AB"],
    ["X", "TASK"],
    ["3M", "TASK"],
    ["株式会社", "TASK"],
  ])("the workspace %s gets the default project key %s", (name, key) => {
    expect(defaultProjectKey(name)).toBe(key);
  });

  test("a wrong setup token is refused and creates nothing", async () => {
    const { app, db, pool } = await freshInstance();
    await prepareSetup(db, null);
    const sent = await send(app, "POST", "/api/v1/setup", {
      body: setupBody("not-the-token"),
    });
    expect(sent.status).toBe(403);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:invalid-setup-token",
    });
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM actor");
    expect(rows[0].n).toBe(0);
  });

  test("setup answers 404 once it is complete", async () => {
    const { app, db } = await freshInstance();
    const token = (await prepareSetup(db, null)) as string;
    await send(app, "POST", "/api/v1/setup", { body: setupBody(token) });
    const again = await send(app, "POST", "/api/v1/setup", {
      body: setupBody(token),
    });
    expect(again.status).toBe(404);
    expect(await prepareSetup(db, null)).toBeNull();
  });

  test("a restart in setup mode replaces the token, so the old one stops working", async () => {
    const { app, db } = await freshInstance();
    const lost = (await prepareSetup(db, null)) as string;
    const current = (await prepareSetup(db, null)) as string;
    expect(current).not.toBe(lost);
    const withLost = await send(app, "POST", "/api/v1/setup", {
      body: setupBody(lost),
    });
    expect(withLost.status).toBe(403);
    const withCurrent = await send(app, "POST", "/api/v1/setup", {
      body: setupBody(current),
    });
    expect(withCurrent.status).toBe(201);
  });

  test("RESOLAY_SETUP_TOKEN fixes the token for automated installs", async () => {
    const { app, db } = await freshInstance();
    const fixed = "automation-token-0123456789";
    expect(await prepareSetup(db, fixed)).toBe(fixed);
    const sent = await send(app, "POST", "/api/v1/setup", {
      body: setupBody(fixed),
    });
    expect(sent.status).toBe(201);
  });

  test("the reserved handle system cannot be taken by the admin", async () => {
    const { app, db } = await freshInstance();
    const token = (await prepareSetup(db, null)) as string;
    const body = setupBody(token);
    const sent = await send(app, "POST", "/api/v1/setup", {
      body: { ...body, admin: { ...body.admin, handle: "system" } },
    });
    expect(sent.status).toBe(400);
  });
});
