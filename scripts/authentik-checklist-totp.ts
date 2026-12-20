import { createHmac } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const stepMs = 30_000;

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

  async next(
    account: string,
    secret: Buffer,
    signal?: AbortSignal,
  ): Promise<string> {
    for (;;) {
      signal?.throwIfAborted();
      const now = Date.now();
      const step = totpStepAt(now);
      const last = this.lastSubmittedStep.get(account) ?? -1;
      if (step > last) {
        this.lastSubmittedStep.set(account, step);
        return totpCode(secret, step);
      }
      await pause(Math.min(stepMs, (last + 1) * stepMs - now), undefined, {
        signal,
      });
    }
  }
}
