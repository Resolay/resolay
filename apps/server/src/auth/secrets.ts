import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";

export const passwordHashOptions = {
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, passwordHashOptions);
}

export function verifyPassword(
  passwordHash: string,
  password: string,
): Promise<boolean> {
  return verify(passwordHash, password);
}

let unknownUserHash: Promise<string> | undefined;
export function passwordHashForUnknownUser(): Promise<string> {
  unknownUserHash ??= hashPassword("resolay-unknown-user-password");
  return unknownUserHash;
}

export function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function sameHash(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function randomUrlToken(): string {
  return randomBytes(32).toString("base64url");
}

const base62Alphabet =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const base62Length = 43;

export function base62(bytes: Uint8Array): string {
  let value = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let digits = "";
  while (value > 0n) {
    digits = base62Alphabet[Number(value % 62n)] + digits;
    value /= 62n;
  }
  return digits.padStart(base62Length, "0");
}

export function randomBase62(): string {
  return base62(randomBytes(32));
}
