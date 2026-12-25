import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  Email,
  IdentityProviderId,
  ListedUser,
  RecoveryCodes,
  TotpStatus,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, test, vi } from "vitest";
import { verifyPassword } from "../src/auth/secrets.ts";
import { issueSignInLink } from "../src/auth/sign-in-link.ts";
import { lockPasswordSignIn } from "../src/auth/sign-in-paths.ts";
import { completeSso } from "../src/auth/sso/sign-in.ts";
import {
  accountFailureLimit,
  failureLimits,
  failureWindowMinutes,
  lockAccountFailureLimit,
} from "../src/auth/throttle.ts";
import {
  base32Decode,
  enableTotp,
  enrollmentLifetimeMinutes,
  lockEnrolledTotp,
  recoveryCodeCount,
  type TotpSecret,
  totpSecretBytes,
  totpStepAt,
  totpStepSeconds,
} from "../src/auth/totp.ts";
import { database, one, type Transaction } from "../src/db/client.ts";
import { lockUserAccount } from "../src/db/locks.ts";
import { updateWorkspaceSettings } from "../src/db/workspace.ts";
import { type Credentials, type Sent, secretKey, send } from "./client.ts";
import { closePool, createDatabase, type TestDatabase } from "./database.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addIdentityProvider,
  addUser,
  adminId,
  adminPassword,
  agentToken,
  memberPassword,
  personalToken,
  turnPasswordSignInOff,
} from "./fixtures.ts";
import { settledBeforeTeardown, untilWaitingOnALock } from "./held-locks.ts";
import {
  auditRows,
  type ClockedWorkspace,
  clockedWorkspace,
  codeAt,
  distinctCodesAt,
  enroll,
  passSteps,
  refusedWith,
  signIn,
  startEnrollment,
  visitor,
  wrongCode,
} from "./totp-fixtures.ts";

vi.mock("../src/auth/secrets.ts", async (importOriginal) => {
  const secrets =
    await importOriginal<typeof import("../src/auth/secrets.ts")>();
  return { ...secrets, verifyPassword: vi.fn(secrets.verifyPassword) };
});

const root = { email: "root@example.com", password: adminPassword };

async function totpStatus(
  { app }: ClockedWorkspace,
  as: Credentials,
): Promise<TotpStatus> {
  const sent = await send(app, "GET", "/api/v1/me/totp", { as });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return TotpStatus.parse(sent.body);
}

async function lastLoginRow({ pool }: ClockedWorkspace, email: string) {
  const { rows } = await pool.query(
    "SELECT outcome, user_id, detail FROM auth_audit WHERE action = 'login' AND detail ->> 'email' = $1 ORDER BY id DESC LIMIT 1",
    [email],
  );
  return rows[0];
}

function blocked(sent: Sent): void {
  refusedWith(sent, 429, "too-many-attempts");
  expect(Number(sent.headers.get("retry-after"))).toBeGreaterThan(0);
}

const offStatus = {
  enabled: false,
  createdAt: null,
  recoveryCodesRemaining: 0,
};

test("closing a test pool twice shares the same pending close and calls end once", async () => {
  const { pool } = await createDatabase();
  const end = vi.spyOn(pool, "end");
  const client = await pool.connect();
  try {
    const closing = closePool(pool);
    expect(pool.ended).toBe(false);
    expect(closePool(pool)).toBe(closing);
    expect(end).toHaveBeenCalledOnce();
  } finally {
    client.release();
    await closePool(pool);
  }
});

describe("two-factor test workspaces", () => {
  let pool: TestDatabase["pool"];

  afterAll(() => {
    expect(pool.totalCount).toBe(0);
    expect(pool.ended).toBe(true);
  });

  test("a two-factor workspace closes all its database connections when its test finishes", async () => {
    ({ pool } = await clockedWorkspace());
    expect(pool.totalCount).toBeGreaterThan(0);
  });
});

describe("turning two-factor authentication on", () => {
  test("the password starts an enrollment that stores nothing, and a current code from its secret turns two-factor authentication on and answers ten recovery codes", async () => {
    const workspace = await clockedWorkspace();
    expect(await totpStatus(workspace, workspace.admin)).toEqual(offStatus);

    const enrollment = await startEnrollment(
      workspace,
      workspace.admin,
      adminPassword,
    );
    expect(base32Decode(enrollment.secret)).toHaveLength(totpSecretBytes);
    expect(enrollment.otpauthUri).toBe(
      `otpauth://totp/Resolay:root%40example.com?secret=${enrollment.secret}&issuer=Resolay`,
    );
    expect(await totpStatus(workspace, workspace.admin)).toEqual(offStatus);

    const enabled = await send(workspace.app, "PUT", "/api/v1/me/totp", {
      as: workspace.admin,
      body: {
        enrollmentToken: enrollment.enrollmentToken,
        code: codeAt(enrollment.secret, workspace.clock.now),
      },
    });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    const { recoveryCodes } = RecoveryCodes.parse(enabled.body);
    expect(recoveryCodes).toHaveLength(recoveryCodeCount);
    expect(new Set(recoveryCodes).size).toBe(recoveryCodeCount);
    for (const code of recoveryCodes) expect(code).toMatch(/^[a-z2-7]{10}$/);
    expect(await totpStatus(workspace, workspace.admin)).toEqual({
      enabled: true,
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      recoveryCodesRemaining: recoveryCodeCount,
    });
    expect(await auditRows(workspace, "totpEnable")).toEqual([
      { outcome: "success", user_id: await adminId(workspace), detail: {} },
    ]);
  });

  test("a wrong code, or a recovery code, at confirmation is 401 invalid-credentials, writes no audit row, and stores nothing", async () => {
    const workspace = await clockedWorkspace();
    const enrollment = await startEnrollment(
      workspace,
      workspace.admin,
      adminPassword,
    );
    const codes = distinctCodesAt(
      workspace.clock,
      enrollment.secret,
      [-1, 0, 2],
    );
    expect(new Set(codes).size).toBe(codes.length);
    const [, , twoStepsAhead = ""] = codes;
    for (const code of [
      wrongCode(enrollment.secret, workspace.clock.now),
      twoStepsAhead,
      "abcde-fghij",
    ]) {
      const sent = await send(workspace.app, "PUT", "/api/v1/me/totp", {
        as: workspace.admin,
        body: { enrollmentToken: enrollment.enrollmentToken, code },
      });
      refusedWith(sent, 401, "invalid-credentials");
    }
    expect(await totpStatus(workspace, workspace.admin)).toEqual(offStatus);
    expect(await auditRows(workspace, "totpEnable")).toEqual([]);
  });

  test("an enrollment token that expires while confirmation waits for the account lock is refused", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    const enrollment = await startEnrollment(
      workspace,
      workspace.admin,
      adminPassword,
    );
    passSteps(
      workspace.clock,
      (enrollmentLifetimeMinutes * 60) / totpStepSeconds - 1,
    );
    const code = codeAt(enrollment.secret, workspace.clock.now);

    const confirmed = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, userId, "change"),
      request: () =>
        send(workspace.app, "PUT", "/api/v1/me/totp", {
          as: workspace.admin,
          body: { enrollmentToken: enrollment.enrollmentToken, code },
        }),
      beforeCommit: () => passSteps(workspace.clock, 1),
    });
    refusedWith(confirmed, 400, "validation");
    expect(confirmed.body).toMatchObject({
      errors: [{ in: "body", pointer: "/enrollmentToken" }],
    });
    expect(await totpStatus(workspace, workspace.admin)).toEqual(offStatus);
  });

  test("an enrollment token that is damaged, another person's, or 10 minutes old is a validation problem at /enrollmentToken", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const own = await startEnrollment(
      workspace,
      workspace.admin,
      adminPassword,
    );
    const miasOwn = await startEnrollment(
      workspace,
      mia.credentials,
      memberPassword,
    );
    const confirm = (enrollmentToken: string, secret: string) =>
      send(workspace.app, "PUT", "/api/v1/me/totp", {
        as: workspace.admin,
        body: {
          enrollmentToken,
          code: codeAt(secret, workspace.clock.now),
        },
      });
    const unusable = {
      type: "urn:resolay:problem:validation",
      errors: [{ in: "body", pointer: "/enrollmentToken" }],
    };

    const token = own.enrollmentToken;
    const flipped = token[20] === "A" ? "B" : "A";
    for (const damaged of [
      "not-an-enrollment-token",
      `${token.slice(0, 20)}${flipped}${token.slice(21)}`,
    ]) {
      const sent = await confirm(damaged, own.secret);
      expect([sent.status, sent.body]).toMatchObject([400, unusable]);
    }
    const another = await confirm(miasOwn.enrollmentToken, miasOwn.secret);
    expect([another.status, another.body]).toMatchObject([400, unusable]);

    passSteps(workspace.clock, 1);
    const younger = await startEnrollment(
      workspace,
      workspace.admin,
      adminPassword,
    );
    passSteps(
      workspace.clock,
      (enrollmentLifetimeMinutes * 60) / totpStepSeconds - 1,
    );
    const expired = await confirm(own.enrollmentToken, own.secret);
    expect([expired.status, expired.body]).toMatchObject([400, unusable]);
    expect(await totpStatus(workspace, workspace.admin)).toEqual(offStatus);
    const stillValid = await confirm(younger.enrollmentToken, younger.secret);
    expect(stillValid.status, JSON.stringify(stillValid.body)).toBe(200);
  });

  test("while two-factor authentication is on, a new enrollment is refused with 409 totp-enabled after the password check, and so is confirming any token, whether its code is right or wrong", async () => {
    const workspace = await clockedWorkspace();
    const older = await startEnrollment(
      workspace,
      workspace.admin,
      adminPassword,
    );
    await enroll(workspace, workspace.admin, adminPassword);
    passSteps(workspace.clock, 1);

    const start = (password: string) =>
      send(workspace.app, "POST", "/api/v1/me/totp/enrollment", {
        as: workspace.admin,
        body: { password },
      });
    refusedWith(await start(adminPassword), 409, "totp-enabled");
    refusedWith(await start("not the password"), 401, "invalid-credentials");
    for (const body of [
      {
        enrollmentToken: older.enrollmentToken,
        code: codeAt(older.secret, workspace.clock.now),
      },
      {
        enrollmentToken: older.enrollmentToken,
        code: wrongCode(older.secret, workspace.clock.now),
      },
      { enrollmentToken: "not-an-enrollment-token", code: "123456" },
    ]) {
      const confirmed = await send(workspace.app, "PUT", "/api/v1/me/totp", {
        as: workspace.admin,
        body,
      });
      refusedWith(confirmed, 409, "totp-enabled");
    }
  });

  test("a wrong password at the start of an enrollment is 401 invalid-credentials and is audited", async () => {
    const workspace = await clockedWorkspace();
    const sent = await send(
      workspace.app,
      "POST",
      "/api/v1/me/totp/enrollment",
      { as: workspace.admin, body: { password: "not the password" } },
    );
    refusedWith(sent, 401, "invalid-credentials");
    expect(await auditRows(workspace, "totpEnable")).toEqual([
      {
        outcome: "failure",
        user_id: await adminId(workspace),
        detail: { reason: "password" },
      },
    ]);
  });

  test("a person who signs in only through single sign-on is refused an enrollment with 401 invalid-credentials, after the same password check as everyone else", async () => {
    const workspace = await clockedWorkspace();
    const sam = await addUser(workspace, "sam");
    await workspace.pool.query(
      "UPDATE app_user SET password_hash = NULL WHERE actor_id = $1",
      [sam.id],
    );
    vi.mocked(verifyPassword).mockClear();
    const sent = await send(
      workspace.app,
      "POST",
      "/api/v1/me/totp/enrollment",
      { as: sam.credentials, body: { password: memberPassword } },
    );
    refusedWith(sent, 401, "invalid-credentials");
    expect(vi.mocked(verifyPassword)).toHaveBeenCalledOnce();
    expect(await auditRows(workspace, "totpEnable")).toEqual([
      { outcome: "failure", user_id: sam.id, detail: { reason: "password" } },
    ]);
  });
});

describe("signing in with two-factor authentication", () => {
  test("password sign-in waits for enrollment to commit and then requires a code", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    const enrollment = await startEnrollment(
      workspace,
      workspace.admin,
      adminPassword,
    );
    const signedIn = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, userId, "change"),
      request: () => signIn(workspace.app, root),
      beforeCommit: (tx) =>
        enableTotp(
          tx,
          secretKey,
          userId,
          base32Decode(enrollment.secret) as TotpSecret,
          totpStepAt(workspace.clock.now),
        ),
    });
    refusedWith(signedIn, 401, "totp-required");
    expect(signedIn.sessionId).toBeNull();
    const sessions = await workspace.pool.query(
      "SELECT 1 FROM web_session WHERE user_id = $1",
      [userId],
    );
    expect(sessions.rowCount).toBe(1);
  });

  test.each([
    {
      name: "account",
      lock: (tx: Transaction, userId: string) =>
        lockUserAccount(tx, userId, "change"),
    },
    { name: "account failure limit", lock: lockAccountFailureLimit },
  ])(
    "turning password sign-in off waits for the break-glass admin's sign-in that waits for the $name lock, and takes effect after that sign-in",
    async ({ lock }) => {
      const workspace = await clockedWorkspace();
      const userId = await adminId(workspace);
      const { recoveryCodes } = await enroll(
        workspace,
        workspace.admin,
        adminPassword,
      );
      const [code = "", nextCode = ""] = recoveryCodes;
      await addIdentityProvider(workspace);
      let turnedOff: Promise<Sent> | undefined;
      const signedIn = await requestDuringChange(workspace, {
        lock: (tx) => lock(tx, userId),
        request: () => signIn(workspace.app, { ...root, code }),
        beforeCommit: async (_tx, signInPid) => {
          turnedOff = send(
            workspace.app,
            "PATCH",
            "/api/v1/admin/auth-policy",
            {
              as: workspace.admin,
              body: { passwordSignIn: false },
            },
          );
          settledBeforeTeardown(turnedOff);
          await untilWaitingOnALock(workspace, {
            waiters: [turnedOff],
            blockedBy: signInPid,
          });
        },
      });
      expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
      expect(signedIn.sessionId).not.toBeNull();
      expect((await turnedOff)?.body).toEqual({ passwordSignIn: false });
      expect(await totpStatus(workspace, workspace.admin)).toMatchObject({
        recoveryCodesRemaining: recoveryCodes.length - 1,
      });
      refusedWith(
        await signIn(workspace.app, { ...root, code: nextCode }),
        401,
        "invalid-credentials",
      );
    },
  );

  test("turning password sign-in off before the break-glass admin's waiting sign-in denies it without spending a code or creating a session", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    const { recoveryCodes } = await enroll(
      workspace,
      workspace.admin,
      adminPassword,
    );
    const [code = ""] = recoveryCodes;
    const signedIn = await requestDuringChange(workspace, {
      lock: (tx) => lockPasswordSignIn(tx),
      request: () => signIn(workspace.app, { ...root, code }),
      beforeCommit: (tx) =>
        updateWorkspaceSettings(tx, { passwordSignIn: false }),
    });
    refusedWith(signedIn, 401, "invalid-credentials");
    expect(signedIn.sessionId).toBeNull();
    expect(await lastLoginRow(workspace, root.email)).toEqual({
      outcome: "denied",
      user_id: userId,
      detail: { email: root.email, reason: "local-login-disabled" },
    });
    const sessions = await workspace.pool.query(
      "SELECT 1 FROM web_session WHERE user_id = $1",
      [userId],
    );
    expect(sessions.rowCount).toBe(1);
    expect(await totpStatus(workspace, workspace.admin)).toMatchObject({
      recoveryCodesRemaining: recoveryCodes.length,
    });
  });

  test("password sign-in is denied without a new session when policy turns off before a waiting login sees enrollment deleted", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    await enroll(workspace, workspace.admin, adminPassword);

    const signedIn = await requestDuringChange(workspace, {
      lock: (tx) => lockPasswordSignIn(tx),
      request: () => signIn(workspace.app, root),
      beforeCommit: async (tx) => {
        await updateWorkspaceSettings(tx, { passwordSignIn: false });
        await tx.execute(sql`DELETE FROM user_totp WHERE user_id = ${userId}`);
      },
    });
    refusedWith(signedIn, 401, "invalid-credentials");
    expect(signedIn.sessionId).toBeNull();
    const sessions = await workspace.pool.query(
      "SELECT 1 FROM web_session WHERE user_id = $1",
      [userId],
    );
    expect(sessions.rowCount).toBe(1);
    expect(await totpStatus(workspace, workspace.admin)).toEqual(offStatus);
  });

  test("a wrong password gives the same response with two-factor authentication off or on, even while enrollment state is locked", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    const attempt = { ...root, password: "not the password" };
    const off = await signIn(workspace.app, attempt);
    refusedWith(off, 401, "invalid-credentials");
    await enroll(workspace, workspace.admin, adminPassword);
    let response: Promise<Sent> | undefined;
    const timeout = new AbortController();
    try {
      await database(workspace.pool).transaction(async (tx) => {
        await lockUserAccount(tx, userId, "change");
        await lockEnrolledTotp(tx, userId);
        response = signIn(workspace.app, attempt);
        const on = await Promise.race([
          response,
          delay(3000, undefined, { signal: timeout.signal }).then(() => {
            throw new Error("Wrong-password sign-in waited for the lock");
          }),
        ]);
        expect(on).toMatchObject({
          status: off.status,
          body: off.body,
          sessionId: null,
        });
      });
    } finally {
      timeout.abort();
      await response;
    }
  });

  test("a sign-in code that ages out while waiting for the two-factor lock is refused", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    const { secret } = await enroll(workspace, workspace.admin, adminPassword);
    passSteps(workspace.clock, 1);
    const [code = "", , current = ""] = distinctCodesAt(
      workspace.clock,
      secret,
      [0, 1, 2],
    );

    const signedIn = await requestDuringChange(workspace, {
      lock: (tx) => lockEnrolledTotp(tx, userId),
      request: () => signIn(workspace.app, { ...root, code }),
      beforeCommit: () => passSteps(workspace.clock, 2),
    });
    refusedWith(signedIn, 401, "invalid-credentials");
    expect(signedIn.sessionId).toBeNull();
    expect(
      (await signIn(workspace.app, { ...root, code: current })).status,
    ).toBe(200);
  });

  test("the right password alone answers 401 totp-required with no audit row, a current code or a recovery code signs in, and no audit row or stored column holds a secret or a code", async () => {
    const workspace = await clockedWorkspace();
    const enrolled = await enroll(workspace, workspace.admin, adminPassword);
    const rootId = await adminId(workspace);
    const rowsBefore = await workspace.pool.query("SELECT id FROM auth_audit");

    refusedWith(await signIn(workspace.app, root), 401, "totp-required");
    const rowsAfter = await workspace.pool.query("SELECT id FROM auth_audit");
    expect(rowsAfter.rowCount).toBe(rowsBefore.rowCount);

    passSteps(workspace.clock, 1);
    const code = codeAt(enrolled.secret, workspace.clock.now);
    const signedIn = await signIn(workspace.app, { ...root, code });
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    expect(signedIn.sessionId).not.toBeNull();
    expect(
      await workspace.pool.query(
        "SELECT opened_with FROM web_session WHERE id_hash = sha256(convert_to($1, 'UTF8'))",
        [signedIn.sessionId],
      ),
    ).toMatchObject({ rows: [{ opened_with: "password" }] });
    expect(await lastLoginRow(workspace, root.email)).toEqual({
      outcome: "success",
      user_id: rootId,
      detail: { email: root.email, secondFactor: "totp" },
    });

    const wrong = wrongCode(enrolled.secret, workspace.clock.now);
    refusedWith(
      await signIn(workspace.app, { ...root, code: wrong }),
      401,
      "invalid-credentials",
    );
    expect(await lastLoginRow(workspace, root.email)).toEqual({
      outcome: "failure",
      user_id: rootId,
      detail: { email: root.email, reason: "totp" },
    });

    const [recoveryCode = ""] = enrolled.recoveryCodes;
    const recovered = await signIn(workspace.app, {
      ...root,
      code: recoveryCode,
    });
    expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);

    const secrets = [
      enrolled.secret,
      enrolled.enrollmentToken,
      code,
      wrong,
      ...enrolled.recoveryCodes,
    ];
    const { rows: audited } = await workspace.pool.query<{ detail: string }>(
      "SELECT detail::text AS detail FROM auth_audit",
    );
    for (const { detail } of audited) {
      for (const secret of secrets) expect(detail).not.toContain(secret);
    }
    const { rows: stored } = await workspace.pool.query<{
      secret: Buffer;
      hashes: Buffer[];
    }>(
      "SELECT secret, (SELECT array_agg(code_hash) FROM user_recovery_code) AS hashes FROM user_totp",
    );
    const secretBytes = base32Decode(enrolled.secret);
    expect(stored[0]?.secret.includes(secretBytes)).toBe(false);
    expect(stored[0]?.secret.includes(Buffer.from(enrolled.secret))).toBe(
      false,
    );
    for (const hash of stored[0]?.hashes ?? []) {
      for (const recovery of enrolled.recoveryCodes) {
        expect(hash.includes(Buffer.from(recovery))).toBe(false);
      }
    }
  });

  test("the code that turned two-factor authentication on cannot sign in, and a code that signed in once is refused the second time", async () => {
    const workspace = await clockedWorkspace();
    const { secret } = await enroll(workspace, workspace.admin, adminPassword);
    const enrolling = codeAt(secret, workspace.clock.now);
    refusedWith(
      await signIn(workspace.app, { ...root, code: enrolling }),
      401,
      "invalid-credentials",
    );

    passSteps(workspace.clock, 1);
    const code = codeAt(secret, workspace.clock.now);
    expect((await signIn(workspace.app, { ...root, code })).status).toBe(200);
    refusedWith(
      await signIn(workspace.app, { ...root, code }),
      401,
      "invalid-credentials",
    );
  });

  test("of two sign-ins with one code at the same moment, exactly one passes", async () => {
    const workspace = await clockedWorkspace();
    const { secret } = await enroll(workspace, workspace.admin, adminPassword);
    passSteps(workspace.clock, 1);
    const code = codeAt(secret, workspace.clock.now);
    const both = await Promise.all([
      signIn(workspace.app, { ...root, code }),
      signIn(workspace.app, { ...root, code }),
    ]);
    expect(both.map((sent) => sent.status).sort()).toEqual([200, 401]);
  });

  test("a code from two steps back or from the next step is refused, and a code from the step before is accepted", async () => {
    const workspace = await clockedWorkspace();
    const { secret } = await enroll(workspace, workspace.admin, adminPassword);
    passSteps(workspace.clock, 3);
    const codes = distinctCodesAt(workspace.clock, secret, [-2, -1, 0, 1]);
    expect(new Set(codes).size).toBe(codes.length);
    const [twoStepsBack = "", stepBefore = "", , nextStep = ""] = codes;
    for (const code of [twoStepsBack, nextStep]) {
      refusedWith(
        await signIn(workspace.app, { ...root, code }),
        401,
        "invalid-credentials",
      );
    }
    const previous = await signIn(workspace.app, {
      ...root,
      code: stepBefore,
    });
    expect(previous.status, JSON.stringify(previous.body)).toBe(200);
  });

  test("a recovery code signs in once, in any case and with spaces or hyphens, and records secondFactor recoveryCode", async () => {
    const workspace = await clockedWorkspace();
    const {
      recoveryCodes: [first = "", second = ""],
    } = await enroll(workspace, workspace.admin, adminPassword);
    const grouped = `${first.slice(0, 5).toUpperCase()}-${first.slice(5).toUpperCase()}`;
    const signedIn = await signIn(workspace.app, { ...root, code: grouped });
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    expect(await lastLoginRow(workspace, root.email)).toMatchObject({
      outcome: "success",
      detail: { email: root.email, secondFactor: "recoveryCode" },
    });
    expect(await totpStatus(workspace, workspace.admin)).toMatchObject({
      recoveryCodesRemaining: recoveryCodeCount - 1,
    });
    for (const again of [first, grouped]) {
      refusedWith(
        await signIn(workspace.app, { ...root, code: again }),
        401,
        "invalid-credentials",
      );
    }

    const spaced = ` ${second.slice(0, 5)} ${second.slice(5)} `;
    expect(
      (await signIn(workspace.app, { ...root, code: spaced })).status,
    ).toBe(200);
    expect(await totpStatus(workspace, workspace.admin)).toMatchObject({
      recoveryCodesRemaining: recoveryCodeCount - 2,
    });
  });

  test("an enrollment token turns two-factor authentication on once: after it is turned off, that token and every token issued before it are validation problems, so a code that already signed in cannot sign in again", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const mias = { email: "mia@example.com", password: memberPassword };
    const unused = await startEnrollment(
      workspace,
      mia.credentials,
      memberPassword,
    );
    const enrolled = await enroll(workspace, mia.credentials, memberPassword);
    passSteps(workspace.clock, 1);
    const [enrollingCode = "", spentCode = ""] = distinctCodesAt(
      workspace.clock,
      enrolled.secret,
      [-1, 0],
    );
    expect(spentCode).not.toBe(enrollingCode);
    expect(
      (await signIn(workspace.app, { ...mias, code: spentCode })).status,
    ).toBe(200);
    const off = await send(workspace.app, "DELETE", "/api/v1/me/totp", {
      as: mia.credentials,
      body: { code: enrolled.recoveryCodes[0] },
    });
    expect(off.status, JSON.stringify(off.body)).toBe(204);

    for (const [token, secret] of [
      [enrolled.enrollmentToken, enrolled.secret],
      [unused.enrollmentToken, unused.secret],
    ] as const) {
      const again = await send(workspace.app, "PUT", "/api/v1/me/totp", {
        as: mia.credentials,
        body: {
          enrollmentToken: token,
          code: codeAt(secret, workspace.clock.now, -1),
        },
      });
      expect([again.status, again.body]).toMatchObject([
        400,
        {
          type: "urn:resolay:problem:validation",
          errors: [{ in: "body", pointer: "/enrollmentToken" }],
        },
      ]);
    }
    expect(await totpStatus(workspace, mia.credentials)).toEqual(offStatus);

    const fresh = await enroll(workspace, mia.credentials, memberPassword);
    expect(fresh.secret).not.toBe(enrolled.secret);
    refusedWith(
      await signIn(workspace.app, { ...mias, code: spentCode }),
      401,
      "invalid-credentials",
    );
  });

  test("a confirmation that waited for another change to the account counts the enrollment that change completed, and refuses its older token", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const enrollment = await startEnrollment(
      workspace,
      mia.credentials,
      memberPassword,
    );
    const confirmed = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request: () =>
        send(workspace.app, "PUT", "/api/v1/me/totp", {
          as: mia.credentials,
          body: {
            enrollmentToken: enrollment.enrollmentToken,
            code: codeAt(enrollment.secret, workspace.clock.now),
          },
        }),
      beforeCommit: (tx) =>
        tx.execute(
          sql`INSERT INTO user_totp_enrollment (user_id, completed_count) VALUES (${mia.id}, 1)`,
        ),
    });
    refusedWith(confirmed, 400, "validation");
    expect(confirmed.body).toMatchObject({
      errors: [{ in: "body", pointer: "/enrollmentToken" }],
    });
    expect(await totpStatus(workspace, mia.credentials)).toEqual(offStatus);
  });

  test("a failed lock-holding transaction rolls back before the waiting confirmation continues", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    const enrollment = await startEnrollment(
      workspace,
      workspace.admin,
      adminPassword,
    );
    const failure = new Error("Enrollment change failed");
    await expect(
      requestDuringChange(workspace, {
        lock: (tx) => lockUserAccount(tx, userId, "change"),
        request: () =>
          send(workspace.app, "PUT", "/api/v1/me/totp", {
            as: workspace.admin,
            body: {
              enrollmentToken: enrollment.enrollmentToken,
              code: codeAt(enrollment.secret, workspace.clock.now),
            },
          }),
        beforeCommit: async (tx) => {
          await tx.execute(
            sql`INSERT INTO user_totp_enrollment (user_id, completed_count) VALUES (${userId}, 1)`,
          );
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(await totpStatus(workspace, workspace.admin)).toMatchObject({
      enabled: true,
    });
  });

  test("the lock-holding transaction's failure surfaces when the waiting request also rejects", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    const changeFailure = new Error("Account change failed");
    const beforeCommit = vi.fn(() => {
      throw changeFailure;
    });
    await expect(
      requestDuringChange(workspace, {
        lock: (tx) => lockUserAccount(tx, userId, "change"),
        request: async () => {
          await signIn(workspace.app, root);
          throw new Error("Sign-in request failed");
        },
        beforeCommit,
      }),
    ).rejects.toBe(changeFailure);
    expect(beforeCommit).toHaveBeenCalledOnce();
  });

  test("each person sees how many of their own recovery codes remain, whatever others have used", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const ada = await addUser(workspace, "ada");
    const mias = await enroll(workspace, mia.credentials, memberPassword);
    await enroll(workspace, ada.credentials, memberPassword);
    for (const code of mias.recoveryCodes.slice(0, 3)) {
      const signedIn = await signIn(workspace.app, {
        email: "mia@example.com",
        password: memberPassword,
        code,
      });
      expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    }
    expect(await totpStatus(workspace, mia.credentials)).toMatchObject({
      recoveryCodesRemaining: recoveryCodeCount - 3,
    });
    expect(await totpStatus(workspace, ada.credentials)).toMatchObject({
      recoveryCodesRemaining: recoveryCodeCount,
    });
    expect(await totpStatus(workspace, workspace.admin)).toEqual(offStatus);
  });

  test.each([
    {
      who: "a suspended account",
      refuse: (workspace: ClockedWorkspace, id: string) =>
        send(workspace.app, "PATCH", `/api/v1/users/${id}`, {
          as: workspace.admin,
          body: { deactivated: true },
        }),
      allow: (workspace: ClockedWorkspace, id: string) =>
        send(workspace.app, "PATCH", `/api/v1/users/${id}`, {
          as: workspace.admin,
          body: { deactivated: false },
        }),
      reason: "deactivated",
    },
    {
      who: "an account while password sign-in is off",
      refuse: (workspace: ClockedWorkspace) => turnPasswordSignInOff(workspace),
      allow: (workspace: ClockedWorkspace) =>
        send(workspace.app, "PATCH", "/api/v1/admin/auth-policy", {
          as: workspace.admin,
          body: { passwordSignIn: true },
        }),
      reason: "local-login-disabled",
    },
  ])(
    "$who with two-factor authentication on gets 401 invalid-credentials, never totp-required, with the right password, with or without a code, and the code stays unspent",
    async ({ refuse, allow, reason }) => {
      const workspace = await clockedWorkspace();
      const mia = await addUser(workspace, "mia");
      const { secret } = await enroll(
        workspace,
        mia.credentials,
        memberPassword,
      );
      await refuse(workspace, mia.id);
      passSteps(workspace.clock, 1);
      const code = codeAt(secret, workspace.clock.now);
      const mias = { email: "mia@example.com", password: memberPassword };
      for (const attempt of [mias, { ...mias, code }]) {
        refusedWith(
          await signIn(workspace.app, attempt),
          401,
          "invalid-credentials",
        );
        expect(await lastLoginRow(workspace, mias.email)).toEqual({
          outcome: "denied",
          user_id: mia.id,
          detail: { email: mias.email, reason },
        });
      }
      await allow(workspace, mia.id);
      const signedIn = await signIn(workspace.app, { ...mias, code });
      expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    },
  );
});

async function singleSignOnRequest(
  workspace: ClockedWorkspace,
  userId: string,
  email: string,
  linked: boolean,
) {
  const providerId = IdentityProviderId.parse(
    await addIdentityProvider(workspace),
  );
  const subject = "mia";
  const { rows } = await workspace.pool.query<{ issuer: string }>(
    "SELECT config->>'issuer' AS issuer FROM identity_provider WHERE id = $1",
    [providerId],
  );
  const { issuer } = one(rows);
  if (linked) {
    await workspace.pool.query(
      "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, $3)",
      [userId, providerId, subject],
    );
  }
  const request = () =>
    completeSso(database(workspace.pool), {
      provider: { id: providerId, issuer },
      flowId: null,
      claims: {
        subject,
        email: Email.parse(email),
        emailVerified: true,
        name: null,
        username: null,
        groups: [],
      },
      intent: { kind: "sign-in" },
      client: { ip: null, userAgent: null },
    });
  return { providerId, subject, request };
}

test.each([
  "password",
  "authenticator code",
  "recovery code",
  "sign-in link",
  "linked single sign-on identity",
  "verified single sign-on email",
])(
  "a sign-in with %s waits for suspension and leaves no session behind",
  async (method) => {
    const workspace = await clockedWorkspace();
    const email = "mia@example.test";
    const db = database(workspace.pool);
    const mia = await addUser(
      workspace,
      "mia",
      method === "sign-in link" ? "admin" : "member",
      email,
    );
    const credentials = { email, password: memberPassword };
    const signInRequest = async () => {
      if (method === "sign-in link") {
        const token = await issueSignInLink(db, mia.id);
        return () =>
          send(workspace.app, "POST", `/api/v1/sign-in-links/${token}`);
      }
      if (method === "password") {
        return () => signIn(workspace.app, credentials);
      }
      if (
        method === "linked single sign-on identity" ||
        method === "verified single sign-on email"
      ) {
        const { request } = await singleSignOnRequest(
          workspace,
          mia.id,
          email,
          method === "linked single sign-on identity",
        );
        return request;
      }
      const { secret, recoveryCodes } = await enroll(
        workspace,
        mia.credentials,
        memberPassword,
      );
      passSteps(workspace.clock, 1);
      const code =
        method === "authenticator code"
          ? codeAt(secret, workspace.clock.now)
          : recoveryCodes[0];
      if (!code) throw new Error("Expected a second factor");
      return () => signIn(workspace.app, { ...credentials, code });
    };
    const request = await signInRequest();
    type SignInResult = Awaited<ReturnType<typeof request>>;
    let login: Promise<PromiseSettledResult<SignInResult>> | undefined;
    let answered = false;
    const suspended = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`SELECT 1 FROM web_session WHERE user_id = ${mia.id} FOR UPDATE`,
        ),
      request: () =>
        send(workspace.app, "PATCH", `/api/v1/users/${mia.id}`, {
          as: workspace.admin,
          body: { deactivated: true },
        }),
      beforeCommit: async (_tx, suspensionPid) => {
        login = Promise.allSettled([request()] as const).then(([result]) => {
          answered = true;
          return result;
        });
        await vi.waitFor(
          async () => {
            if (answered) return;
            const waiting = await workspace.pool.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
              [suspensionPid],
            );
            expect(waiting.rowCount).toBe(1);
          },
          { timeout: 3000 },
        );
      },
    }).finally(async () => {
      await login;
    });
    expect(suspended.status).toBe(200);
    const remaining = await workspace.pool.query(
      "SELECT 1 FROM web_session WHERE user_id = $1",
      [mia.id],
    );
    expect(remaining.rowCount).toBe(0);
    if (!login) throw new Error("Expected concurrent sign-in");
    const signedIn = await login;
    if (signedIn.status === "rejected") throw signedIn.reason;
    if ("outcome" in signedIn.value) {
      expect(signedIn.value).toEqual({
        outcome: "denied",
        reason: "deactivated",
      });
    } else if (method === "sign-in link") {
      refusedWith(signedIn.value, 404, "not-found");
    } else {
      refusedWith(signedIn.value, 401, "invalid-credentials");
    }
  },
);

test("a sign-in link live at transaction start can be used after it expires while waiting for the account lock", async () => {
  const workspace = await clockedWorkspace();
  const userId = await adminId(workspace);
  const token = await issueSignInLink(database(workspace.pool), userId);
  const signedIn = await requestDuringChange(workspace, {
    lock: (tx) => lockUserAccount(tx, userId, "change"),
    request: () =>
      send(workspace.app, "POST", `/api/v1/sign-in-links/${token}`),
    beforeCommit: (tx, waitingPid) =>
      tx.execute(sql`
        UPDATE sign_in_link SET expires_at = xact_start + interval '1 microsecond'
        FROM pg_stat_activity
        WHERE user_id = ${userId} AND pid = ${waitingPid}
      `),
  });
  expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
  expect(await auditRows(workspace, "login")).toContainEqual({
    outcome: "success",
    user_id: userId,
    detail: { via: "sign-in-link" },
  });
});

test("a single sign-on identity unlinked while sign-in waited for the account lock cannot create a session", async () => {
  const workspace = await clockedWorkspace();
  const email = "mia@example.test";
  const mia = await addUser(workspace, "mia", "member", email);
  const { request } = await singleSignOnRequest(workspace, mia.id, email, true);
  const signedIn = await requestDuringChange(workspace, {
    lock: (tx) => lockUserAccount(tx, mia.id, "change"),
    request,
    beforeCommit: (tx) =>
      tx.execute(sql`DELETE FROM user_identity WHERE user_id = ${mia.id}`),
  });
  expect(signedIn).toEqual({ outcome: "denied", reason: "response-refused" });
});

test.each([true, false])(
  "a member promoted while single sign-on waits may sign in only if the identity is already linked (%s)",
  async (linked) => {
    const workspace = await clockedWorkspace();
    const email = "mia@example.test";
    const mia = await addUser(workspace, "mia", "member", email);
    const { providerId, subject, request } = await singleSignOnRequest(
      workspace,
      mia.id,
      email,
      false,
    );
    const signedIn = await requestDuringChange(workspace, {
      lock: (tx) => lockUserAccount(tx, mia.id, "change"),
      request,
      beforeCommit: async (tx) => {
        if (linked) {
          await tx.execute(sql`
            INSERT INTO user_identity (user_id, provider_id, subject)
            VALUES (${mia.id}, ${providerId}, ${subject})
          `);
        }
        await tx.execute(
          sql`UPDATE app_user SET role = 'admin' WHERE actor_id = ${mia.id}`,
        );
      },
    });
    if (!linked) {
      expect(signedIn).toEqual({
        outcome: "denied",
        reason: "link-from-settings",
      });
      return;
    }
    expect(signedIn).toMatchObject({ outcome: "signed-in", userId: mia.id });
    expect(await auditRows(workspace, "ssoLogin")).toEqual([
      {
        outcome: "success",
        user_id: mia.id,
        detail: { email, subject, decision: "known-identity" },
      },
    ]);
    const { rows } = await workspace.pool.query(
      "SELECT last_login_at IS NOT NULL AS used FROM user_identity WHERE provider_id = $1",
      [providerId],
    );
    expect(rows).toEqual([{ used: true }]);
  },
);

test("email-based single sign-on is refused and audited if its provider is deleted while sign-in waits", async () => {
  const workspace = await clockedWorkspace();
  const email = "mia@example.test";
  const mia = await addUser(workspace, "mia", "member", email);
  const { providerId, subject, request } = await singleSignOnRequest(
    workspace,
    mia.id,
    email,
    false,
  );
  const signedIn = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(sql`DELETE FROM identity_provider WHERE id = ${providerId}`),
    request,
  });
  expect(signedIn).toEqual({ outcome: "denied", reason: "provider-disabled" });
  const { rows } = await workspace.pool.query(
    "SELECT outcome, user_id, provider_id, detail FROM auth_audit WHERE action = 'ssoLogin'",
  );
  expect(rows).toEqual([
    {
      outcome: "denied",
      user_id: mia.id,
      provider_id: null,
      detail: { email, subject, reason: "provider-disabled" },
    },
  ]);
});

describe("recovery codes and turning two-factor authentication off", () => {
  test("regenerating needs a current code, refuses a recovery code, and replaces all ten recovery codes", async () => {
    const workspace = await clockedWorkspace();
    const {
      secret,
      recoveryCodes: [oldFirst = "", oldSecond = ""],
    } = await enroll(workspace, workspace.admin, adminPassword);
    passSteps(workspace.clock, 1);
    const regenerate = (code: string) =>
      send(workspace.app, "POST", "/api/v1/me/totp/recovery-codes", {
        as: workspace.admin,
        body: { code },
      });

    refusedWith(await regenerate(oldFirst), 401, "invalid-credentials");
    const regenerated = await regenerate(codeAt(secret, workspace.clock.now));
    expect(regenerated.status, JSON.stringify(regenerated.body)).toBe(200);
    const { recoveryCodes } = RecoveryCodes.parse(regenerated.body);
    expect(recoveryCodes).toHaveLength(recoveryCodeCount);
    expect(recoveryCodes).not.toContain(oldFirst);

    for (const old of [oldFirst, oldSecond]) {
      refusedWith(
        await signIn(workspace.app, { ...root, code: old }),
        401,
        "invalid-credentials",
      );
    }
    const [fresh = ""] = recoveryCodes;
    expect((await signIn(workspace.app, { ...root, code: fresh })).status).toBe(
      200,
    );
    expect(await auditRows(workspace, "recoveryCodesRegenerate")).toEqual([
      {
        outcome: "failure",
        user_id: await adminId(workspace),
        detail: { reason: "totp" },
      },
      { outcome: "success", user_id: await adminId(workspace), detail: {} },
    ]);
  });

  test("regenerating is refused with 401 invalid-credentials while two-factor authentication is off", async () => {
    const workspace = await clockedWorkspace();
    const sent = await send(
      workspace.app,
      "POST",
      "/api/v1/me/totp/recovery-codes",
      { as: workspace.admin, body: { code: "123456" } },
    );
    refusedWith(sent, 401, "invalid-credentials");
  });

  test.each([
    ["a current code", "totp"],
    ["a recovery code", "recoveryCode"],
  ] as const)(
    "turning it off with %s deletes it with the recovery codes, after which the password alone signs in, and turning it off again changes nothing",
    async (_, secondFactor) => {
      const workspace = await clockedWorkspace();
      const mia = await addUser(workspace, "mia");
      const enrolled = await enroll(workspace, mia.credentials, memberPassword);
      passSteps(workspace.clock, 1);
      const code =
        secondFactor === "totp"
          ? codeAt(enrolled.secret, workspace.clock.now)
          : (enrolled.recoveryCodes[0] ?? "");
      const off = await send(workspace.app, "DELETE", "/api/v1/me/totp", {
        as: mia.credentials,
        body: { code },
      });
      expect(off.status, JSON.stringify(off.body)).toBe(204);

      expect(await totpStatus(workspace, mia.credentials)).toEqual(offStatus);
      const { rows } = await workspace.pool.query(
        "SELECT count(*)::int AS n FROM user_recovery_code",
      );
      expect(rows).toEqual([{ n: 0 }]);
      const mias = { email: "mia@example.com", password: memberPassword };
      expect((await signIn(workspace.app, mias)).status).toBe(200);

      const again = await send(workspace.app, "DELETE", "/api/v1/me/totp", {
        as: mia.credentials,
        body: { code },
      });
      expect(again.status).toBe(204);
      expect(await auditRows(workspace, "totpDisable")).toEqual([
        { outcome: "success", user_id: mia.id, detail: { secondFactor } },
      ]);
    },
  );

  test("a wrong code does not turn it off and is audited", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const { secret } = await enroll(workspace, mia.credentials, memberPassword);
    const sent = await send(workspace.app, "DELETE", "/api/v1/me/totp", {
      as: mia.credentials,
      body: { code: wrongCode(secret, workspace.clock.now) },
    });
    refusedWith(sent, 401, "invalid-credentials");
    expect(await totpStatus(workspace, mia.credentials)).toMatchObject({
      enabled: true,
    });
    expect(await auditRows(workspace, "totpDisable")).toEqual([
      { outcome: "failure", user_id: mia.id, detail: { reason: "totp" } },
    ]);
  });

  test("the break-glass admin cannot turn it off or reset their own, and another admin cannot reset it", async () => {
    const workspace = await clockedWorkspace();
    const { secret } = await enroll(workspace, workspace.admin, adminPassword);
    passSteps(workspace.clock, 1);
    const off = await send(workspace.app, "DELETE", "/api/v1/me/totp", {
      as: workspace.admin,
      body: { code: codeAt(secret, workspace.clock.now) },
    });
    refusedWith(off, 403, "break-glass-protected");
    const ownReset = await send(
      workspace.app,
      "DELETE",
      `/api/v1/users/${await adminId(workspace)}/totp`,
      { as: workspace.admin },
    );
    refusedWith(ownReset, 403, "break-glass-protected");

    const ada = await addUser(workspace, "ada", "admin");
    const reset = await send(
      workspace.app,
      "DELETE",
      `/api/v1/users/${await adminId(workspace)}/totp`,
      { as: ada.credentials },
    );
    refusedWith(reset, 403, "break-glass-protected");
    expect(await totpStatus(workspace, workspace.admin)).toMatchObject({
      enabled: true,
    });
    expect(await auditRows(workspace, "totpDisable")).toEqual([]);
    expect(await auditRows(workspace, "totpReset")).toEqual([]);
  });
});

describe("an admin resetting two-factor authentication", () => {
  test("an admin turns off another person's two-factor authentication and the reset is audited with the admin, a member cannot, and an admin cannot reset their own this way", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const ada = await addUser(workspace, "ada", "admin");
    await enroll(workspace, mia.credentials, memberPassword);
    await enroll(workspace, ada.credentials, memberPassword);
    const reset = (id: string, as: Credentials) =>
      send(workspace.app, "DELETE", `/api/v1/users/${id}/totp`, { as });

    refusedWith(await reset(ada.id, mia.credentials), 403, "forbidden");
    refusedWith(await reset(ada.id, ada.credentials), 403, "forbidden");
    refusedWith(
      await reset(ada.id.toUpperCase(), ada.credentials),
      403,
      "forbidden",
    );
    expect(await totpStatus(workspace, ada.credentials)).toMatchObject({
      enabled: true,
    });

    expect((await reset(mia.id, ada.credentials)).status).toBe(204);
    expect(await totpStatus(workspace, mia.credentials)).toEqual(offStatus);
    const mias = { email: "mia@example.com", password: memberPassword };
    expect((await signIn(workspace.app, mias)).status).toBe(200);

    expect((await reset(mia.id, ada.credentials)).status).toBe(204);
    expect(await auditRows(workspace, "totpReset")).toEqual([
      { outcome: "success", user_id: mia.id, detail: {} },
    ]);
  });

  test("a reset by a person who loses the admin role while the request waits gets 403 and leaves two-factor authentication on", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const ada = await addUser(workspace, "ada", "admin");
    await enroll(workspace, mia.credentials, memberPassword);
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET role = 'member' WHERE actor_id = ${ada.id}`,
        ),
      request: () =>
        send(workspace.app, "DELETE", `/api/v1/users/${mia.id}/totp`, {
          as: ada.credentials,
        }),
    });
    refusedWith(sent, 403, "forbidden");
    expect(await totpStatus(workspace, mia.credentials)).toMatchObject({
      enabled: true,
    });
    expect(await auditRows(workspace, "totpReset")).toEqual([]);
  });

  test("resetting an unknown user answers 404", async () => {
    const workspace = await clockedWorkspace();
    const coder = await addAgent(workspace, "coder");
    for (const id of [randomUUID(), coder.id]) {
      const sent = await send(
        workspace.app,
        "DELETE",
        `/api/v1/users/${id}/totp`,
        { as: workspace.admin },
      );
      refusedWith(sent, 404, "not-found");
    }
  });

  test("GET /users says for each user whether two-factor authentication is on, and PATCH /users keeps answering a plain user", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    await enroll(workspace, workspace.admin, adminPassword);
    const listed = await send(workspace.app, "GET", "/api/v1/users", {
      as: workspace.admin,
    });
    const users = (listed.body as { data: unknown[] }).data.map((user) =>
      ListedUser.parse(user),
    );
    expect(
      Object.fromEntries(users.map((user) => [user.handle, user.totpEnabled])),
    ).toEqual({ root: true, mia: false });

    const patched = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${mia.id}`,
      {
        as: workspace.admin,
        body: { role: "admin" },
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.body).not.toHaveProperty("totpEnabled");
  });
});

const slow = { timeout: 120_000 };

test.each([
  ["POST", "/api/v1/me/totp/enrollment", "totpEnable"],
  ["DELETE", "/api/v1/me/totp", "totpDisable"],
  ["POST", "/api/v1/me/totp/recovery-codes", "recoveryCodesRegenerate"],
] as const)(
  "%s %s counts address failures across accounts independently of sign-in failures",
  async (method, path, action) => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia", "member", "mia@example.test");
    const checksPassword = action === "totpEnable";
    let wrong: object = { password: "Wrong password" };
    let right: object = { password: memberPassword };
    if (!checksPassword) {
      const { secret } = await enroll(
        workspace,
        mia.credentials,
        memberPassword,
      );
      passSteps(workspace.clock, 1);
      wrong = { code: wrongCode(secret, workspace.clock.now) };
      right = { code: codeAt(secret, workspace.clock.now) };
    }
    const peer = visitor(1);
    const signInPeer = visitor(2);
    await workspace.pool.query(
      `INSERT INTO auth_audit (action, outcome, user_id, ip, detail)
       SELECT action, 'failure', gen_random_uuid(), ip, jsonb_build_object('reason', reason)
       FROM (VALUES ($1::text, $2::inet, $3::text, $4::integer),
                    ('login', $5::inet, 'password', $6::integer)) AS seeded(action, ip, reason, failures)
       CROSS JOIN LATERAL generate_series(1, failures)`,
      [
        action,
        peer,
        checksPassword ? "password" : "totp",
        failureLimits.ip - 1,
        signInPeer,
        failureLimits.ip,
      ],
    );
    const attempt = (body: object, from: string) =>
      send(workspace.app, method, path, {
        as: mia.credentials,
        body,
        peer: from,
      });
    refusedWith(await attempt(wrong, peer), 401, "invalid-credentials");
    blocked(await attempt(right, "2001:db8:1::2"));
    expect(await auditRows(workspace, action)).toContainEqual({
      outcome: "denied",
      user_id: mia.id,
      detail: { reason: "too-many-attempts", limit: "ip" },
    });
    expect((await signIn(workspace.app, root, peer)).status).toBe(200);
    blocked(await signIn(workspace.app, root, signInPeer));
    expect((await attempt(right, signInPeer)).status).toBe(
      method === "DELETE" ? 204 : 200,
    );
  },
);

describe("the limit on wrong codes and wrong passwords for one account", () => {
  test("the account failure window excludes attempts that expire during a lock wait and timestamps new failures after the wait begins", async () => {
    const workspace = await clockedWorkspace();
    const userId = await adminId(workspace);
    let waitingAt: string | undefined;
    const sent = await requestDuringChange(workspace, {
      lock: (tx) => lockAccountFailureLimit(tx, userId),
      request: () =>
        send(workspace.app, "POST", "/api/v1/me/totp/enrollment", {
          as: workspace.admin,
          body: { password: "Wrong password" },
        }),
      beforeCommit: async (tx, waitingPid) => {
        const { rows } = await tx.execute<{ waiting_at: string }>(
          sql`SELECT clock_timestamp()::text AS waiting_at`,
        );
        waitingAt = one(rows).waiting_at;
        await tx.execute(sql`
          INSERT INTO auth_audit (action, outcome, user_id, detail, at)
          SELECT 'totpEnable', 'failure', ${userId}, '{"reason":"password"}',
            xact_start - make_interval(mins => ${failureWindowMinutes}) + interval '1 microsecond'
          FROM pg_stat_activity, generate_series(1, ${accountFailureLimit}::integer)
          WHERE pid = ${waitingPid}
        `);
      },
    });
    refusedWith(sent, 401, "invalid-credentials");
    const { rows } = await workspace.pool.query(
      `SELECT at > $2::timestamptz AS recorded_after_wait
       FROM auth_audit WHERE user_id = $1 AND action = 'totpEnable' AND outcome = 'failure'
       ORDER BY at DESC LIMIT 1`,
      [userId, waitingAt],
    );
    expect(rows).toEqual([{ recorded_after_wait: true }]);
  });

  test(
    "the eleventh wrong code within 15 minutes, each from a different address, answers 429 even when it is right, totp-required answers do not count, and the account signs in again once the window has passed",
    slow,
    async () => {
      const workspace = await clockedWorkspace();
      const { secret } = await enroll(
        workspace,
        workspace.admin,
        adminPassword,
      );
      passSteps(workspace.clock, 1);
      const wrong = wrongCode(secret, workspace.clock.now);
      const right = codeAt(secret, workspace.clock.now);

      for (let n = 0; n < accountFailureLimit; n++) {
        refusedWith(
          await signIn(workspace.app, root, visitor(100 + n)),
          401,
          "totp-required",
        );
        refusedWith(
          await signIn(workspace.app, { ...root, code: wrong }, visitor(n)),
          401,
          "invalid-credentials",
        );
      }
      blocked(
        await signIn(
          workspace.app,
          { ...root, code: right },
          visitor(accountFailureLimit),
        ),
      );
      expect(await lastLoginRow(workspace, root.email)).toEqual({
        outcome: "denied",
        user_id: await adminId(workspace),
        detail: {
          email: root.email,
          reason: "too-many-attempts",
          limit: "account-totp",
        },
      });
      refusedWith(await signIn(workspace.app, root), 401, "totp-required");

      await workspace.pool.query(
        "UPDATE auth_audit SET at = at - make_interval(mins => $1)",
        [failureWindowMinutes],
      );
      const signedIn = await signIn(workspace.app, { ...root, code: right });
      expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    },
  );

  test(
    "wrong codes at turning off, at regenerating, and at sign-in count toward one limit, which then refuses a right code at each of them",
    slow,
    async () => {
      const workspace = await clockedWorkspace();
      const mia = await addUser(workspace, "mia");
      const { secret } = await enroll(
        workspace,
        mia.credentials,
        memberPassword,
      );
      passSteps(workspace.clock, 1);
      const mias = { email: "mia@example.com", password: memberPassword };
      const turnOff = (code: string) =>
        send(workspace.app, "DELETE", "/api/v1/me/totp", {
          as: mia.credentials,
          body: { code },
        });
      const regenerate = (code: string) =>
        send(workspace.app, "POST", "/api/v1/me/totp/recovery-codes", {
          as: mia.credentials,
          body: { code },
        });
      const attempts = [
        turnOff,
        regenerate,
        (code: string) => signIn(workspace.app, { ...mias, code }),
      ];
      const wrong = wrongCode(secret, workspace.clock.now);
      for (let n = 0; n < accountFailureLimit; n++) {
        const attempt = attempts[n % attempts.length] ?? turnOff;
        refusedWith(await attempt(wrong), 401, "invalid-credentials");
      }

      const right = codeAt(secret, workspace.clock.now);
      for (const attempt of attempts) blocked(await attempt(right));
      expect(await totpStatus(workspace, mia.credentials)).toMatchObject({
        enabled: true,
        recoveryCodesRemaining: recoveryCodeCount,
      });
    },
  );

  test(
    "the eleventh wrong password at the start of an enrollment within 15 minutes answers 429 even when it is right, and does not block codes",
    slow,
    async () => {
      const workspace = await clockedWorkspace();
      const mia = await addUser(workspace, "mia");
      const ada = await addUser(workspace, "ada");
      const { secret } = await enroll(
        workspace,
        ada.credentials,
        memberPassword,
      );
      const start = (as: Credentials, password: string) =>
        send(workspace.app, "POST", "/api/v1/me/totp/enrollment", {
          as,
          body: { password },
        });
      for (const { credentials } of [mia, ada]) {
        for (let n = 0; n < accountFailureLimit; n++) {
          refusedWith(
            await start(credentials, "not the password"),
            401,
            "invalid-credentials",
          );
        }
        blocked(await start(credentials, memberPassword));
      }

      passSteps(workspace.clock, 1);
      const signedIn = await signIn(workspace.app, {
        email: "ada@example.com",
        password: memberPassword,
        code: codeAt(secret, workspace.clock.now),
      });
      expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    },
  );
});

describe("who may use the two-factor authentication routes", () => {
  test("an agent gets 403 humans-only from GET /me/totp, and a personal access token reads it but gets 403 session-required from every route that changes it", async () => {
    const workspace = await clockedWorkspace();
    const mia = await addUser(workspace, "mia");
    const coder = await addAgent(workspace, "coder");
    const agent = await agentToken(workspace, coder);
    refusedWith(
      await send(workspace.app, "GET", "/api/v1/me/totp", { as: agent }),
      403,
      "humans-only",
    );

    const token = await personalToken(workspace, workspace.admin, [
      "read",
      "admin",
    ]);
    const read = await send(workspace.app, "GET", "/api/v1/me/totp", {
      as: token,
    });
    expect([read.status, read.body]).toEqual([200, offStatus]);
    const changes: [string, string, unknown][] = [
      ["POST", "/api/v1/me/totp/enrollment", { password: adminPassword }],
      ["PUT", "/api/v1/me/totp", { enrollmentToken: "token", code: "123456" }],
      ["DELETE", "/api/v1/me/totp", { code: "123456" }],
      ["POST", "/api/v1/me/totp/recovery-codes", { code: "123456" }],
      ["DELETE", `/api/v1/users/${mia.id}/totp`, undefined],
    ];
    for (const [method, path, body] of changes) {
      const sent = await send(workspace.app, method, path, { as: token, body });
      refusedWith(sent, 403, "session-required");
    }
  });
});
