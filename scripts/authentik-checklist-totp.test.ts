import { setTimeout as pause } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import {
  decodeBase32,
  TotpCodes,
  totpCode,
  totpStepAt,
} from "./authentik-checklist-totp.ts";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const secret = Buffer.from("12345678901234567890");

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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(59_000);
  const wait = vi.mocked(pause).mockImplementation(async (ms = 0) => {
    vi.setSystemTime(Date.now() + ms);
    return undefined;
  });
  const codes = new TotpCodes();
  expect(await codes.next("first", secret)).toBe(totpCode(secret, 1));
  expect(await codes.next("second", secret)).toBe(totpCode(secret, 1));
  expect(wait).not.toHaveBeenCalled();
  expect(await codes.next("first", secret)).toBe(totpCode(secret, 2));
  expect(wait).toHaveBeenLastCalledWith(1_000, undefined, {
    signal: undefined,
  });
  vi.setSystemTime(59_000);
  expect(await codes.next("first", secret)).toBe(totpCode(secret, 3));
  expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1_000, 30_000, 1_000]);
});
