import {
  AuditEntry,
  EventsPage,
  Instance,
  Project,
  page,
  User,
} from "@resolay/schema";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import * as secrets from "../src/auth/secrets.ts";
import { prepareSetup } from "../src/auth/setup.ts";
import { failureLimits, failureWindowMinutes } from "../src/auth/throttle.ts";
import { database, one } from "../src/db/client.ts";
import { defaultProjectKey } from "../src/db/projects.ts";
import { appFor, send, session } from "./client.ts";
import { closePool, createDatabase } from "./database.ts";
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
  onTestFinished(() => closePool(testDatabase.pool));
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
    ["Alpha-9", "ALP"],
    ["!!", "TASK"],
    ["Résolay Labs", "RSO"],
    ["q2 team", "Q2T"],
    ["Ab", "AB"],
    ["X", "TASK"],
    ["3M", "TASK"],
    ["株式会社", "TASK"],
  ])("the workspace %s gets the default project key %s", (name, key) => {
    expect(defaultProjectKey(name)).toBe(key);
  });

  test("a wrong setup token is refused without hashing a password or creating an actor or session", async () => {
    const { app, db, pool } = await freshInstance();
    await prepareSetup(db, null);
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const sent = await send(app, "POST", "/api/v1/setup", {
      body: setupBody("not-the-token"),
    });
    expect(sent.status).toBe(403);
    expect(sent.body).toMatchObject({
      type: "urn:resolay:problem:invalid-setup-token",
    });
    expect(sent.sessionId).toBeNull();
    expect(hashPassword).not.toHaveBeenCalled();
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM actor");
    expect(rows[0].n).toBe(0);
  });

  test("a wrong setup token is refused with 429 and Retry-After once its IPv6 /64 reaches the failure limit, and the right token from that /64 is refused too until the window passes", async () => {
    const { app, db, pool } = await freshInstance();
    const token = (await prepareSetup(db, null)) as string;
    const wrong = "not-the-token";
    const setup = (token: string, peer: string) =>
      send(app, "POST", "/api/v1/setup", { body: setupBody(token), peer });
    const peer = "2001:db8:0:64::ffff";

    await pool.query(
      "INSERT INTO auth_audit (action, outcome, ip) VALUES ('setup', 'success', $1), ('setup', 'denied', $1)",
      [peer],
    );

    for (let attempt = 1; attempt <= failureLimits.ip; attempt++) {
      const peer = `2001:db8:0:64::${attempt.toString(16)}`;
      expect((await setup(wrong, peer)).status).toBe(403);
    }

    {
      using sameHash = vi.spyOn(secrets, "sameHash");
      using hashPassword = vi.spyOn(secrets, "hashPassword");
      for (const submitted of [wrong, token]) {
        const blocked = await setup(submitted, peer);
        expect(blocked.status).toBe(429);
        expect(blocked.body).toMatchObject({
          type: "urn:resolay:problem:too-many-attempts",
        });
        expect(blocked.sessionId).toBeNull();
        const retryAfter = Number(blocked.headers.get("retry-after"));
        expect(retryAfter).toBeGreaterThan((failureWindowMinutes - 1) * 60);
        expect(retryAfter).toBeLessThanOrEqual(failureWindowMinutes * 60);
      }
      expect(sameHash).not.toHaveBeenCalled();
      expect(hashPassword).not.toHaveBeenCalled();
    }
    expect((await setup(wrong, "2001:db8:0:65::1")).status).toBe(403);

    await pool.query(
      "UPDATE auth_audit SET at = now() - make_interval(mins => $1) WHERE action = 'setup' AND outcome = 'failure'",
      [failureWindowMinutes + 1],
    );
    expect((await setup(token, peer)).status).toBe(201);
  });

  test.each([
    { client: "an IPv4 client", peer: "198.51.100.7" },
    { client: "a request with no client address", peer: undefined },
  ])(
    "$client gets 429 and one block record per setup window even when requests wait for the setup lock",
    async ({ peer }) => {
      const { app, db, pool } = await freshInstance();
      const token = (await prepareSetup(db, null)) as string;
      const setup = (submitted: string, address = peer) =>
        send(app, "POST", "/api/v1/setup", {
          body: setupBody(submitted),
          ...(address === undefined ? {} : { peer: address }),
        });
      const failures = () =>
        pool.query(
          "SELECT count(*)::int AS count FROM auth_audit WHERE action = 'setup' AND outcome = 'failure' AND ip IS NOT DISTINCT FROM $1::inet",
          [peer ?? null],
        );
      const blocks = () =>
        pool.query(
          "SELECT host(ip) AS ip, detail FROM auth_audit WHERE action = 'setup' AND outcome = 'denied'",
        );
      const block = {
        ip: peer ?? null,
        detail: { reason: "too-many-attempts", limit: "ip" },
      };
      const lock = await pool.connect();
      const requests: ReturnType<typeof send>[] = [];
      using hash = vi.spyOn(secrets, "hashPassword");
      try {
        await lock.query("BEGIN");
        await lock.query("SELECT id FROM setup_token FOR UPDATE");
        requests.push(setup("wrong-token"), setup(token));
        await vi.waitFor(
          async () => {
            const { rows } = await pool.query(
              "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%setup_token%for update%'",
            );
            expect(rows[0].count).toBe(2);
          },
          { timeout: 2000 },
        );
        await lock.query(
          "INSERT INTO auth_audit (action, outcome, ip, at) SELECT 'setup', 'failure', $1, statement_timestamp() FROM generate_series(1, $2::int)",
          [peer ?? null, failureLimits.ip],
        );
        await lock.query("COMMIT");
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
        await Promise.all(requests);
      }
      for (const sent of await Promise.all(requests)) {
        expect(sent.status).toBe(429);
        expect(sent.headers.get("retry-after")).toMatch(/^[1-9][0-9]*$/);
        expect(sent.body).toMatchObject({
          type: "urn:resolay:problem:too-many-attempts",
        });
      }
      expect(hash).not.toHaveBeenCalled();
      expect((await failures()).rows).toEqual([{ count: failureLimits.ip }]);
      expect((await blocks()).rows).toEqual([block]);
      expect((await setup("wrong-token", "198.51.100.8")).status).toBe(403);

      await pool.query(
        "UPDATE auth_audit SET at = now() - make_interval(mins => $1) WHERE action = 'setup' AND outcome = 'failure'",
        [failureWindowMinutes + 1],
      );
      expect((await setup("wrong-token")).status).toBe(403);
      await pool.query(
        "INSERT INTO auth_audit (action, outcome, ip) SELECT 'setup', 'failure', $1 FROM generate_series(1, $2::int)",
        [peer ?? null, failureLimits.ip - 1],
      );
      expect((await setup(token)).status).toBe(429);
      expect((await blocks()).rows).toEqual([block, block]);
    },
  );

  test("a setup request waiting for the setup lock can proceed when the oldest failure expires", async () => {
    const { app, db, pool } = await freshInstance();
    const token = (await prepareSetup(db, null)) as string;
    const peer = "198.51.100.7";
    await pool.query(
      "INSERT INTO auth_audit (action, outcome, ip) SELECT 'setup', 'failure', $1 FROM generate_series(1, $2::int)",
      [peer, failureLimits.ip - 1],
    );
    const lock = await pool.connect();
    let request: ReturnType<typeof send> | undefined;
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT id FROM setup_token FOR UPDATE");
      request = send(app, "POST", "/api/v1/setup", {
        body: setupBody(token),
        peer,
      });
      const { startedAt } = await vi.waitFor(
        async () => {
          const { rows } = await pool.query<{ startedAt: string }>(
            `SELECT xact_start::text AS "startedAt" FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND query LIKE '%setup_token%for update%'`,
          );
          expect(rows).toHaveLength(1);
          return one(rows);
        },
        { timeout: 2000 },
      );
      await lock.query(
        `INSERT INTO auth_audit (action, outcome, ip, at)
         VALUES ('setup', 'failure', $1, $2::timestamptz
           + (statement_timestamp() - $2::timestamptz) / 2
           - make_interval(mins => $3))`,
        [peer, startedAt, failureWindowMinutes],
      );
      await lock.query("COMMIT");
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
      await request;
    }
    const sent = await request;
    expect(sent.status).toBe(201);
    expect(sent.headers.get("retry-after")).toBeNull();
    expect(
      (
        await pool.query(
          "SELECT outcome FROM auth_audit WHERE action = 'setup' AND outcome <> 'failure'",
        )
      ).rows,
    ).toEqual([{ outcome: "success" }]);
  });

  test("a wrong setup token is recorded in the auth audit without the token", async () => {
    const { app, db, pool } = await freshInstance();
    const token = (await prepareSetup(db, null)) as string;
    const peer = "198.51.100.7";
    const userAgent = "setup-test-client";
    const sent = await send(app, "POST", "/api/v1/setup", {
      body: setupBody("wrong-setup-token"),
      peer,
      headers: { "user-agent": userAgent },
    });
    expect(sent.status).toBe(403);
    const { rows } = await pool.query(
      "SELECT action, outcome, host(ip) AS ip, user_id, detail FROM auth_audit",
    );
    expect(rows).toEqual([
      {
        action: "setup",
        outcome: "failure",
        ip: peer,
        user_id: null,
        detail: {},
      },
    ]);

    const completed = await send(app, "POST", "/api/v1/setup", {
      body: setupBody(token),
      peer: "198.51.100.8",
    });
    expect(completed.status).toBe(201);
    const listed = await send(
      app,
      "GET",
      `/api/v1/audit-entries?type=setup&ip=${peer}`,
      { as: session(completed) },
    );
    expect(listed.status).toBe(200);
    expect(page(AuditEntry).parse(listed.body).data).toEqual([
      {
        id: expect.any(String),
        type: "setup",
        createdAt: expect.any(String),
        actor: null,
        ip: peer,
        metadata: { outcome: "failure" },
        requestInformation: { userAgent },
      },
    ]);
  });

  test("a setup request after setup is refused with 404 without hashing a password", async () => {
    const { app, db } = await freshInstance();
    const token = (await prepareSetup(db, null)) as string;
    expect(
      (await send(app, "POST", "/api/v1/setup", { body: setupBody(token) }))
        .status,
    ).toBe(201);
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const again = await send(app, "POST", "/api/v1/setup", {
      body: setupBody(token),
    });
    expect(again.status).toBe(404);
    expect(again.sessionId).toBeNull();
    expect(hashPassword).not.toHaveBeenCalled();
    expect(await prepareSetup(db, null)).toBeNull();
  });

  test("concurrent setup requests with the right token create one workspace and one session", async () => {
    const { app, db } = await freshInstance();
    const token = (await prepareSetup(db, null)) as string;
    using hashPassword = vi.spyOn(secrets, "hashPassword");
    const results = await Promise.all([
      send(app, "POST", "/api/v1/setup", {
        body: setupBody(token),
        peer: "198.51.100.7",
      }),
      send(app, "POST", "/api/v1/setup", {
        body: setupBody(token),
        peer: "198.51.100.8",
      }),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([201, 404]);
    expect(results.find(({ status }) => status === 201)?.sessionId).toEqual(
      expect.any(String),
    );
    expect(results.find(({ status }) => status === 404)?.sessionId).toBeNull();
    expect(hashPassword).toHaveBeenCalledOnce();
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
