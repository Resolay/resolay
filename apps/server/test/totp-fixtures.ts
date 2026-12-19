import { RecoveryCodes, TotpEnrollment } from "@resolay/schema";
import { expect, onTestFinished } from "vitest";
import {
  base32Decode,
  type TotpSecret,
  totpCode,
  totpDigits,
  totpStepAt,
  totpStepSeconds,
} from "../src/auth/totp.ts";
import {
  appFor,
  type Credentials,
  type Sent,
  send,
  type TestApp,
} from "./client.ts";
import { closePool, createDatabase } from "./database.ts";
import { setUpWorkspace, type Workspace } from "./fixtures.ts";

export type Clock = { now: Date };

export type ClockedWorkspace = Workspace & { clock: Clock };

export async function clockedWorkspace(): Promise<ClockedWorkspace> {
  const testDatabase = await createDatabase();
  onTestFinished(() => closePool(testDatabase.pool));
  const workspace = await setUpWorkspace(testDatabase);
  const clock = { now: new Date("2026-12-19T09:00:00Z") };
  return {
    ...workspace,
    app: appFor(workspace, { now: () => clock.now }),
    clock,
  };
}

export function passSteps(clock: Clock, steps: number): void {
  clock.now = new Date(clock.now.getTime() + steps * totpStepSeconds * 1000);
}

export function codeAt(secret: string, at: Date, stepsLater = 0): string {
  return totpCode(
    base32Decode(secret) as TotpSecret,
    totpStepAt(at) + stepsLater,
  );
}

export function distinctCodesAt(
  clock: Clock,
  secret: string,
  stepsLater: number[],
): string[] {
  for (let waited = 0; waited < 10; waited++) {
    const codes = stepsLater.map((steps) => codeAt(secret, clock.now, steps));
    if (new Set(codes).size === codes.length) return codes;
    passSteps(clock, 1);
  }
  throw new Error("The codes of these steps kept colliding");
}

export function wrongCode(secret: string, at: Date): string {
  const accepted = [codeAt(secret, at, -1), codeAt(secret, at)];
  let candidate = 0;
  const digits = () => String(candidate).padStart(totpDigits, "0");
  while (accepted.includes(digits())) candidate++;
  return digits();
}

export type Enrolled = TotpEnrollment & RecoveryCodes;

export async function startEnrollment(
  { app }: Pick<ClockedWorkspace, "app">,
  as: Credentials,
  password: string,
): Promise<TotpEnrollment> {
  const sent = await send(app, "POST", "/api/v1/me/totp/enrollment", {
    as,
    body: { password },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return TotpEnrollment.parse(sent.body);
}

export async function enroll(
  workspace: ClockedWorkspace,
  as: Credentials,
  password: string,
): Promise<Enrolled> {
  const enrollment = await startEnrollment(workspace, as, password);
  const sent = await send(workspace.app, "PUT", "/api/v1/me/totp", {
    as,
    body: {
      enrollmentToken: enrollment.enrollmentToken,
      code: codeAt(enrollment.secret, workspace.clock.now),
    },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return { ...enrollment, ...RecoveryCodes.parse(sent.body) };
}

export function signIn(
  app: TestApp,
  attempt: { email: string; password: string; code?: string },
  peer?: string,
): Promise<Sent> {
  return send(app, "POST", "/api/v1/auth/login", {
    body: attempt,
    ...(peer === undefined ? {} : { peer }),
  });
}

export function visitor(n: number): string {
  return `2001:db8:${n.toString(16)}::1`;
}

export function refusedWith(sent: Sent, status: number, slug: string): void {
  expect([sent.status, sent.body], JSON.stringify(sent.body)).toMatchObject([
    status,
    { type: `urn:resolay:problem:${slug}` },
  ]);
}

export async function auditRows(
  { pool }: Pick<Workspace, "pool">,
  action: string,
): Promise<unknown[]> {
  const { rows } = await pool.query(
    "SELECT outcome, user_id, detail FROM auth_audit WHERE action = $1 ORDER BY id",
    [action],
  );
  return rows;
}
