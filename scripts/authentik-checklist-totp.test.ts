import { expect, test, vi } from "vitest";
import {
  decodeBase32,
  TotpCodes,
  totpCode,
  totpStepAt,
} from "./authentik-checklist-totp.ts";

const secret = Buffer.from("12345678901234567890");

function clockAt(timestamp: number) {
  let now = timestamp;
  const wait = vi.fn(async (ms: number) => {
    now += ms;
  });
  return {
    now: () => now,
    set: (ms: number) => {
      now = ms;
    },
    wait,
  };
}

test.each([
  [59, "287082"],
  [1111111109, "081804"],
  [1111111111, "050471"],
  [1234567890, "005924"],
  [2000000000, "279037"],
  [20000000000, "353130"],
])(
  "matches the six least significant digits of the RFC 6238 SHA-1 vector at %i seconds",
  (seconds, expected) => {
    expect(totpCode(secret, totpStepAt(seconds * 1000))).toBe(expected);
  },
);

test("decodes Resolay's unpadded base32 alphabet", () => {
  expect(decodeBase32("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ")).toEqual(secret);
  expect(decodeBase32("MZXW6YTBOI").toString()).toBe("foobar");
  expect(decodeBase32("777Q")).toEqual(Buffer.from([0xff, 0xff]));
  expect(() => decodeBase32("0128")).toThrow(
    "Expected an unpadded base32 setup key.",
  );
});

test("waits for a later step even when the clock goes back and tracks accounts independently", async () => {
  const clock = clockAt(39_000);
  const codes = new TotpCodes(clock.now, clock.wait);
  expect(await codes.next("first", secret)).toBe(totpCode(secret, 1));
  expect(await codes.next("second", secret)).toBe(totpCode(secret, 1));
  expect(clock.wait.mock.calls.map(([ms]) => ms)).toEqual([1_000]);
  expect(await codes.next("first", secret)).toBe(totpCode(secret, 2));
  clock.set(69_000);
  expect(await codes.next("first", secret)).toBe(totpCode(secret, 3));
  expect(clock.wait.mock.calls.map(([ms]) => ms)).toEqual([
    1_000, 30_000, 30_000, 1_000,
  ]);
});

test("waits until the server has reached the new step even when the local clock is ten seconds ahead", async () => {
  const clock = clockAt(59_000);
  const codes = new TotpCodes(clock.now, clock.wait);
  clock.set(60_000);
  const code = await codes.next("admin", secret);
  const serverStep = totpStepAt(clock.now() - 10_000);
  expect(clock.wait.mock.calls.map(([ms]) => ms)).toEqual([10_000]);
  expect(serverStep).toBe(2);
  expect(code).toBe(totpCode(secret, serverStep));
});

test("a second run started in the same step waits past the code used by the first run", async () => {
  const clock = clockAt(69_000);
  const firstRun = new TotpCodes(clock.now, clock.wait);
  expect(await firstRun.next("admin", secret)).toBe(totpCode(secret, 2));
  const secondRun = new TotpCodes(clock.now, clock.wait);
  expect(await secondRun.next("admin", secret)).toBe(totpCode(secret, 3));
  expect(await secondRun.next("member", secret)).toBe(totpCode(secret, 3));
  expect(clock.wait.mock.calls.map(([ms]) => ms)).toEqual([1_000, 30_000]);
});
