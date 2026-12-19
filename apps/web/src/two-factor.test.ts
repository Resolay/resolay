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

const writes: TwoFactorWrite[] = ["start", "enable", "regenerate", "disable"];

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
  test("only the break-glass admin with two-factor authentication off sees the banner", () => {
    expect(showsTwoFactorBanner({ breakGlass: true }, { enabled: false })).toBe(
      true,
    );
    expect(showsTwoFactorBanner({ breakGlass: true }, { enabled: true })).toBe(
      false,
    );
    expect(
      showsTwoFactorBanner({ breakGlass: false }, { enabled: false }),
    ).toBe(false);
  });

  test("the banner waits for the two-factor status instead of guessing", () => {
    expect(showsTwoFactorBanner({ breakGlass: true }, undefined)).toBe(false);
  });
});

describe("refusalOf", () => {
  test("no error shows no refusal", () => {
    expect(writes.map((write) => refusalOf(write, null))).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  test("wrong credentials show on the field, as a wrong password while starting and as a wrong code after", () => {
    expect(writes.map((write) => refusalOf(write, wrongCredentials))).toEqual([
      { kind: "field", message: "Wrong password." },
      {
        kind: "field",
        message: "Wrong code. Enter the code your authenticator app shows now.",
      },
      {
        kind: "field",
        message: "Wrong code. Enter the code your authenticator app shows now.",
      },
      {
        kind: "field",
        message: "Wrong code. Enter a current code or an unused recovery code.",
      },
    ]);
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

describe("refusalOf for typed fields", () => {
  test("the server's detail about the typed field shows on that field", () => {
    const tooLong = answered("validation", {
      errors: [{ in: "body", pointer: "/code", detail: "Too long." }],
    });
    expect(refusalOf("disable", tooLong)).toEqual({
      kind: "field",
      message: "Too long.",
    });
  });

  test("anything else, such as too many attempts, falls through to the error alert", () => {
    expect(
      writes.map((write) => refusalOf(write, tooManyAttempts)?.kind),
    ).toEqual(["error", "error", "error", "error"]);
    const offline = new Error("You're offline.");
    expect(refusalOf("regenerate", offline)).toEqual({
      kind: "error",
      error: offline,
    });
  });
});
