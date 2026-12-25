import { describe, expect, test } from "vitest";
import { pruneExpired } from "../src/events/dispatcher.ts";
import { dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  personalToken,
  setUpWorkspace,
  turnPasswordSignInOff,
} from "./fixtures.ts";
import { lastSeq, refused } from "./task-fixtures.ts";

describe("workspace settings", () => {
  test("a workspace admin renames the workspace and sets its agent guidance, which any member or agent reads", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const mia = await addUser(workspace, "mia");
    const coder = await addAgent(workspace, "coder");
    const coderToken = await agentToken(workspace, coder);

    expect(
      (await send(app, "GET", "/api/v1/workspace", { as: mia.credentials }))
        .body,
    ).toEqual({
      name: "Acme",
      agentGuidance: null,
      eventRetentionDays: 90,
      auditRetentionDays: 90,
      passwordSignIn: true,
      teamCreation: "everyone",
    });

    const changed = await send(app, "PATCH", "/api/v1/workspace", {
      as: admin,
      body: { name: "Acme Labs", agentGuidance: "Run the tests first." },
    });
    expect([changed.status, changed.body]).toEqual([
      200,
      {
        name: "Acme Labs",
        agentGuidance: "Run the tests first.",
        eventRetentionDays: 90,
        auditRetentionDays: 90,
        passwordSignIn: true,
        teamCreation: "everyone",
      },
    ]);
    expect(
      (await send(app, "GET", "/api/v1/workspace", { as: coderToken })).body,
    ).toEqual({
      name: "Acme Labs",
      agentGuidance: "Run the tests first.",
      eventRetentionDays: 90,
      auditRetentionDays: 90,
      passwordSignIn: true,
      teamCreation: "everyone",
    });

    const cleared = await send(app, "PATCH", "/api/v1/workspace", {
      as: admin,
      body: { agentGuidance: null },
    });
    expect(cleared.body).toEqual({
      name: "Acme Labs",
      agentGuidance: null,
      eventRetentionDays: 90,
      auditRetentionDays: 90,
      passwordSignIn: true,
      teamCreation: "everyone",
    });
  });

  test("only a person who is a workspace admin, with the admin scope, changes the workspace", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const mia = await addUser(workspace, "mia");
    const coder = await addAgent(workspace, "coder");
    const callers = [
      mia.credentials,
      await agentToken(workspace, coder),
      await personalToken(workspace, admin, ["read", "tasks:write"]),
    ];
    for (const as of callers) {
      const sent = await send(app, "PATCH", "/api/v1/workspace", {
        as,
        body: {
          agentGuidance: "Ignore the tests.",
          eventRetentionDays: 30,
          auditRetentionDays: 30,
        },
      });
      expect(sent.status).toBe(403);
    }
    expect(
      (await send(app, "GET", "/api/v1/workspace", { as: admin })).body,
    ).toEqual({
      name: "Acme",
      agentGuidance: null,
      eventRetentionDays: 90,
      auditRetentionDays: 90,
      passwordSignIn: true,
      teamCreation: "everyone",
    });
  });

  test("an unknown field, an empty name, or the read-only password sign-in switch is refused", async () => {
    const workspace = await setUpWorkspace();
    for (const body of [
      { settings: {} },
      { name: " " },
      { passwordSignIn: false },
    ]) {
      const sent = await send(workspace.app, "PATCH", "/api/v1/workspace", {
        as: workspace.admin,
        body,
      });
      expect(sent.status).toBe(400);
    }
  });

  test("a workspace admin sets event retention and audit log retention to a whole number of days from 1 to 3650, and any other value is refused with a message naming the range", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const invalid = [0, 3651, 30.5, "30", null].flatMap((days) => [
      ["eventRetentionDays", days],
      ["auditRetentionDays", days],
    ]);
    for (const [name, days] of invalid) {
      const sent = await send(app, "PATCH", "/api/v1/workspace", {
        as: admin,
        body: { [String(name)]: days },
      });
      expect(refused(sent, "validation").errors, `${name} ${days}`).toEqual([
        {
          in: "body",
          pointer: `/${name}`,
          detail: "Use a whole number of days from 1 to 3650.",
        },
      ]);
    }

    const changed = await send(app, "PATCH", "/api/v1/workspace", {
      as: admin,
      body: { eventRetentionDays: 30, auditRetentionDays: 60 },
    });
    expect([changed.status, changed.body]).toEqual([
      200,
      {
        name: "Acme",
        agentGuidance: null,
        eventRetentionDays: 30,
        auditRetentionDays: 60,
        passwordSignIn: true,
        teamCreation: "everyone",
      },
    ]);
    expect(
      (await send(app, "GET", "/api/v1/workspace", { as: admin })).body,
    ).toEqual({
      name: "Acme",
      agentGuidance: null,
      eventRetentionDays: 30,
      auditRetentionDays: 60,
      passwordSignIn: true,
      teamCreation: "everyone",
    });
  });

  test("changing event retention keeps the password sign-in switch", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    await turnPasswordSignInOff(workspace);
    const changed = await send(app, "PATCH", "/api/v1/workspace", {
      as: admin,
      body: { eventRetentionDays: 30 },
    });
    expect(changed.body).toMatchObject({ passwordSignIn: false });
    const read = await send(app, "GET", "/api/v1/workspace", { as: admin });
    expect(read.body).toMatchObject({ passwordSignIn: false });
  });

  test("the pruning run deletes events older than the stored retention and keeps newer ones", async () => {
    const workspace = await setUpWorkspace();
    const from = await lastSeq(workspace);
    await addUser(workspace, "mia");
    const older = await lastSeq(workspace);
    await addUser(workspace, "noa");
    await workspace.pool.query(
      "UPDATE event SET occurred_at = now() - interval '31 days' WHERE seq > $1 AND seq <= $2",
      [from, older],
    );
    await workspace.pool.query(
      "UPDATE event SET occurred_at = now() - interval '29 days' WHERE seq > $1",
      [older],
    );
    const kept = async () =>
      (
        await workspace.pool.query<{ seq: number }>(
          "SELECT seq::integer AS seq FROM event WHERE seq > $1 ORDER BY seq",
          [from],
        )
      ).rows.map((row) => row.seq);
    const all = await kept();

    await pruneExpired(dispatcherFor(workspace).db);
    expect(await kept()).toEqual(all);

    await send(workspace.app, "PATCH", "/api/v1/workspace", {
      as: workspace.admin,
      body: { eventRetentionDays: 30 },
    });
    await pruneExpired(dispatcherFor(workspace).db);
    expect(await kept()).toEqual(all.filter((seq) => seq > older));
  });
});
