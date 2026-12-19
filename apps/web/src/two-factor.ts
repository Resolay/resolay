import type { TotpEnrollment, TotpStatus, User } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { fieldErrors } from "./forms.ts";

export type StoppedEnrollment = "expired" | "already-on";

export type Enrollment =
  | { step: "password" }
  | { step: "confirm"; enrollment: TotpEnrollment }
  | { step: "recovery-codes"; recoveryCodes: string[] }
  | { step: StoppedEnrollment };

export const stoppedEnrollments: Record<
  StoppedEnrollment,
  { message: string; action: string }
> = {
  expired: {
    message: "This setup expired. Start again.",
    action: "Start again",
  },
  "already-on": {
    message: "Two-factor authentication is already on.",
    action: "Continue",
  },
};

export type ShownTotpStatus = Omit<TotpStatus, "recoveryCodesRemaining"> & {
  recoveryCodesRemaining: number | null;
};

export const statusAfter = {
  enable: (recoveryCodes: readonly string[], at: Date): TotpStatus => ({
    enabled: true,
    createdAt: at.toISOString(),
    recoveryCodesRemaining: recoveryCodes.length,
  }),
  regenerate: (
    shown: ShownTotpStatus | undefined,
    recoveryCodes: readonly string[],
  ): ShownTotpStatus | undefined =>
    shown && { ...shown, recoveryCodesRemaining: recoveryCodes.length },
  foundOn: (shown: ShownTotpStatus | undefined): ShownTotpStatus =>
    shown?.enabled
      ? shown
      : { enabled: true, createdAt: null, recoveryCodesRemaining: null },
  disable: (): TotpStatus => ({
    enabled: false,
    createdAt: null,
    recoveryCodesRemaining: 0,
  }),
};

function inGroups(text: string, size: number, separator: string): string {
  return (text.match(new RegExp(`.{1,${size}}`, "g")) ?? []).join(separator);
}

export function groupedSetupKey(secret: string): string {
  return inGroups(secret, 4, " ");
}

export function groupedRecoveryCode(code: string): string {
  return inGroups(code, 5, "-");
}

export function recoveryCodesText(codes: readonly string[]): string {
  return codes.map(groupedRecoveryCode).join("\n");
}

export const recoveryCodesFileName = "resolay-recovery-codes.txt";

export function recoveryCodesFile(codes: readonly string[]): string {
  return `Resolay recovery codes\n\n${recoveryCodesText(codes)}\n`;
}

export function recoveryCodesLeft(count: number): string {
  return count === 1 ? "1 recovery code left" : `${count} recovery codes left`;
}

export function showsTwoFactorBanner(
  me: Pick<User, "breakGlass">,
  totp: Pick<TotpStatus, "enabled"> | undefined,
): boolean {
  return me.breakGlass && totp !== undefined && !totp.enabled;
}

export type TwoFactorWrite = "start" | "enable" | "regenerate" | "disable";

export type Refusal =
  | { kind: "field"; message: string }
  | { kind: "stopped"; step: StoppedEnrollment }
  | { kind: "error"; error: Error };

const wrongTotpCode =
  "Wrong code. Enter the code your authenticator app shows now.";

const refusedField: Record<TwoFactorWrite, { pointer: string; wrong: string }> =
  {
    start: { pointer: "/password", wrong: "Wrong password." },
    enable: { pointer: "/code", wrong: wrongTotpCode },
    regenerate: { pointer: "/code", wrong: wrongTotpCode },
    disable: {
      pointer: "/code",
      wrong: "Wrong code. Enter a current code or an unused recovery code.",
    },
  };

export function refusalOf(
  write: TwoFactorWrite,
  error: Error | null,
): Refusal | null {
  if (error === null) return null;
  const field = refusedField[write];
  if (isProblem(error, "invalid-credentials")) {
    return { kind: "field", message: field.wrong };
  }
  if (isProblem(error, "totp-enabled")) {
    return { kind: "stopped", step: "already-on" };
  }
  const invalid = fieldErrors(error);
  if (invalid.has("/enrollmentToken")) {
    return { kind: "stopped", step: "expired" };
  }
  const detail = invalid.get(field.pointer);
  return detail === undefined
    ? { kind: "error", error }
    : { kind: "field", message: detail };
}
