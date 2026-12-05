import { Instance, User } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { prepareSetup } from "../src/auth/setup.ts";
import { database } from "../src/db/client.ts";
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
      localLogin: "all",
      ssoProviders: [],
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
