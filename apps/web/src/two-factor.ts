import type { TotpEnrollment, TotpStatus, User } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { fieldErrors } from "./forms.ts";

export type Enrollment =
  | { step: "password" }
  | { step: "confirm"; enrollment: TotpEnrollment }
  | { step: "recovery-codes"; recoveryCodes: string[] };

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
  | { kind: "notice"; message: string }
  | { kind: "expired"; message: string }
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
    return {
      kind: "notice",
      message: "Two-factor authentication is already on.",
    };
  }
  const invalid = fieldErrors(error);
  if (invalid.has("/enrollmentToken")) {
    return { kind: "expired", message: "This setup expired. Start again." };
  }
  const detail = invalid.get(field.pointer);
  return detail === undefined
    ? { kind: "error", error }
    : { kind: "field", message: detail };
}
