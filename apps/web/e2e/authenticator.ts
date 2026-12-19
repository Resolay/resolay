import { createHmac } from "node:crypto";
import { expect } from "@playwright/test";
import { enableTotpRoute, startTotpEnrollmentRoute } from "@resolay/schema";
import type { Reader } from "./people.ts";

const stepMilliseconds = 30_000;
const digits = 6;
const previousStepMargin = 5_000;
const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Bytes(text: string): Buffer {
  let bits = "";
  for (const character of text.replace(/\s/g, "").toUpperCase()) {
    const value = base32Alphabet.indexOf(character);
    if (value < 0) throw new Error(`${character} is not base32`);
    bits += value.toString(2).padStart(5, "0");
  }
  const bytes = bits.match(/.{8}/g) ?? [];
  return Buffer.from(bytes.map((byte) => Number.parseInt(byte, 2)));
}

function codeAt(key: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = (mac.at(-1) ?? 0) & 0x0f;
  const truncated = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(truncated % 10 ** digits).padStart(digits, "0");
}

function stepAt(milliseconds: number): number {
  return Math.floor(milliseconds / stepMilliseconds);
}

export type Authenticator = {
  nextCode(): Promise<string>;
  wrongCode(): string;
};

export function authenticatorFor(setupKey: string): Authenticator {
  const key = base32Bytes(setupKey);
  let lastUsed = Number.NEGATIVE_INFINITY;
  return {
    async nextCode() {
      const now = Date.now();
      const current = stepAt(now);
      const leftInCurrent = (current + 1) * stepMilliseconds - now;
      let step = Math.max(lastUsed + 1, current - 1);
      if (step === current - 1 && leftInCurrent < previousStepMargin) {
        step = current;
      }
      if (step > current) {
        await expect
          .poll(() => stepAt(Date.now()), {
            timeout: 2 * stepMilliseconds,
            intervals: [250],
          })
          .toBeGreaterThanOrEqual(step);
      }
      lastUsed = step;
      return codeAt(key, step);
    },
    wrongCode() {
      const current = stepAt(Date.now());
      const accepted = new Set(
        [-1, 0, 1, 2].map((offset) => codeAt(key, current + offset)),
      );
      for (let guess = 0; ; guess++) {
        const code = String(guess).padStart(digits, "0");
        if (!accepted.has(code)) return code;
      }
    },
  };
}

export async function turnOnTwoFactor(reader: Reader) {
  const enrollment = await reader.api.request(startTotpEnrollmentRoute, {
    body: { password: reader.credentials.password },
  });
  const authenticator = authenticatorFor(enrollment.secret);
  const { recoveryCodes } = await reader.api.request(enableTotpRoute, {
    body: {
      enrollmentToken: enrollment.enrollmentToken,
      code: await authenticator.nextCode(),
    },
  });
  return { authenticator, recoveryCodes };
}
