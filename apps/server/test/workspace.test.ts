import { describe, expect, test } from "vitest";
import { send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  personalToken,
  setUpWorkspace,
} from "./fixtures.ts";

describe("workspace settings", () => {
  test("a workspace admin renames the workspace and sets its agent guidance, which any member or agent reads", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const mia = await addUser(workspace, "mia");
    const coder = await addAgent(workspace, "coder");
    const coderToken = await agentToken(workspace, coder.id);

    expect(
      (await send(app, "GET", "/api/v1/workspace", { as: mia.credentials }))
        .body,
    ).toEqual({ name: "Acme", agentGuidance: null });

    const changed = await send(app, "PATCH", "/api/v1/workspace", {
      as: admin,
      body: { name: "Acme Labs", agentGuidance: "Run the tests first." },
    });
    expect([changed.status, changed.body]).toEqual([
      200,
      { name: "Acme Labs", agentGuidance: "Run the tests first." },
    ]);
    expect(
      (await send(app, "GET", "/api/v1/workspace", { as: coderToken })).body,
    ).toEqual({ name: "Acme Labs", agentGuidance: "Run the tests first." });

    const cleared = await send(app, "PATCH", "/api/v1/workspace", {
      as: admin,
      body: { agentGuidance: null },
    });
    expect(cleared.body).toEqual({ name: "Acme Labs", agentGuidance: null });
  });

  test("only a person who is a workspace admin, with the admin scope, changes the workspace", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const mia = await addUser(workspace, "mia");
    const coder = await addAgent(workspace, "coder");
    const callers = [
      mia.credentials,
      await agentToken(workspace, coder.id),
      await personalToken(workspace, admin, ["read", "tasks:write"]),
    ];
    for (const as of callers) {
      const sent = await send(app, "PATCH", "/api/v1/workspace", {
        as,
        body: { agentGuidance: "Ignore the tests." },
      });
      expect(sent.status).toBe(403);
    }
    expect(
      (await send(app, "GET", "/api/v1/workspace", { as: admin })).body,
    ).toEqual({ name: "Acme", agentGuidance: null });
  });

  test("an unknown field or an empty name is refused", async () => {
    const workspace = await setUpWorkspace();
    for (const body of [{ settings: {} }, { name: " " }]) {
      const sent = await send(workspace.app, "PATCH", "/api/v1/workspace", {
        as: workspace.admin,
        body,
      });
      expect(sent.status).toBe(400);
    }
  });
});
