import {
  AuditEntry,
  Event,
  Me,
  page,
  problemType,
  User,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { endSession } from "../src/auth/sessions.ts";
import { lockUserAccount } from "../src/db/locks.ts";
import { send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  agentToken,
  personalToken,
  setUpWorkspace,
} from "./fixtures.ts";

describe("PATCH /api/v1/me", () => {
  test("updates displayName, trims spaces, keeps handle, emits actor.updated, and writes a userUpdate audit entry", async () => {
    const workspace = await setUpWorkspace();
    const member = await addUser(workspace, "ada");

    const updated = await send(workspace.app, "PATCH", "/api/v1/me", {
      as: member.credentials,
      body: { displayName: "  Ada Byron  " },
    });
    expect(updated.status).toBe(200);
    expect(User.parse(updated.body)).toMatchObject({
      id: member.id,
      handle: "ada",
      displayName: "Ada Byron",
    });

    const me = await send(workspace.app, "GET", "/api/v1/me", {
      as: member.credentials,
    });
    expect(Me.parse(me.body)).toMatchObject({
      handle: "ada",
      displayName: "Ada Byron",
    });

    const events = await send(workspace.app, "GET", "/api/v1/events", {
      as: member.credentials,
    });
    const actorEvents = (events.body as { data: unknown[] }).data
      .map((item) => Event.parse(item))
      .filter((item) => item.type === "actor.updated");
    expect(actorEvents).toHaveLength(1);
    expect(actorEvents[0]).toMatchObject({
      subject: { type: "actor", id: member.id },
      data: {
        object: { displayName: "Ada Byron", handle: "ada" },
        previous: { displayName: "ada" },
      },
    });

    const entries = await send(
      workspace.app,
      "GET",
      "/api/v1/audit-entries?type=userUpdate",
      { as: workspace.admin },
    );
    const parsed = page(AuditEntry).parse(entries.body);
    expect(parsed.data).toHaveLength(1);
    expect(parsed.data[0]).toMatchObject({
      type: "userUpdate",
      actor: { id: member.id, displayName: "Ada Byron" },
      metadata: { outcome: "success", displayName: "Ada Byron" },
    });
  });

  test("rejects empty, too-long, control-character, and line/paragraph-separator names, and accepts max length", async () => {
    const workspace = await setUpWorkspace();
    const member = await addUser(workspace, "ada");

    for (const displayName of [
      "",
      "   ",
      "a".repeat(101),
      "Ada\nByron",
      "Ada\u0000Byron",
      "Ada\u007fByron",
      "Ada\u2028Byron",
      "Ada\u2029Byron",
    ]) {
      const res = await send(workspace.app, "PATCH", "/api/v1/me", {
        as: member.credentials,
        body: { displayName },
      });
      expect(res.status, JSON.stringify(displayName)).toBe(400);
      expect((res.body as { type: string }).type).toBe(
        problemType("validation"),
      );
    }

    const maxName = "a".repeat(100);
    const ok = await send(workspace.app, "PATCH", "/api/v1/me", {
      as: member.credentials,
      body: { displayName: `  ${maxName}  ` },
    });
    expect(ok.status).toBe(200);
    expect(User.parse(ok.body).displayName).toBe(maxName);
  });

  test("sending the same name succeeds without an event or audit entry", async () => {
    const workspace = await setUpWorkspace();
    const member = await addUser(workspace, "ada");

    const same = await send(workspace.app, "PATCH", "/api/v1/me", {
      as: member.credentials,
      body: { displayName: "  ada  " },
    });
    expect(same.status).toBe(200);
    expect(User.parse(same.body).displayName).toBe("ada");

    const events = await send(workspace.app, "GET", "/api/v1/events", {
      as: member.credentials,
    });
    expect(
      (events.body as { data: { type: string }[] }).data.filter(
        (item) => item.type === "actor.updated",
      ),
    ).toHaveLength(0);

    const entries = await send(
      workspace.app,
      "GET",
      "/api/v1/audit-entries?type=userUpdate",
      { as: workspace.admin },
    );
    expect(page(AuditEntry).parse(entries.body).data).toHaveLength(0);
  });

  test("refuses agents, personal tokens, suspended people, and a session that ends while waiting on the account lock", async () => {
    const workspace = await setUpWorkspace();
    const member = await addUser(workspace, "ada");

    const agent = await addAgent(workspace, "helper");
    const agentBearer = await agentToken(workspace, agent, [
      "read",
      "tasks:write",
    ]);
    const byAgent = await send(workspace.app, "PATCH", "/api/v1/me", {
      as: agentBearer,
      body: { displayName: "Bot" },
    });
    expect(byAgent.status).toBe(403);
    expect((byAgent.body as { type: string }).type).toBe(
      problemType("session-required"),
    );

    const token = await personalToken(workspace, member.credentials, [
      "read",
      "tasks:write",
    ]);
    const byToken = await send(workspace.app, "PATCH", "/api/v1/me", {
      as: token,
      body: { displayName: "Ada Token" },
    });
    expect(byToken.status).toBe(403);
    expect((byToken.body as { type: string }).type).toBe(
      problemType("session-required"),
    );

    if (member.credentials.kind !== "session") {
      throw new Error("Expected session credentials");
    }
    const { sessionId } = member.credentials;
    const duringLogout = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, member.id, "change"),
      request: () =>
        send(workspace.app, "PATCH", "/api/v1/me", {
          as: member.credentials,
          body: { displayName: "Too Late" },
        }),
      beforeCommit: (tx) => endSession(tx, sessionId),
    });
    expect(duringLogout.status).toBe(401);
    expect((duringLogout.body as { type: string }).type).toBe(
      problemType("unauthenticated"),
    );

    const { rows } = await workspace.pool.query<{ display_name: string }>(
      "SELECT display_name FROM actor WHERE id = $1",
      [member.id],
    );
    expect(rows[0]?.display_name).toBe("ada");

    const second = await addUser(workspace, "grace");
    await send(workspace.app, "PATCH", `/api/v1/users/${second.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    const bySuspended = await send(workspace.app, "PATCH", "/api/v1/me", {
      as: second.credentials,
      body: { displayName: "Grace Gone" },
    });
    expect(bySuspended.status).toBe(401);
    expect((bySuspended.body as { type: string }).type).toBe(
      problemType("unauthenticated"),
    );
  });
});
