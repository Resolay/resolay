import { type Problem, problemCatalog, problemType } from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { describe, expect, test } from "vitest";
import {
  groupedRecoveryCode,
  groupedSetupKey,
  recoveryCodesFile,
  recoveryCodesFileName,
  recoveryCodesLeft,
  recoveryCodesText,
  refusalOf,
  showsTwoFactorBanner,
  statusAfter,
  stoppedEnrollments,
  type TwoFactorWrite,
} from "./two-factor.ts";

function answered(
  slug: keyof typeof problemCatalog,
  extra: Partial<Problem> = {},
): ProblemError {
  return new ProblemError({
    type: problemType(slug),
    ...problemCatalog[slug],
    ...extra,
  });
}

const wrongCredentials = answered("invalid-credentials");
const alreadyOn = answered("totp-enabled");
const tooManyAttempts = answered("too-many-attempts");
const expiredEnrollment = answered("validation", {
  errors: [
    {
      in: "body",
      pointer: "/enrollmentToken",
      detail:
        "The enrollment token is expired, damaged, or another person's. Start the enrollment again.",
    },
  ],
});

describe("display", () => {
  test("the setup key reads in groups of four", () => {
    expect(groupedSetupKey("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXQ")).toBe(
      "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXQ",
    );
  });

  test("a recovery code reads as two groups of five joined by a hyphen", () => {
    expect(groupedRecoveryCode("k7m2qa4zrt")).toBe("k7m2q-a4zrt");
  });

  test("the copied recovery codes are one grouped code per line", () => {
    expect(recoveryCodesText(["k7m2qa4zrt", "p3xw9bn6dd"])).toBe(
      "k7m2q-a4zrt\np3xw9-bn6dd",
    );
  });

  test("the downloaded file names Resolay on its first line, then lists one grouped code per line", () => {
    expect(recoveryCodesFileName).toBe("resolay-recovery-codes.txt");
    expect(recoveryCodesFile(["k7m2qa4zrt", "p3xw9bn6dd"]).split("\n")).toEqual(
      ["Resolay recovery codes", "", "k7m2q-a4zrt", "p3xw9-bn6dd", ""],
    );
  });

  test("the remaining recovery codes are counted in the singular only for one", () => {
    expect([0, 1, 2, 10].map(recoveryCodesLeft)).toEqual([
      "0 recovery codes left",
      "1 recovery code left",
      "2 recovery codes left",
      "10 recovery codes left",
    ]);
  });
});

describe("showsTwoFactorBanner", () => {
  test.each([
    ["the break-glass admin with it off", true, { enabled: false }, true],
    ["the break-glass admin with it on", true, { enabled: true }, false],
    ["another person with it off", false, { enabled: false }, false],
    ["an unknown status, not guessed", true, undefined, false],
  ])("for %s, shows: %s", (_, breakGlass, status, shown) => {
    expect(showsTwoFactorBanner({ breakGlass }, status)).toBe(shown);
  });
});

describe("refusalOf", () => {
  const wrongCode =
    "Wrong code. Enter the code your authenticator app shows now.";
  const tooLong = answered("validation", {
    errors: [{ in: "body", pointer: "/code", detail: "Too long." }],
  });
  const offline = new Error("You're offline.");
  const wrong = wrongCredentials;
  const busy = tooManyAttempts;
  const wrongPassword = { kind: "field", message: "Wrong password." };
  const wrongNow = { kind: "field", message: wrongCode };
  const wrongOrRecovery = {
    kind: "field",
    message: "Wrong code. Enter a current code or an unused recovery code.",
  };
  const typed = { kind: "field", message: "Too long." };
  const stillBusy = { kind: "error", error: busy };
  const stillOffline = { kind: "error", error: offline };

  test.each<[TwoFactorWrite, string, Error | null, object | null]>([
    ["start", "no error", null, null],
    ["enable", "no error", null, null],
    ["regenerate", "no error", null, null],
    ["disable", "no error", null, null],
    ["start", "wrong", wrong, wrongPassword],
    ["enable", "wrong", wrong, wrongNow],
    ["regenerate", "wrong", wrong, wrongNow],
    ["disable", "wrong", wrong, wrongOrRecovery],
    ["disable", "typed field", tooLong, typed],
    ["start", "too many", busy, stillBusy],
    ["enable", "too many", busy, stillBusy],
    ["regenerate", "too many", busy, stillBusy],
    ["disable", "too many", busy, stillBusy],
    ["regenerate", "being offline", offline, stillOffline],
  ])("%s answers %s", (write, _, error, refusal) => {
    expect(refusalOf(write, error)).toEqual(refusal);
  });

  test("an expired enrollment stops the setup, which says to start again", () => {
    expect(refusalOf("enable", expiredEnrollment)).toEqual({
      kind: "stopped",
      step: "expired",
    });
    expect(stoppedEnrollments.expired).toEqual({
      message: "This setup expired. Start again.",
      action: "Start again",
    });
  });

  test("two-factor authentication turned on elsewhere stops the setup, which says it is already on and offers to continue", () => {
    expect(refusalOf("start", alreadyOn)).toEqual({
      kind: "stopped",
      step: "already-on",
    });
    expect(refusalOf("enable", alreadyOn)).toEqual({
      kind: "stopped",
      step: "already-on",
    });
    expect(stoppedEnrollments["already-on"]).toEqual({
      message: "Two-factor authentication is already on.",
      action: "Continue",
    });
  });
});

describe("statusAfter", () => {
  const codes = Array.from({ length: 10 }, (_, index) => `code${index}`);
  const turnedOn = new Date("2026-12-19T09:00:00Z");

  test("turning on shows it on since now with every issued recovery code left", () => {
    expect(statusAfter.enable(codes, turnedOn)).toEqual({
      enabled: true,
      createdAt: "2026-12-19T09:00:00.000Z",
      recoveryCodesRemaining: 10,
    });
  });

  test("regenerating keeps the date and shows every new recovery code left", () => {
    const shown = {
      ...statusAfter.enable(codes, turnedOn),
      recoveryCodesRemaining: 3,
    };
    expect(statusAfter.regenerate(shown, codes)).toEqual({
      ...shown,
      recoveryCodesRemaining: 10,
    });
    expect(statusAfter.regenerate(undefined, codes)).toBeUndefined();
  });

  test("finding it already on shows it on, with the date and count unknown until refreshed, and keeps a status that already says on", () => {
    expect(statusAfter.foundOn(statusAfter.disable())).toEqual({
      enabled: true,
      createdAt: null,
      recoveryCodesRemaining: null,
    });
    expect(statusAfter.foundOn(undefined)).toMatchObject({ enabled: true });
    const shown = statusAfter.enable(codes, turnedOn);
    expect(statusAfter.foundOn(shown)).toBe(shown);
  });

  test("turning off shows it off with no recovery codes", () => {
    expect(statusAfter.disable()).toEqual({
      enabled: false,
      createdAt: null,
      recoveryCodesRemaining: 0,
    });
  });
});
