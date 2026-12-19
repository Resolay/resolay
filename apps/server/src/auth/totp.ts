import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { one, type Transaction } from "../db/client.ts";
import {
  appUser,
  userRecoveryCode,
  userTotp,
  userTotpEnrollment,
} from "../db/schema.ts";
import { open, type SecretKey, seal } from "../secret-box.ts";
import { sha256 } from "./secrets.ts";

export const totpDigits = 6;
export const totpStepSeconds = 30;
export const totpSecretBytes = 20;
const totpAcceptedPreviousSteps = 1;
const firstTotpStep = 1;
export const enrollmentLifetimeMinutes = 10;
export const recoveryCodeCount = 10;
const recoveryCodeLength = 10;
const issuer = "Resolay";
const enrollmentPurpose = "totp-enrollment";

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const base32Bits = 5;
const bitsCarried = 0xffff;

export function base32Encode(bytes: Uint8Array): string {
  let encoded = "";
  let carried = 0;
  let bits = 0;
  for (const byte of bytes) {
    carried = ((carried << 8) | byte) & bitsCarried;
    bits += 8;
    while (bits >= base32Bits) {
      bits -= base32Bits;
      encoded += base32Alphabet.charAt((carried >> bits) & 31);
    }
  }
  if (bits > 0) {
    encoded += base32Alphabet.charAt((carried << (base32Bits - bits)) & 31);
  }
  return encoded;
}

export function base32Decode(text: string): Buffer {
  const bytes: number[] = [];
  let carried = 0;
  let bits = 0;
  for (const character of text) {
    const value = base32Alphabet.indexOf(character);
    if (value < 0) throw new Error("Not an unpadded uppercase base32 string");
    carried = ((carried << base32Bits) | value) & bitsCarried;
    bits += base32Bits;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((carried >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export type TotpSecret = Buffer & { readonly __brand: "TotpSecret" };

export type TotpCode = string & { readonly __brand: "TotpCode" };

type SubmittedCode =
  | { kind: "totp"; code: TotpCode }
  | { kind: "recoveryCode"; code: string };

export type SecondFactor = SubmittedCode["kind"];

export const anySecondFactor: readonly SecondFactor[] = [
  "totp",
  "recoveryCode",
];

export function newTotpSecret(): TotpSecret {
  return randomBytes(totpSecretBytes) as TotpSecret;
}

export function totpStepAt(at: Date): number {
  return Math.floor(at.getTime() / 1000 / totpStepSeconds);
}

export function totpCode(secret: TotpSecret, step: number): TotpCode {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = mac.readUInt8(mac.length - 1) & 0x0f;
  const truncated = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(truncated % 10 ** totpDigits).padStart(
    totpDigits,
    "0",
  ) as TotpCode;
}

function matchingStep(
  secret: TotpSecret,
  code: TotpCode,
  now: Date,
): number | null {
  const submitted = Buffer.from(code);
  const current = totpStepAt(now);
  let matched: number | null = null;
  for (
    let step = Math.max(firstTotpStep, current - totpAcceptedPreviousSteps);
    step <= current;
    step++
  ) {
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), submitted)) {
      matched = step;
    }
  }
  return matched;
}

const totpCodePattern = new RegExp(`^[0-9]{${totpDigits}}$`);

function classifyCode(submitted: string): SubmittedCode {
  const stripped = submitted.replace(/[\s-]/g, "");
  return totpCodePattern.test(stripped)
    ? { kind: "totp", code: stripped as TotpCode }
    : { kind: "recoveryCode", code: stripped.toLowerCase() };
}

export function confirmedStep(
  secret: TotpSecret,
  submitted: string,
  now: Date,
): number | null {
  const code = classifyCode(submitted);
  return code.kind === "totp" ? matchingStep(secret, code.code, now) : null;
}

export function otpauthUri(email: string, secret: TotpSecret): string {
  return `otpauth://totp/${issuer}:${encodeURIComponent(email)}?secret=${base32Encode(secret)}&issuer=${issuer}`;
}

function newRecoveryCodes(): string[] {
  return Array.from({ length: recoveryCodeCount }, () =>
    Array.from(randomBytes(recoveryCodeLength), (byte) =>
      base32Alphabet.charAt(byte & 31),
    )
      .join("")
      .toLowerCase(),
  );
}

const base32SecretLength = Math.ceil((totpSecretBytes * 8) / base32Bits);

export type EnrollingPerson = { userId: string; enrollmentCount: number };

const EnrollmentToken = z.object({
  purpose: z.literal(enrollmentPurpose),
  userId: z.string(),
  enrollmentCount: z.number().int(),
  secret: z.string().regex(new RegExp(`^[A-Z2-7]{${base32SecretLength}}$`)),
  expiresAt: z.number(),
});
type EnrollmentToken = z.infer<typeof EnrollmentToken>;

export function issueEnrollmentToken(
  key: SecretKey,
  person: EnrollingPerson,
  secret: TotpSecret,
  now: Date,
): string {
  const token: EnrollmentToken = {
    purpose: enrollmentPurpose,
    ...person,
    secret: base32Encode(secret),
    expiresAt: now.getTime() + enrollmentLifetimeMinutes * 60 * 1000,
  };
  return seal(key, JSON.stringify(token)).toString("base64url");
}

function openedEnrollmentToken(
  key: SecretKey,
  token: string,
): EnrollmentToken | null {
  try {
    const parsed = EnrollmentToken.safeParse(
      JSON.parse(open(key, Buffer.from(token, "base64url"))),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function openEnrollmentToken(
  key: SecretKey,
  token: string,
  person: EnrollingPerson,
  now: Date,
): TotpSecret | null {
  const opened = openedEnrollmentToken(key, token);
  return opened &&
    opened.userId === person.userId &&
    opened.enrollmentCount === person.enrollmentCount &&
    opened.expiresAt > now.getTime()
    ? (base32Decode(opened.secret) as TotpSecret)
    : null;
}

export type EnrolledTotp = { userId: string; sealedSecret: Buffer };

export async function lockEnrolledTotp(
  tx: Transaction,
  userId: string,
): Promise<EnrolledTotp | null> {
  const [enrolled] = await tx
    .select({ userId: userTotp.userId, sealedSecret: userTotp.secret })
    .from(userTotp)
    .where(eq(userTotp.userId, userId))
    .for("update");
  return enrolled ?? null;
}

async function storeRecoveryCodes(
  tx: Transaction,
  userId: string,
): Promise<string[]> {
  const codes = newRecoveryCodes();
  await tx
    .insert(userRecoveryCode)
    .values(codes.map((code) => ({ userId, codeHash: sha256(code) })));
  return codes;
}

export async function enableTotp(
  tx: Transaction,
  key: SecretKey,
  userId: string,
  secret: TotpSecret,
  step: number,
): Promise<string[] | null> {
  const [enabled] = await tx
    .insert(userTotp)
    .values({
      userId,
      secret: seal(key, base32Encode(secret)),
      lastUsedStep: step,
    })
    .onConflictDoNothing()
    .returning({ userId: userTotp.userId });
  if (!enabled) return null;
  await tx
    .insert(userTotpEnrollment)
    .values({ userId, completedCount: 1 })
    .onConflictDoUpdate({
      target: userTotpEnrollment.userId,
      set: { completedCount: sql`${userTotpEnrollment.completedCount} + 1` },
    });
  return storeRecoveryCodes(tx, userId);
}

export function enrollmentCountOf(userId: string) {
  return sql<number>`coalesce((SELECT ${userTotpEnrollment.completedCount} FROM ${userTotpEnrollment} WHERE ${userTotpEnrollment.userId} = ${userId}), 0)`;
}

export async function lockTotpAccount(
  tx: Transaction,
  userId: string,
): Promise<void> {
  await tx
    .select({ userId: appUser.actorId })
    .from(appUser)
    .where(eq(appUser.actorId, userId))
    .for("no key update");
}

export async function lockEnrollmentState(
  tx: Transaction,
  userId: string,
): Promise<{ person: EnrollingPerson; enabled: boolean }> {
  await lockTotpAccount(tx, userId);
  const { enrollmentCount, enabled } = one(
    await tx
      .select({
        enrollmentCount: enrollmentCountOf(userId),
        enabled: sql<boolean>`EXISTS (SELECT 1 FROM ${userTotp} WHERE ${userTotp.userId} = ${userId})`,
      })
      .from(appUser)
      .where(eq(appUser.actorId, userId)),
  );
  return { person: { userId, enrollmentCount }, enabled };
}

export async function replaceRecoveryCodes(
  tx: Transaction,
  userId: string,
): Promise<string[]> {
  await tx.delete(userRecoveryCode).where(eq(userRecoveryCode.userId, userId));
  return storeRecoveryCodes(tx, userId);
}

export async function turnOffTotp(
  tx: Transaction,
  userId: string,
): Promise<boolean> {
  await lockTotpAccount(tx, userId);
  const deleted = await tx
    .delete(userTotp)
    .where(eq(userTotp.userId, userId))
    .returning({ userId: userTotp.userId });
  return deleted.length > 0;
}

async function spendTotpCode(
  tx: Transaction,
  key: SecretKey,
  enrolled: EnrolledTotp,
  code: TotpCode,
  now: Date,
): Promise<boolean> {
  const secret = base32Decode(open(key, enrolled.sealedSecret)) as TotpSecret;
  const step = matchingStep(secret, code, now);
  if (step === null) return false;
  const spent = await tx
    .update(userTotp)
    .set({ lastUsedStep: step })
    .where(
      and(
        eq(userTotp.userId, enrolled.userId),
        lt(userTotp.lastUsedStep, step),
      ),
    )
    .returning({ userId: userTotp.userId });
  return spent.length > 0;
}

async function spendRecoveryCode(
  tx: Transaction,
  userId: string,
  code: string,
): Promise<boolean> {
  const spent = await tx
    .delete(userRecoveryCode)
    .where(
      and(
        eq(userRecoveryCode.userId, userId),
        eq(userRecoveryCode.codeHash, sha256(code)),
      ),
    )
    .returning({ userId: userRecoveryCode.userId });
  return spent.length > 0;
}

export async function spendSecondFactor(
  tx: Transaction,
  key: SecretKey,
  enrolled: EnrolledTotp,
  submitted: string,
  now: Date,
  accepted: readonly SecondFactor[],
): Promise<SecondFactor | null> {
  const code = classifyCode(submitted);
  if (!accepted.includes(code.kind)) return null;
  switch (code.kind) {
    case "totp":
      return (await spendTotpCode(tx, key, enrolled, code.code, now))
        ? "totp"
        : null;
    case "recoveryCode":
      return (await spendRecoveryCode(tx, enrolled.userId, code.code))
        ? "recoveryCode"
        : null;
  }
}
