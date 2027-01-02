import {
  type AdminOAuthClient,
  CreatedAdminOAuthClient,
  RotatedOAuthClientSecret,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { describe, expect, test, vi } from "vitest";
import { audit } from "../src/auth/audit.ts";
import {
  knownBrowserCookieName,
  knownBrowserFailuresInAll,
} from "../src/auth/known-browsers.ts";
import { rotateAdminClientSecret } from "../src/auth/oauth/clients.ts";
import { hashPassword, sha256 } from "../src/auth/secrets.ts";
import {
  enforceFailureLimits,
  failureLimits,
  failureWindowMinutes,
  signInFailureLimit,
  signInFailureWindowMinutes,
} from "../src/auth/throttle.ts";
import { rotateAgentSecret } from "../src/db/agents.ts";
import { database, one, type Transaction } from "../src/db/client.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import { appFor, type Sent, send, sendForm, type TestApp } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  adminId,
  adminPassword,
  memberPassword,
  oauthRefused,
  requestToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { approvedCode, issued, redirectUri } from "./oauth-flow.ts";

const secretChecks = vi.hoisted(() => ({ passwords: 0 }));

vi.mock("../src/auth/secrets.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/auth/secrets.ts")>();
  return {
    ...actual,
    verifyPassword: (...args: Parameters<typeof actual.verifyPassword>) => {
      secretChecks.passwords++;
      return actual.verifyPassword(...args);
    },
  };
});

const slow = { timeout: 120_000 };
const grant = { grant_type: "client_credentials", scope: "read" };
const rootEmail = "root@example.com";
const unknownEmail = "nobody@example.test";
const unknownClientId = "f".repeat(32);
const wrongSecret = "rss_wrong";

const visitor = (n: number) => `2001:db8:${n.toString(16)}::1`;

function signIn(
  app: TestApp,
  email: string,
  password: string,
  options: { peer?: string; headers?: Record<string, string> } = {},
): Promise<Sent> {
  return send(app, "POST", "/api/v1/auth/login", {
    body: { email, password },
    ...options,
  });
}

async function failSignIns(
  app: TestApp,
  attempts: {
    email: string;
    peer: string;
    headers?: Record<string, string>;
  }[],
): Promise<void> {
  for (const { email, ...from } of attempts) {
    expect((await signIn(app, email, "wrong password", from)).status).toBe(401);
  }
}

async function failClientAuths(
  workspace: Workspace,
  attempts: { clientId: string; peer: string }[],
): Promise<void> {
  for (const { clientId, peer } of attempts) {
    oauthRefused(
      await requestToken(
        workspace,
        { clientId, clientSecret: wrongSecret },
        grant,
        peer,
      ),
      401,
      "invalid_client",
    );
  }
}

async function recordFailures(
  { pool }: Pick<Workspace, "pool">,
  action: "login" | "clientAuth",
  count: number,
  row: (n: number) => { ip: string; detail: Record<string, string> },
) {
  await pool.query(
    `INSERT INTO auth_audit (action, outcome, ip, detail)
     SELECT $1, 'failure', ip, detail
     FROM jsonb_to_recordset($2::jsonb) AS failed(ip inet, detail jsonb)`,
    [action, JSON.stringify(spread(count, row))],
  );
}

async function workspaceAtOneInstant(): Promise<Workspace> {
  const workspace = await setUpWorkspace();
  const instant = new Date();
  return { ...workspace, app: appFor(workspace, { now: () => instant }) };
}

const countdown = "retry-after";

function answerButTheCountdown(sent: Sent) {
  return {
    status: sent.status,
    headers: [...sent.headers].filter(([name]) => name !== countdown),
    body: sent.body,
  };
}

function expectRetryAfterWithinAMinuteBefore(sent: Sent, seconds: number) {
  const retryAfter = Number(sent.headers.get(countdown));
  expect(Number.isInteger(retryAfter)).toBe(true);
  expect(retryAfter).toBeLessThanOrEqual(seconds);
  expect(retryAfter).toBeGreaterThan(seconds - 60);
}

const fiveMinutesIntoTheWindow = (failureWindowMinutes - 5) * 60;
const fiveMinutesIntoTheSignInWindow = (signInFailureWindowMinutes - 5) * 60;

async function ageFailures(workspace: Workspace, minutes: number) {
  await workspace.pool.query(
    "UPDATE auth_audit SET at = now() - make_interval(mins => $1) WHERE outcome = 'failure'",
    [minutes],
  );
}

async function blockRows(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    "SELECT action, user_id, host(ip) AS ip, detail FROM auth_audit WHERE outcome = 'denied' ORDER BY at",
  );
  return rows;
}

function spread<T>(count: number, entry: (n: number) => T): T[] {
  return Array.from({ length: count }, (_, n) => entry(n));
}

describe("password sign-in failure limits", () => {
  test("a failure that expires inside an open transaction leaves the current window", async () => {
    const { pool } = await setUpWorkspace();
    const attempt = { action: "login", detail: { email: rootEmail } } as const;
    const client = { ip: null, userAgent: null };
    await database(pool).transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO auth_audit (action, outcome, detail)
        SELECT 'login', 'failure', ${JSON.stringify(attempt.detail)}::jsonb
        FROM generate_series(1, ${signInFailureLimit}::int)
      `);
      expect(await enforceFailureLimits(tx, attempt, client)).toBeGreaterThan(
        0,
      );
      await tx.execute(sql`
        UPDATE auth_audit
        SET at = transaction_timestamp() - make_interval(mins => ${signInFailureWindowMinutes})
          + (clock_timestamp() - transaction_timestamp()) / 2
        WHERE action = 'login' AND outcome = 'failure'
      `);
      expect(await enforceFailureLimits(tx, attempt, client)).toBeNull();
    });
  });

  test("a failure recorded after its transaction starts counts in the next sign-in window", async () => {
    const { pool } = await setUpWorkspace();
    const db = database(pool);
    const attempt = { action: "login", detail: { email: rootEmail } } as const;
    const client = { ip: "192.0.2.27", userAgent: null };
    const nextCheckAt = await db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ at: string }>(sql`
        SELECT (clock_timestamp() + make_interval(mins => ${signInFailureWindowMinutes}))::text AS at
      `);
      await tx.execute(sql`
        INSERT INTO auth_audit (at, action, outcome, ip, detail)
        SELECT clock_timestamp(), 'login', 'failure', ${client.ip}::inet, ${JSON.stringify(attempt.detail)}::jsonb
        FROM generate_series(1, ${signInFailureLimit - 1}::int)
      `);
      expect(await enforceFailureLimits(tx, attempt, client)).toBeNull();
      await audit(tx, {
        ...attempt,
        outcome: "failure",
        client,
        detail: { ...attempt.detail, reason: "password" },
      });
      return one(rows).at;
    });

    await db.transaction(async (tx) => {
      await tx.execute(sql`
        CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz
        LANGUAGE sql AS $$ SELECT current_setting('test.failure_limit_clock')::timestamptz $$
      `);
      await tx.execute(sql`SET LOCAL search_path TO public, pg_catalog`);
      await tx.execute(sql`
        SELECT set_config('test.failure_limit_clock', ${nextCheckAt}, true)
      `);
      expect(await enforceFailureLimits(tx, attempt, client)).toBeGreaterThan(
        0,
      );
    });
  });

  test("a refused break-glass sign-in link stays audited without counting toward the password address limit", async () => {
    const { app, pool } = await setUpWorkspace();
    const peer = "192.0.2.27";
    await pool.query(
      `INSERT INTO auth_audit (action, outcome, ip, detail)
       SELECT 'login', 'failure', $1, jsonb_build_object('email', 'member-' || n || '@example.test')
       FROM generate_series(1, $2::int) AS n`,
      [peer, failureLimits.ip - 1],
    );
    const refused = await send(
      app,
      "POST",
      `/api/v1/sign-in-links/${"a".repeat(43)}`,
      { peer },
    );
    expect(refused.status).toBe(404);
    const { rows } = await pool.query(
      "SELECT outcome, host(ip) AS ip FROM auth_audit WHERE action = 'login' AND detail->>'via' = 'sign-in-link'",
    );
    expect(rows).toEqual([{ outcome: "failure", ip: peer }]);

    expect((await signIn(app, rootEmail, adminPassword, { peer })).status).toBe(
      200,
    );
    expect(
      (await signIn(app, rootEmail, "wrong password", { peer })).status,
    ).toBe(401);
    expect((await signIn(app, rootEmail, adminPassword, { peer })).status).toBe(
      429,
    );
  });

  test(
    `after ${signInFailureLimit} failures for one email from any mix of addresses, the next attempt is refused with the same 429 whether or not the account exists, and the right password is not checked`,
    slow,
    async () => {
      const workspace = await workspaceAtOneInstant();
      for (const [email, offset] of [
        [rootEmail, 0],
        [unknownEmail, 1000],
      ] as const) {
        await failSignIns(
          workspace.app,
          spread(signInFailureLimit, (n) => ({
            email,
            peer: visitor(offset + n),
          })),
        );
      }
      await ageFailures(workspace, 5);
      const checksBefore = secretChecks.passwords;
      const existing = await signIn(workspace.app, rootEmail, adminPassword, {
        peer: visitor(2000),
      });
      const unknown = await signIn(workspace.app, unknownEmail, adminPassword, {
        peer: visitor(2001),
      });
      expect(secretChecks.passwords).toBe(checksBefore);
      expect(existing.status).toBe(429);
      expect(existing.body).toMatchObject({ title: expect.any(String) });
      expectRetryAfterWithinAMinuteBefore(
        existing,
        fiveMinutesIntoTheSignInWindow,
      );
      expectRetryAfterWithinAMinuteBefore(
        unknown,
        fiveMinutesIntoTheSignInWindow,
      );
      expect(answerButTheCountdown(existing)).toEqual(
        answerButTheCountdown(unknown),
      );
    },
  );

  test(
    `after ${failureLimits.ip} failures across many emails from one address, that address is refused while another address signs in`,
    slow,
    async () => {
      const workspace = await setUpWorkspace();
      const spraying = visitor(1);
      await failSignIns(
        workspace.app,
        spread(failureLimits.ip, (n) => ({
          email: `person${n}@example.test`,
          peer: spraying,
        })),
      );
      const blocked = await signIn(workspace.app, rootEmail, adminPassword, {
        peer: spraying,
      });
      expect(blocked.status).toBe(429);
      const elsewhere = await signIn(workspace.app, rootEmail, adminPassword, {
        peer: visitor(2),
      });
      expect(elsewhere.status).toBe(200);
    },
  );

  test(
    "a block ends once the failures behind it are older than the window",
    slow,
    async () => {
      const workspace = await setUpWorkspace();
      await failSignIns(
        workspace.app,
        spread(signInFailureLimit, (n) => ({
          email: rootEmail,
          peer: visitor(n),
        })),
      );
      const blocked = await signIn(workspace.app, rootEmail, adminPassword, {
        peer: visitor(500),
      });
      expect(blocked.status).toBe(429);
      await ageFailures(workspace, signInFailureWindowMinutes + 1);
      const signedIn = await signIn(workspace.app, rootEmail, adminPassword, {
        peer: visitor(500),
      });
      expect(signedIn.status).toBe(200);
    },
  );

  test("the refusals of one block write one denied audit row per limit that fired, with the submitted email and no account", async () => {
    const workspace = await setUpWorkspace();
    const peer = visitor(1);
    await recordFailures(workspace, "login", signInFailureLimit - 1, () => ({
      ip: peer,
      detail: { email: rootEmail },
    }));
    await failSignIns(workspace.app, [{ email: rootEmail, peer }]);
    for (let refused = 0; refused < 5; refused++) {
      const sent = await signIn(workspace.app, rootEmail, adminPassword, {
        peer,
      });
      expect(sent.status).toBe(429);
    }
    expect(await blockRows(workspace)).toEqual([
      {
        action: "login",
        user_id: null,
        ip: peer,
        detail: {
          email: rootEmail,
          reason: "too-many-attempts",
          limit: "account",
        },
      },
    ]);
  });
});

describe("a browser that holds the known browser cookie of the account", () => {
  function knownCookie(sent: Sent, userId: string): { cookie: string } {
    const name = `${knownBrowserCookieName(userId)}=`;
    const issued = sent.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(name));
    if (!issued) throw new Error(`No known browser cookie in ${sent.status}`);
    return { cookie: issued.split(";")[0] ?? "" };
  }

  async function workspaceWithAKnownBrowser() {
    const workspace = await workspaceAtOneInstant();
    const rootId = await adminId(workspace);
    const signedIn = await signIn(workspace.app, rootEmail, adminPassword);
    const { rows } = await workspace.pool.query<{ id: string }>(
      "SELECT id FROM known_browser WHERE user_id = $1 ORDER BY id DESC LIMIT 1",
      [rootId],
    );
    return {
      workspace,
      rootId,
      known: knownCookie(signedIn, rootId),
      browser: one(rows).id,
    };
  }

  const peer = visitor(1);

  async function failFromThePeerAsOthers(workspace: Workspace, count: number) {
    await workspace.pool.query(
      `INSERT INTO auth_audit (action, outcome, ip, detail)
       SELECT 'login', 'failure', $1, jsonb_build_object('email', 'member-' || n || '@example.test')
       FROM generate_series(1, $2::int) AS n`,
      [peer, count],
    );
  }

  async function loginRows(workspace: Workspace) {
    const { rows } = await workspace.pool.query(
      "SELECT outcome, detail FROM auth_audit WHERE action = 'login' AND outcome <> 'success' ORDER BY id",
    );
    return rows;
  }

  test(
    `still signs in after ${signInFailureLimit} failures for its email and ${failureLimits.ip} from its address in other browsers, which refuse the same request without the cookie`,
    slow,
    async () => {
      const { workspace, known } = await workspaceWithAKnownBrowser();
      await failSignIns(
        workspace.app,
        spread(signInFailureLimit, () => ({ email: rootEmail, peer })),
      );
      await failFromThePeerAsOthers(workspace, failureLimits.ip);
      const withoutIt = await signIn(workspace.app, rootEmail, adminPassword, {
        peer,
      });
      expect(withoutIt.status).toBe(429);
      const checksBefore = secretChecks.passwords;
      const withIt = await signIn(workspace.app, rootEmail, adminPassword, {
        peer,
        headers: known,
      });
      expect(withIt.status).toBe(200);
      expect(secretChecks.passwords).toBe(checksBefore + 1);
    },
  );

  test(
    `is refused after ${signInFailureLimit} failures of its own within ${signInFailureWindowMinutes} minutes, which count neither for the email nor for the address`,
    slow,
    async () => {
      const { workspace, known, browser } = await workspaceWithAKnownBrowser();
      await failFromThePeerAsOthers(workspace, failureLimits.ip - 1);
      await failSignIns(
        workspace.app,
        spread(signInFailureLimit, () => ({
          email: rootEmail,
          peer,
          headers: known,
        })),
      );
      const checksBefore = secretChecks.passwords;
      const blocked = await signIn(workspace.app, rootEmail, adminPassword, {
        peer,
        headers: known,
      });
      expect(blocked.status).toBe(429);
      expect(secretChecks.passwords).toBe(checksBefore);
      expectRetryAfterWithinAMinuteBefore(
        blocked,
        signInFailureWindowMinutes * 60,
      );
      expect(await blockRows(workspace)).toEqual([
        {
          action: "login",
          user_id: null,
          ip: peer,
          detail: {
            email: rootEmail,
            browser,
            reason: "too-many-attempts",
            limit: "browser",
          },
        },
      ]);
      const withoutIt = await signIn(workspace.app, rootEmail, adminPassword, {
        peer,
      });
      expect(withoutIt.status).toBe(200);
      await ageFailures(workspace, signInFailureWindowMinutes + 1);
      const afterTheWindow = await signIn(
        workspace.app,
        rootEmail,
        adminPassword,
        { peer, headers: known },
      );
      expect(afterTheWindow.status).toBe(200);
    },
  );

  test(
    "an email without an account, a cookie of another account and a made-up cookie get the same answers as a sign-in without a cookie, below the limit and past it, and count for the email",
    slow,
    async () => {
      const { workspace, rootId, known } = await workspaceWithAKnownBrowser();
      const mia = await addUser(workspace, "mia");
      const mias = knownCookie(
        await signIn(workspace.app, "mia@example.com", memberPassword),
        mia.id,
      );
      const rootsName = knownBrowserCookieName(rootId);
      const attempts = [
        { email: rootEmail },
        { email: rootEmail, headers: mias },
        {
          email: rootEmail,
          headers: { cookie: `${rootsName}=${mias.cookie.split("=")[1]}` },
        },
        {
          email: rootEmail,
          headers: { cookie: `${rootsName}=${"a".repeat(43)}` },
        },
        { email: unknownEmail, headers: known },
      ];
      const answers = async (password: string, firstVisitor: number) => {
        const sent = [];
        for (const [n, { email, ...cookie }] of attempts.entries()) {
          sent.push(
            await signIn(workspace.app, email, password, {
              peer: visitor(firstVisitor + n),
              ...cookie,
            }),
          );
        }
        return sent.map(answerButTheCountdown);
      };

      const [wrong, ...otherWrong] = await answers("wrong password", 1000);
      expect(wrong?.status).toBe(401);
      for (const other of otherWrong) expect(other).toEqual(wrong);
      expect(await loginRows(workspace)).toEqual(
        attempts.map(({ email }) => ({
          outcome: "failure",
          detail: { email },
        })),
      );

      for (const [email, failed] of [
        [rootEmail, attempts.length - 1],
        [unknownEmail, 1],
      ] as const) {
        await failSignIns(
          workspace.app,
          spread(signInFailureLimit - failed, (n) => ({
            email,
            peer: visitor(2000 + n),
          })),
        );
      }
      await ageFailures(workspace, 5);
      const checksBefore = secretChecks.passwords;
      const [refused, ...otherRefused] = await answers(adminPassword, 3000);
      expect(secretChecks.passwords).toBe(checksBefore);
      expect(refused?.status).toBe(429);
      for (const other of otherRefused) expect(other).toEqual(refused);
    },
  );

  test(`counts each of its failures in its row, which is deleted at ${knownBrowserFailuresInAll}, and then counts as any other browser`, async () => {
    const { workspace, known, browser } = await workspaceWithAKnownBrowser();
    const failures = async () =>
      (
        await workspace.pool.query(
          "SELECT failures FROM known_browser WHERE id = $1",
          [browser],
        )
      ).rows;
    const failOnce = () =>
      failSignIns(workspace.app, [{ email: rootEmail, peer, headers: known }]);
    await failOnce();
    expect(await failures()).toEqual([{ failures: 1 }]);
    await workspace.pool.query(
      "UPDATE known_browser SET failures = $1 WHERE id = $2",
      [knownBrowserFailuresInAll - 1, browser],
    );
    await failOnce();
    expect(await failures()).toEqual([]);
    await failOnce();
    expect(await loginRows(workspace)).toEqual([
      { outcome: "failure", detail: { email: rootEmail, browser } },
      { outcome: "failure", detail: { email: rootEmail, browser } },
      { outcome: "failure", detail: { email: rootEmail } },
    ]);
  });

  test(`a parallel burst of wrong passwords with one cookie records at most ${signInFailureLimit} failures and blocks the rest`, async () => {
    const { workspace, known, browser } = await workspaceWithAKnownBrowser();
    const burst = await Promise.all(
      spread(signInFailureLimit + 6, () =>
        signIn(workspace.app, rootEmail, "wrong password", { headers: known }),
      ),
    );
    const statuses = burst.map((sent) => sent.status).sort();
    expect(statuses).toEqual([
      ...spread(signInFailureLimit, () => 401),
      ...spread(6, () => 429),
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT failures FROM known_browser WHERE id = $1",
      [browser],
    );
    expect(rows).toEqual([{ failures: signInFailureLimit }]);
  });

  test(
    "is known while the email is refused, and counts as any other browser once the password of the account has changed, also while its row is still stored",
    slow,
    async () => {
      const { workspace, rootId, known, browser } =
        await workspaceWithAKnownBrowser();
      await failSignIns(workspace.app, [
        ...spread(signInFailureLimit, () => ({ email: rootEmail, peer })),
        { email: rootEmail, peer, headers: known },
      ]);
      const newPassword = "a new password for root";
      await workspace.pool.query(
        "UPDATE app_user SET password_hash = $1 WHERE actor_id = $2",
        [await hashPassword(newPassword), rootId],
      );
      const sent = await signIn(workspace.app, rootEmail, newPassword, {
        peer,
        headers: known,
      });
      expect(sent.status).toBe(429);
      const { rows } = await workspace.pool.query(
        "SELECT failures FROM known_browser WHERE id = $1",
        [browser],
      );
      expect(rows).toEqual([{ failures: 1 }]);
    },
  );

  test("counts as any other browser once the time of its cookie is over", async () => {
    const { workspace, known, browser } = await workspaceWithAKnownBrowser();
    await workspace.pool.query(
      "UPDATE known_browser SET expires_at = now() WHERE id = $1",
      [browser],
    );
    await failSignIns(
      workspace.app,
      spread(signInFailureLimit, () => ({ email: rootEmail, peer })),
    );
    const sent = await signIn(workspace.app, rootEmail, adminPassword, {
      peer,
      headers: known,
    });
    expect(sent.status).toBe(429);
  });
});

describe("token endpoint failure limits", () => {
  test(
    `after ${failureLimits.account} failures for one client ID from any mix of addresses, the next wrong secret is refused with the same 429 whether or not the client exists`,
    slow,
    async () => {
      const workspace = await workspaceAtOneInstant();
      const coder = await addAgent(workspace, "coder");
      for (const [clientId, offset] of [
        [coder.clientId, 0],
        [unknownClientId, 1000],
      ] as const) {
        await failClientAuths(
          workspace,
          spread(failureLimits.account, (n) => ({
            clientId,
            peer: visitor(offset + n),
          })),
        );
      }
      await ageFailures(workspace, 5);
      const existing = await requestToken(
        workspace,
        { clientId: coder.clientId, clientSecret: wrongSecret },
        grant,
        visitor(2000),
      );
      const unknown = await requestToken(
        workspace,
        { clientId: unknownClientId, clientSecret: coder.clientSecret },
        grant,
        visitor(2001),
      );
      expect([existing.status, existing.body]).toEqual([
        429,
        {
          error: "invalid_client",
          error_description: "Too many failed attempts",
        },
      ]);
      expectRetryAfterWithinAMinuteBefore(existing, fiveMinutesIntoTheWindow);
      expectRetryAfterWithinAMinuteBefore(unknown, fiveMinutesIntoTheWindow);
      expect(answerButTheCountdown(existing)).toEqual(
        answerButTheCountdown(unknown),
      );
    },
  );

  test(
    `after ${failureLimits.ip} failures across many client IDs from one address, a wrong secret from that address gets 429 while one from another address gets 401`,
    slow,
    async () => {
      const workspace = await setUpWorkspace();
      const coder = await addAgent(workspace, "coder");
      const spraying = visitor(1);
      await failClientAuths(
        workspace,
        spread(failureLimits.ip, (n) => ({
          clientId: n.toString(16).padStart(32, "0"),
          peer: spraying,
        })),
      );
      const wrong = { clientId: coder.clientId, clientSecret: wrongSecret };
      expect(
        (await requestToken(workspace, wrong, grant, spraying)).status,
      ).toBe(429);
      expect(
        (await requestToken(workspace, wrong, grant, visitor(2))).status,
      ).toBe(401);
    },
  );

  test("denied rows neither extend a block nor multiply: 5 refusals write one row, and the block ends with its failures", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const wrong = { clientId: coder.clientId, clientSecret: wrongSecret };
    await recordFailures(
      workspace,
      "clientAuth",
      failureLimits.account - 1,
      (n) => ({
        ip: visitor(n),
        detail: { clientId: coder.clientId },
      }),
    );
    await failClientAuths(workspace, [
      { clientId: coder.clientId, peer: visitor(600) },
    ]);
    for (let refused = 0; refused < 5; refused++) {
      const sent = await requestToken(workspace, wrong, grant, visitor(500));
      expect(sent.status).toBe(429);
    }
    expect(await blockRows(workspace)).toEqual([
      {
        action: "clientAuth",
        user_id: null,
        ip: visitor(500),
        detail: {
          clientId: coder.clientId,
          reason: "too-many-attempts",
          limit: "account",
        },
      },
    ]);
    await ageFailures(workspace, failureWindowMinutes + 1);
    expect(
      (await requestToken(workspace, wrong, grant, visitor(500))).status,
    ).toBe(401);
  });
});

type TokenEndpointClient = {
  clientId: string;
  clientSecret: string | null;
  requestToken: (secret: string | null, peer?: string) => Promise<Sent>;
  revoke: (
    token: string,
    secret: string | null,
    peer?: string,
  ) => Promise<Sent>;
  tokenWorks: (token: string) => Promise<boolean>;
  rotateSecret: (tx: Transaction) => Promise<{ clientSecret: string }>;
};

function tokenEndpointClient(
  { app }: Workspace,
  tokenFields: Record<string, string>,
  client: Omit<TokenEndpointClient, "requestToken" | "revoke">,
): TokenEndpointClient {
  const sendAs = (
    path: string,
    fields: Record<string, string>,
    secret: string | null,
    peer?: string,
  ) =>
    sendForm(
      app,
      path,
      {
        ...fields,
        client_id: client.clientId,
        ...(secret === null ? {} : { client_secret: secret }),
      },
      {},
      peer,
    );
  return {
    ...client,
    requestToken: (secret, peer) =>
      sendAs("/oauth/token", tokenFields, secret, peer),
    revoke: (token, secret, peer) =>
      sendAs("/oauth/revoke", { token }, secret, peer),
  };
}

async function agentClient(workspace: Workspace) {
  const { id, clientId, clientSecret } = await addAgent(workspace, "coder");
  return tokenEndpointClient(workspace, grant, {
    clientId,
    clientSecret,
    tokenWorks: async (secret) =>
      (
        await send(workspace.app, "GET", "/api/v1/me", {
          as: { kind: "token", secret },
        })
      ).status === 200,
    rotateSecret: (tx) => rotateAgentSecret(tx, id),
  });
}

const mcpClient =
  (tokenEndpointAuthMethod: AdminOAuthClient["tokenEndpointAuthMethod"]) =>
  async (workspace: Workspace) => {
    const { app, admin, pool } = workspace;
    const { id, createdBy, clientSecret } = CreatedAdminOAuthClient.parse(
      (
        await send(app, "POST", "/api/v1/admin/oauth-clients", {
          as: admin,
          body: {
            name: "Test client",
            redirectUris: [redirectUri],
            tokenEndpointAuthMethod,
          },
        })
      ).body,
    );
    const { code, verifier } = await approvedCode(app, admin, id);
    return tokenEndpointClient(
      workspace,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      },
      {
        clientId: id,
        clientSecret,
        tokenWorks: async (token) => {
          const { rowCount } = await pool.query(
            "SELECT 1 FROM api_token WHERE hash = $1",
            [sha256(token)],
          );
          return rowCount === 1;
        },
        rotateSecret: async (tx) =>
          RotatedOAuthClientSecret.parse(
            await rotateAdminClientSecret(tx, id, {
              userId: createdBy.id,
              client: { ip: null, userAgent: null },
            }),
          ),
      },
    );
  };

const clientsWithASecret = [
  { kind: "an agent", connect: agentClient, rotationKeepsTokens: false },
  {
    kind: "an MCP client with a secret",
    connect: mcpClient("client_secret_post"),
    rotationKeepsTokens: true,
  },
];

async function recordedClientAuths({ pool }: Workspace) {
  const { rows } = await pool.query(
    "SELECT outcome, detail FROM auth_audit WHERE action = 'clientAuth' ORDER BY id",
  );
  return rows;
}

describe.each([
  ...clientsWithASecret,
  { kind: "an MCP client without a secret", connect: mcpClient("none") },
])(
  "the failure limits and the right identification of $kind",
  ({ connect }) => {
    test.each([
      { limit: "account-ip", failedAs: "own", failedFrom: "own" },
      { limit: "account", failedAs: "own", failedFrom: "another" },
      { limit: "ip", failedAs: "another", failedFrom: "own" },
    ] as const)(
      "past the $limit limit, /oauth/token and /oauth/revoke still serve it, and a wrong secret gets 429 and one audit entry",
      slow,
      async ({ limit, failedAs, failedFrom }) => {
        const workspace = await setUpWorkspace();
        const client = await connect(workspace);
        const peer = visitor(1);
        await workspace.pool.query(
          `INSERT INTO auth_audit (action, outcome, ip, detail)
         SELECT 'clientAuth', 'failure', $1, jsonb_build_object('clientId', $2::text)
         FROM generate_series(1, $3::int)`,
          [
            failedFrom === "own" ? peer : visitor(2),
            failedAs === "own" ? client.clientId : unknownClientId,
            failureLimits[limit],
          ],
        );
        oauthRefused(
          await client.requestToken(wrongSecret, peer),
          429,
          "invalid_client",
        );
        const { access_token: token } = issued(
          await client.requestToken(client.clientSecret, peer),
        );
        expect(await client.tokenWorks(token)).toBe(true);
        oauthRefused(
          await client.revoke(token, wrongSecret, peer),
          429,
          "invalid_client",
        );
        expect(await client.tokenWorks(token)).toBe(true);
        expect(
          (await client.revoke(token, client.clientSecret, peer)).status,
        ).toBe(200);
        expect(await client.tokenWorks(token)).toBe(false);
        expect(
          (await recordedClientAuths(workspace)).slice(failureLimits[limit]),
        ).toEqual([
          {
            outcome: "denied",
            detail: {
              clientId: client.clientId,
              reason: "too-many-attempts",
              limit,
            },
          },
        ]);
      },
    );
  },
);

describe.each(clientsWithASecret)(
  "a request that presents the secret of $kind while it is rotated",
  ({ connect, rotationKeepsTokens }) => {
    async function refusedDuringRotation(
      workspace: Workspace,
      client: TokenEndpointClient,
      request: () => Promise<Sent>,
    ): Promise<string> {
      let rotated = "";
      oauthRefused(
        await requestDuringChange(workspace, {
          lock: async (tx) => {
            rotated = (await client.rotateSecret(tx)).clientSecret;
          },
          request,
        }),
        401,
        "invalid_client",
      );
      expect(await recordedClientAuths(workspace)).toEqual([
        { outcome: "failure", detail: { clientId: client.clientId } },
      ]);
      return rotated;
    }

    test("/oauth/token answers 401, counts one failure and leaves the grant to the new secret", async () => {
      const workspace = await setUpWorkspace();
      const client = await connect(workspace);
      const rotated = await refusedDuringRotation(workspace, client, () =>
        client.requestToken(client.clientSecret),
      );
      issued(await client.requestToken(rotated));
    });

    test("/oauth/revoke answers 401, counts one failure and revokes nothing itself", async () => {
      const workspace = await setUpWorkspace();
      const client = await connect(workspace);
      const { access_token: token } = issued(
        await client.requestToken(client.clientSecret),
      );
      await refusedDuringRotation(workspace, client, () =>
        client.revoke(token, client.clientSecret),
      );
      expect(await client.tokenWorks(token)).toBe(rotationKeepsTokens);
    });
  },
);

describe("failure limits and the client address", () => {
  const proxy = "192.0.2.1";

  async function behindProxy() {
    const workspace = await setUpWorkspace();
    const app = appFor(workspace, {
      trustedProxies: parseTrustedProxies(proxy),
    });
    return { workspace, app };
  }

  const via = (address: string) => ({
    peer: proxy,
    headers: { "x-forwarded-for": address },
  });

  const rootSignInVia = async (app: TestApp, address: string) =>
    (await signIn(app, rootEmail, adminPassword, via(address))).status;

  const inOne64 = (n: number) => `2001:db8:0:64:${n.toString(16)}::${n + 1}`;
  const inAnother64 = "2001:db8:0:65::1";

  test(`failures from ${failureLimits.ip} different addresses in one IPv6 /64 across many emails reach the ip limit, and an address in a different /64 still signs in`, async () => {
    const { workspace, app } = await behindProxy();
    await recordFailures(workspace, "login", failureLimits.ip - 1, (n) => ({
      ip: inOne64(n),
      detail: { email: `person${n}@example.test` },
    }));
    await failSignIns(app, [{ email: unknownEmail, ...via(inOne64(999)) }]);
    expect(await rootSignInVia(app, inOne64(500))).toBe(429);
    expect(await rootSignInVia(app, inAnother64)).toBe(200);
  });

  test("an IPv4-mapped IPv6 address is counted with its IPv4 address, not with other mapped addresses", async () => {
    const { workspace, app } = await behindProxy();
    await recordFailures(workspace, "login", failureLimits.ip - 2, (n) => ({
      ip: n % 2 === 0 ? "198.51.100.7" : "::ffff:198.51.100.7",
      detail: { email: `person${n}@example.test` },
    }));
    await failSignIns(app, [
      { email: unknownEmail, ...via("198.51.100.7") },
      { email: unknownEmail, ...via("::ffff:198.51.100.7") },
    ]);
    expect(await rootSignInVia(app, "198.51.100.7")).toBe(429);
    expect(await rootSignInVia(app, "::ffff:198.51.100.7")).toBe(429);
    expect(await rootSignInVia(app, "::ffff:198.51.100.8")).toBe(200);
  });

  test(
    `client authentication failures from ${failureLimits["account-ip"]} different addresses in one IPv6 /64 reach the account-ip limit: a wrong secret from another address in that /64 gets 429, and one from a different /64 gets 401`,
    slow,
    async () => {
      const { workspace, app } = await behindProxy();
      const coder = await addAgent(workspace, "coder");
      const wrongSecretVia = (address: string) =>
        requestToken(
          { app },
          { clientId: coder.clientId, clientSecret: wrongSecret },
          grant,
          proxy,
          { "x-forwarded-for": address },
        );
      for (let n = 0; n < failureLimits["account-ip"]; n++) {
        oauthRefused(await wrongSecretVia(inOne64(n)), 401, "invalid_client");
      }
      expect((await wrongSecretVia(inOne64(500))).status).toBe(429);
      expect((await wrongSecretVia(inAnother64)).status).toBe(401);
    },
  );

  test("behind a trusted proxy, visitors with different X-Forwarded-For addresses are counted separately, even neighbouring IPv4 addresses", async () => {
    const { workspace, app } = await behindProxy();
    await recordFailures(workspace, "login", failureLimits.ip - 1, (n) => ({
      ip: "203.0.113.10",
      detail: { email: `person${n}@example.test` },
    }));
    await failSignIns(app, [{ email: unknownEmail, ...via("203.0.113.10") }]);
    expect(await rootSignInVia(app, "203.0.113.10")).toBe(429);
    expect(await rootSignInVia(app, "203.0.113.11")).toBe(200);
  });

  test("from an untrusted peer a forged X-Forwarded-For is ignored and the peer address is counted", async () => {
    const { workspace, app } = await behindProxy();
    const peer = "198.51.100.7";
    await recordFailures(workspace, "login", failureLimits.ip - 1, (n) => ({
      ip: peer,
      detail: { email: `person${n}@example.test` },
    }));
    await failSignIns(app, [
      {
        email: unknownEmail,
        peer,
        headers: { "x-forwarded-for": "203.0.113.1" },
      },
    ]);
    const blocked = await signIn(app, rootEmail, adminPassword, {
      peer,
      headers: { "x-forwarded-for": "203.0.113.200" },
    });
    expect(blocked.status).toBe(429);
  });
});

test("sign-in failures and client authentication failures from one address count in separate buckets", async () => {
  const workspace = await setUpWorkspace();
  const coder = await addAgent(workspace, "coder");
  const wrong = { clientId: coder.clientId, clientSecret: wrongSecret };
  const shared = visitor(1);
  await recordFailures(workspace, "clientAuth", failureLimits.ip - 1, (n) => ({
    ip: shared,
    detail: { clientId: n.toString(16).padStart(32, "0") },
  }));
  await failClientAuths(workspace, [
    { clientId: coder.clientId, peer: shared },
  ]);
  expect((await requestToken(workspace, wrong, grant, shared)).status).toBe(
    429,
  );
  expect(
    (await signIn(workspace.app, rootEmail, adminPassword, { peer: shared }))
      .status,
  ).toBe(200);
  await failSignIns(
    workspace.app,
    spread(signInFailureLimit, () => ({
      email: rootEmail,
      peer: visitor(2),
    })),
  );
  expect(
    (
      await signIn(workspace.app, rootEmail, adminPassword, {
        peer: visitor(2),
      })
    ).status,
  ).toBe(429);
  expect((await requestToken(workspace, wrong, grant, visitor(2))).status).toBe(
    401,
  );
});

describe("failure limits beside the request rate limit", () => {
  const requestsLeftAfterTheBlock = String(
    600 - failureLimits["account-ip"] - 1,
  );

  test(
    `the ${signInFailureLimit + 1}th failed sign-in for one email answers 429 too-many-attempts, not rate-limited, says how many minutes to wait and that a browser which signed in before still works, and is counted as one of the address's 600 requests an hour`,
    slow,
    async () => {
      const workspace = await workspaceAtOneInstant();
      const peer = visitor(1);
      await failSignIns(
        workspace.app,
        spread(signInFailureLimit, () => ({ email: rootEmail, peer })),
      );
      const blocked = await signIn(workspace.app, rootEmail, adminPassword, {
        peer,
      });
      const tooManyAttempts = (wait: string) => ({
        type: "urn:resolay:problem:too-many-attempts",
        title: "Too many attempts in a short time",
        status: 429,
        detail: `Too many failed sign-ins. Try again in ${wait}. If you have signed in to this account in another browser, you can still sign in there.`,
      });
      expect([blocked.status, blocked.body]).toEqual([
        429,
        tooManyAttempts(`${signInFailureWindowMinutes} minutes`),
      ]);
      expect(blocked.headers.get("x-ratelimit-requests-remaining")).toBe(
        String(600 - signInFailureLimit - 1),
      );
      await ageFailures(workspace, signInFailureWindowMinutes - 1);
      const nearTheEnd = await signIn(workspace.app, rootEmail, adminPassword, {
        peer,
      });
      expect(nearTheEnd.body).toEqual(tooManyAttempts("1 minute"));
    },
  );

  test(
    `the ${failureLimits["account-ip"] + 1}th failed client authentication for one client ID from one address answers 429 invalid_client "Too many failed attempts", not "Rate limited", and is counted as one of the address's 600 requests an hour`,
    slow,
    async () => {
      const workspace = await workspaceAtOneInstant();
      const coder = await addAgent(workspace, "coder");
      const peer = visitor(1);
      await failClientAuths(
        workspace,
        spread(failureLimits["account-ip"], () => ({
          clientId: coder.clientId,
          peer,
        })),
      );
      const blocked = await requestToken(
        workspace,
        { clientId: coder.clientId, clientSecret: wrongSecret },
        grant,
        peer,
      );
      expect([blocked.status, blocked.body]).toEqual([
        429,
        {
          error: "invalid_client",
          error_description: "Too many failed attempts",
        },
      ]);
      expect(blocked.headers.get("x-ratelimit-requests-remaining")).toBe(
        requestsLeftAfterTheBlock,
      );
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
      const reviewer = await addAgent(workspace, "reviewer");
      const other = await requestToken(workspace, reviewer, grant, peer);
      expect(other.status).toBe(200);
    },
  );
});
