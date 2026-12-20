import { createHmac } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const stepMs = 30_000;
const safetyMarginMs = 10_000;

export function decodeBase32(text: string): Buffer {
  const bytes: number[] = [];
  let carried = 0;
  let bits = 0;
  for (const character of text) {
    const value = base32Alphabet.indexOf(character);
    if (value < 0) throw new Error("Expected an unpadded base32 setup key.");
    carried = (carried << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((carried >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export function totpStepAt(timestampMs: number): number {
  return Math.floor(timestampMs / stepMs);
}

export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = mac.readUInt8(mac.length - 1) & 0x0f;
  const truncated = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(truncated % 1_000_000).padStart(6, "0");
}

export class TotpCodes {
  private readonly lastSubmittedStep = new Map<string, number>();
  private readonly refusedRoles = new Map<string, string>();
  private readonly now: () => number;
  private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly startingStep: number;

  constructor(
    now: () => number = Date.now,
    wait: (ms: number, signal?: AbortSignal) => Promise<void> = (ms, signal) =>
      pause(ms, undefined, { signal }),
  ) {
    this.now = now;
    this.wait = wait;
    this.startingStep = totpStepAt(now() - safetyMarginMs);
  }

  refuse(account: string, role: string): void {
    this.refusedRoles.set(account, role);
  }

  assertSignInAllowed(account: string): void {
    const role = this.refusedRoles.get(account);
    if (role !== undefined) {
      throw new Error(
        `Two-factor sign-in for ${role} stopped for this run after Resolay refused an authentication code.`,
      );
    }
  }

  async next(
    account: string,
    secret: Buffer,
    signal?: AbortSignal,
  ): Promise<string> {
    for (;;) {
      signal?.throwIfAborted();
      this.assertSignInAllowed(account);
      const now = this.now() - safetyMarginMs;
      const step = totpStepAt(now);
      const last = this.lastSubmittedStep.get(account) ?? this.startingStep;
      if (step > last) {
        this.lastSubmittedStep.set(account, step);
        return totpCode(secret, step);
      }
      await this.wait(Math.min(stepMs, (last + 1) * stepMs - now), signal);
    }
  }
}
