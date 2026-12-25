import { describe, expect, test } from "vitest";
import {
  knownBrowserCookieName,
  knownBrowserLifetimeDays,
  knownBrowsersPerAccount,
} from "../src/auth/known-browsers.ts";
import { prepareSetup } from "../src/auth/setup.ts";
import { issueSignInLink } from "../src/auth/sign-in-link.ts";
import { lockAccountFailureLimit } from "../src/auth/throttle.ts";
import { database, one } from "../src/db/client.ts";
import { pruneExpired } from "../src/events/dispatcher.ts";
import { runAdminCommand } from "./admin-run.ts";
import { appFor, type Sent, send } from "./client.ts";
import { createDatabase, type TestDatabase } from "./database.ts";
import {
  addUser,
  adminId,
  adminPassword,
  invite,
  memberPassword,
  setUpWorkspace,
  turnPasswordSignInOff,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";

function issuedCookie(sent: Sent, userId: string): string | undefined {
  const name = `${knownBrowserCookieName(userId)}=`;
  return sent.headers.getSetCookie().find((cookie) => cookie.startsWith(name));
}

function issuedValue(sent: Sent, userId: string): string {
  const value = issuedCookie(sent, userId)?.split(";")[0]?.split("=")[1];
  if (!value) throw new Error(`No known browser cookie in ${sent.status}`);
  return value;
}

const boundHash = "sha256(convert_to($1 || '.' || password_hash, 'UTF8'))";

async function hashOf(
  { pool }: TestDatabase,
  userId: string,
  value: string,
): Promise<string> {
  const { rows } = await pool.query<{ hash: string }>(
    `SELECT encode(${boundHash}, 'hex') AS hash FROM app_user WHERE actor_id = $2`,
    [value, userId],
  );
  return one(rows).hash;
}

async function storedHashes(
  { pool }: TestDatabase,
  userId: string,
): Promise<string[]> {
  const { rows } = await pool.query<{ hash: string }>(
    "SELECT encode(token_hash, 'hex') AS hash FROM known_browser WHERE user_id = $1 ORDER BY created_at, id",
    [userId],
  );
  return rows.map((row) => row.hash);
}

async function storeBrowsers(
  { pool }: Workspace,
  userId: string,
  count: number,
  expired = false,
): Promise<void> {
  await pool.query(
    `INSERT INTO known_browser (token_hash, user_id, created_at, expires_at)
     SELECT sha256(uuidv7()::text::bytea), $1, now() - make_interval(hours => 1 + n),
       now() + make_interval(days => $3)
     FROM generate_series(1, $2::integer) AS n`,
    [userId, count, expired ? 0 : 1],
  );
}

function passwordSignIn(
  { app }: Workspace,
  email: string,
  password: string,
  cookie?: { userId: string; value: string },
): Promise<Sent> {
  return send(app, "POST", "/api/v1/auth/login", {
    body: { email, password },
    ...(cookie && {
      headers: {
        cookie: `${knownBrowserCookieName(cookie.userId)}=${cookie.value}`,
      },
    }),
  });
}

const miasSignIn = (
  workspace: Workspace,
  cookie?: { userId: string; value: string },
) => passwordSignIn(workspace, "mia@example.com", memberPassword, cookie);

async function signInWithLink(workspace: Workspace, userId: string) {
  const token = await issueSignInLink(database(workspace.pool), userId);
  return send(workspace.app, "POST", `/api/v1/sign-in-links/${token}`);
}

describe("the known browser cookie of a password sign-in", () => {
  test(`is named after the account, holds 32 random bytes, is HttpOnly, Secure and SameSite=Strict, is sent only to the sign-in route, lasts ${knownBrowserLifetimeDays} days, and is stored only as a SHA-256 hash of it and the account's password hash`, async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await miasSignIn(workspace);
    expect(sent.status).toBe(200);
    const [pair, ...attributes] = (issuedCookie(sent, mia.id) ?? "").split(
      "; ",
    );
    expect(pair).toMatch(
      new RegExp(`^resolay_browser_${mia.id}=[A-Za-z0-9_-]{43}$`),
    );
    expect(attributes.sort()).toEqual([
      "HttpOnly",
      `Max-Age=${knownBrowserLifetimeDays * 24 * 60 * 60}`,
      "Path=/api/v1/auth/login",
      "SameSite=Strict",
      "Secure",
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT encode(token_hash, 'hex') AS hash, extract(day FROM expires_at - created_at)::integer AS days, failures, row_to_json(known_browser)::text AS row FROM known_browser WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
      [mia.id],
    );
    const value = issuedValue(sent, mia.id);
    expect(rows).toEqual([
      {
        hash: await hashOf(workspace, mia.id, value),
        days: knownBrowserLifetimeDays,
        failures: 0,
        row: expect.not.stringContaining(value),
      },
    ]);
  });

  test("replaces the cookie that the browser sent, and a cookie of another account deletes no row", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const rootId = await adminId(workspace);
    const [atInvite] = await storedHashes(workspace, mia.id);
    for (const [userId, value] of [
      [mia.id, "sent by the browser"],
      [rootId, "of another account"],
    ]) {
      await workspace.pool.query(
        `INSERT INTO known_browser (token_hash, user_id, expires_at)
         SELECT ${boundHash}, actor_id, now() + interval '1 day' FROM app_user WHERE actor_id = $2`,
        [value, userId],
      );
    }
    const roots = await storedHashes(workspace, rootId);

    const replaced = await miasSignIn(workspace, {
      userId: mia.id,
      value: "sent by the browser",
    });
    const afterReplacing = [
      atInvite,
      await hashOf(workspace, mia.id, issuedValue(replaced, mia.id)),
    ];
    expect(await storedHashes(workspace, mia.id)).toEqual(afterReplacing);

    const added = await miasSignIn(workspace, {
      userId: mia.id,
      value: "of another account",
    });
    expect(await storedHashes(workspace, mia.id)).toEqual([
      ...afterReplacing,
      await hashOf(workspace, mia.id, issuedValue(added, mia.id)),
    ]);
    expect(await storedHashes(workspace, rootId)).toEqual(roots);
  });

  test(`deletes the oldest row at ${knownBrowsersPerAccount} rows, expired rows do not count, and pruning deletes them`, async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    await storeBrowsers(workspace, mia.id, knownBrowsersPerAccount - 1);
    const full = await storedHashes(workspace, mia.id);
    expect(full).toHaveLength(knownBrowsersPerAccount);

    const eleventh = issuedValue(await miasSignIn(workspace), mia.id);
    const afterEleventh = [
      ...full.slice(1),
      await hashOf(workspace, mia.id, eleventh),
    ];
    expect(await storedHashes(workspace, mia.id)).toEqual(afterEleventh);

    await workspace.pool.query(
      "UPDATE known_browser SET expires_at = now() WHERE encode(token_hash, 'hex') = ANY($1)",
      [afterEleventh.slice(0, 2)],
    );
    const twelfth = issuedValue(await miasSignIn(workspace), mia.id);
    expect(await storedHashes(workspace, mia.id)).toEqual([
      ...afterEleventh,
      await hashOf(workspace, mia.id, twelfth),
    ]);

    await pruneExpired(database(workspace.pool));
    expect(await storedHashes(workspace, mia.id)).toEqual([
      ...afterEleventh.slice(2),
      await hashOf(workspace, mia.id, twelfth),
    ]);
  });

  test(`at ${knownBrowsersPerAccount - 1} rows, a password sign-in and a sign-in link of the account at the same time wait for the lock on the account's failure limit and leave ${knownBrowsersPerAccount} rows`, async () => {
    const workspace = await setUpWorkspace();
    const rootId = await adminId(workspace);
    await storeBrowsers(workspace, rootId, knownBrowsersPerAccount - 2);
    const link = await issueSignInLink(database(workspace.pool), rootId);
    const signIns = await database(workspace.pool).transaction(async (tx) => {
      await lockAccountFailureLimit(tx, rootId);
      const waiting = [
        passwordSignIn(workspace, "root@example.com", adminPassword),
        send(workspace.app, "POST", `/api/v1/sign-in-links/${link}`),
      ] as const;
      waiting.forEach(settledBeforeTeardown);
      await untilWaitingOnALock(workspace, {
        waiters: [...waiting],
        atLeast: 2,
      });
      return waiting;
    });
    const [withPassword, withLink] = await Promise.all(signIns);
    expect(withLink.status).toBe(200);
    const stored = await storedHashes(workspace, rootId);
    expect(stored).toHaveLength(knownBrowsersPerAccount);
    expect(stored).toContain(
      await hashOf(workspace, rootId, issuedValue(withPassword, rootId)),
    );
  });
});

describe("the known browser cookie of the other ways to sign in", () => {
  test("is issued by workspace setup", async () => {
    const testDatabase = await createDatabase();
    const sent = await send(appFor(testDatabase), "POST", "/api/v1/setup", {
      body: {
        token: await prepareSetup(database(testDatabase.pool), null),
        workspaceName: "Acme",
        admin: {
          email: "root@example.com",
          handle: "root",
          displayName: "Root",
          password: adminPassword,
        },
      },
    });
    const { id } = sent.body as { id: string };
    expect(await storedHashes(testDatabase, id)).toEqual([
      await hashOf(testDatabase, id, issuedValue(sent, id)),
    ]);
  });

  test("is issued by an invite accepted with a password", async () => {
    const workspace = await setUpWorkspace();
    const token = await invite(workspace, "ada@example.com");
    const sent = await send(
      workspace.app,
      "POST",
      `/api/v1/invite-tokens/${token}/accept`,
      { body: { handle: "ada", displayName: "Ada", password: memberPassword } },
    );
    const { id } = sent.body as { id: string };
    expect(await storedHashes(workspace, id)).toEqual([
      await hashOf(workspace, id, issuedValue(sent, id)),
    ]);
  });

  test(`is issued by a sign-in link beside the older rows while the account has fewer than ${knownBrowsersPerAccount}, expired rows not counted, and not at ${knownBrowsersPerAccount}, where no row is deleted`, async () => {
    const workspace = await setUpWorkspace();
    const rootId = await adminId(workspace);
    const [atSetup] = await storedHashes(workspace, rootId);
    const first = await signInWithLink(workspace, rootId);
    expect(await storedHashes(workspace, rootId)).toEqual([
      atSetup,
      await hashOf(workspace, rootId, issuedValue(first, rootId)),
    ]);

    await storeBrowsers(workspace, rootId, 1, true);
    await storeBrowsers(workspace, rootId, knownBrowsersPerAccount - 3);
    const tenth = await signInWithLink(workspace, rootId);
    const full = await storedHashes(workspace, rootId);
    expect(full).toHaveLength(knownBrowsersPerAccount + 1);
    expect(full).toContain(
      await hashOf(workspace, rootId, issuedValue(tenth, rootId)),
    );

    const refused = await signInWithLink(workspace, rootId);
    expect(refused.status).toBe(200);
    expect(issuedCookie(refused, rootId)).toBeUndefined();
    expect(await storedHashes(workspace, rootId)).toEqual(full);
  });

  test("is not issued for an account without a password", async () => {
    const workspace = await setUpWorkspace();
    const ada = await addUser(workspace, "ada", "admin");
    await workspace.pool.query(
      "UPDATE app_user SET password_hash = NULL WHERE actor_id = $1",
      [ada.id],
    );
    const before = await storedHashes(workspace, ada.id);
    const sent = await signInWithLink(workspace, ada.id);
    expect(sent.status).toBe(200);
    expect(issuedCookie(sent, ada.id)).toBeUndefined();
    expect(await storedHashes(workspace, ada.id)).toEqual(before);
  });
});

describe("the known browsers of an account", () => {
  test("stay, with their cookies, when the person signs out and when password sign-in is turned off", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const before = await storedHashes(workspace, mia.id);
    const signedOut = await send(workspace.app, "POST", "/api/v1/auth/logout", {
      as: mia.credentials,
    });
    expect(signedOut.status).toBe(204);
    expect(issuedCookie(signedOut, mia.id)).toBeUndefined();
    await turnPasswordSignInOff(workspace);
    expect(await storedHashes(workspace, mia.id)).toEqual(before);
  });

  test.each([
    {
      change: "resolay-server admin reset-password",
      apply: (workspace: Workspace) =>
        runAdminCommand(workspace.url, [
          "reset-password",
          "--email",
          "mia@example.com",
        ]),
    },
    {
      change: "deactivation",
      apply: (workspace: Workspace, userId: string) =>
        send(workspace.app, "PATCH", `/api/v1/users/${userId}`, {
          as: workspace.admin,
          body: { deactivated: true },
        }),
    },
  ])(
    "are all deleted by $change, and those of other accounts stay",
    async ({ apply }) => {
      const workspace = await setUpWorkspace();
      const mia = await addUser(workspace, "mia");
      await storeBrowsers(workspace, mia.id, 2);
      await storeBrowsers(workspace, mia.id, 1, true);
      const rootId = await adminId(workspace);
      const roots = await storedHashes(workspace, rootId);
      await apply(workspace, mia.id);
      expect(await storedHashes(workspace, mia.id)).toEqual([]);
      expect(await storedHashes(workspace, rootId)).toEqual(roots);
    },
  );

  test("are locked in the order of their IDs before they are deleted", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const [last, first] = [
      "ffffffff-ffff-7fff-bfff-ffffffffffff",
      "00000000-0000-7000-8000-000000000000",
    ];
    for (const id of [last, first]) {
      await workspace.pool.query(
        "INSERT INTO known_browser (id, token_hash, user_id, expires_at) VALUES ($1::uuid, sha256($1::uuid::text::bytea), $2, now() + interval '1 day')",
        [id, mia.id],
      );
    }
    const gate = await heldTransaction(workspace);
    const lockRow = "SELECT 1 FROM known_browser WHERE id = $1 FOR UPDATE";
    await gate.query(lockRow, [first]);
    const reset = runAdminCommand(workspace.url, [
      "reset-password",
      "--email",
      "mia@example.com",
    ]);
    settledBeforeTeardown(reset);
    await untilWaitingOnALock(workspace, {
      waiters: [reset],
      blockedBy: gate.pid,
    });
    await workspace.pool.query(`${lockRow} NOWAIT`, [last]);
    await gate.end("COMMIT");
    await reset;
    expect(await storedHashes(workspace, mia.id)).toEqual([]);
  });
});
