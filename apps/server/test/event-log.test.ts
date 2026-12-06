import { randomUUID } from "node:crypto";
import { EventsPage } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import {
  newEvent,
  systemActor,
  transactWithEvents,
} from "../src/events/log.ts";
import { send } from "./client.ts";
import {
  addUser,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

async function appendPings(workspace: Workspace, count: number) {
  const db = database(workspace.pool);
  const system = await systemActor(db);
  return transactWithEvents(db, async () => ({
    result: undefined,
    events: Array.from({ length: count }, () => {
      const id = randomUUID();
      return newEvent(
        "webhook.ping",
        system,
        { type: "webhook", id },
        {
          object: { id },
        },
      );
    }),
  }));
}

async function pull(workspace: Workspace, query: string) {
  const sent = await send(workspace.app, "GET", `/api/v1/events?${query}`, {
    as: workspace.admin,
  });
  expect(sent.status).toBe(200);
  return EventsPage.parse(sent.body);
}

describe("event log ordering", () => {
  test("16 concurrent writers and a polling GET /events reader: every seq arrives once, gapless and in order", async () => {
    const workspace = await setUpWorkspace();
    const before = (await pull(workspace, "after=0&limit=500")).lastSeq;
    const writers = 16;
    const perWriter = 150;
    let writing = true;
    const seen: number[] = [];
    const reader = (async () => {
      let cursor = before;
      for (;;) {
        const finished = !writing;
        const page = await pull(workspace, `after=${cursor}&limit=500`);
        seen.push(...page.data.map((event) => event.seq));
        cursor = page.lastSeq;
        if (finished && page.data.length === 0) return;
      }
    })();
    await Promise.all(
      Array.from({ length: writers }, async () => {
        for (let i = 0; i < perWriter; i++) await appendPings(workspace, 1);
      }),
    );
    writing = false;
    await reader;
    const expected = Array.from(
      { length: writers * perWriter },
      (_, index) => before + index + 1,
    );
    expect(seen).toEqual(expected);
  }, 120_000);

  test("a rolled-back write leaves no gap", async () => {
    const workspace = await setUpWorkspace();
    const db = database(workspace.pool);
    const system = await systemActor(db);
    const { seqs: first } = await appendPings(workspace, 1);
    let appendedInsideRolledBack: number[] = [];
    await expect(
      db.transaction(async (outer) => {
        const id = randomUUID();
        const { seqs } = await transactWithEvents(outer, async () => ({
          result: undefined,
          events: [
            newEvent(
              "webhook.ping",
              system,
              { type: "webhook", id },
              {
                object: { id },
              },
            ),
          ],
        }));
        appendedInsideRolledBack = seqs;
        throw new Error("roll the whole write back");
      }),
    ).rejects.toThrow("roll the whole write back");
    expect(appendedInsideRolledBack).toEqual([(first[0] ?? 0) + 1]);
    const { seqs: next } = await appendPings(workspace, 1);
    expect(next).toEqual([(first[0] ?? 0) + 1]);
  });
});

describe("GET /events", () => {
  test("setup, invite acceptance, and deactivation append actor events", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    await send(workspace.app, "PATCH", `/api/v1/users/${mia.id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    const page = await pull(workspace, "after=0&types=actor.*");
    expect(page.data.map((event) => [event.type, event.subject.id])).toEqual([
      ["actor.created", expect.any(String)],
      ["actor.created", mia.id],
      ["actor.updated", mia.id],
      ["actor.deactivated", mia.id],
    ]);
    const [rootCreated] = page.data;
    expect(rootCreated?.actor.kind).toBe("system");
    const updated = page.data[2];
    expect(updated?.type === "actor.updated" && updated.data.previous).toEqual({
      deactivatedAt: null,
    });
  });

  test("a member sees only events about themselves", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    await addUser(workspace, "noah");
    const sent = await send(workspace.app, "GET", "/api/v1/events", {
      as: mia.credentials,
    });
    const page = EventsPage.parse(sent.body);
    expect(page.data.map((event) => event.subject.id)).toEqual([mia.id]);
    expect(page.lastSeq).toBe((await pull(workspace, "after=0")).lastSeq);
  });

  test("types filter by exact name and by glob", async () => {
    const workspace = await setUpWorkspace();
    await appendPings(workspace, 2);
    expect((await pull(workspace, "types=webhook.*")).data).toHaveLength(2);
    expect((await pull(workspace, "types=actor.created")).data).toHaveLength(1);
    expect((await pull(workspace, "types=webhook.disabled")).data).toHaveLength(
      0,
    );
    const invalid = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=bad type",
      {
        as: workspace.admin,
      },
    );
    expect(invalid.status).toBe(400);
  });

  test("a full page sets lastSeq to its last event, and a short page to the head", async () => {
    const workspace = await setUpWorkspace();
    const { seqs } = await appendPings(workspace, 5);
    const first = await pull(workspace, "after=0&limit=2");
    expect(first.data.map((event) => event.seq)).toEqual([1, 2]);
    expect(first.lastSeq).toBe(2);
    const filtered = await pull(workspace, "after=0&types=actor.*");
    expect(filtered.data).toHaveLength(1);
    expect(filtered.lastSeq).toBe(seqs.at(-1));
  });

  test("asking for pruned events answers 410 with the oldest kept seq", async () => {
    const workspace = await setUpWorkspace();
    const {
      seqs: [, lastPruned, oldestKept],
    } = await appendPings(workspace, 3);
    await workspace.pool.query("DELETE FROM event WHERE seq <= $1", [
      lastPruned,
    ]);
    const sent = await send(workspace.app, "GET", "/api/v1/events?after=0", {
      as: workspace.admin,
    });
    expect(sent.status).toBe(410);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:events-pruned",
      oldestSeq: oldestKept,
    });
    expect(
      (await pull(workspace, `after=${lastPruned}`)).data.map(
        (event) => event.seq,
      ),
    ).toEqual([oldestKept]);
  });

  test("a token needs the read scope", async () => {
    const workspace = await setUpWorkspace();
    const token = await personalToken(workspace, workspace.admin, ["admin"]);
    const sent = await send(workspace.app, "GET", "/api/v1/events", {
      as: token,
    });
    expect(sent.status).toBe(403);
  });
});
