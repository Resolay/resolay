import type { ComponentProps } from "react";
import { TextField } from "./text-field.tsx";

const codeFields = {
  totp: { label: "6-digit code", inputMode: "numeric", maxLength: 16 },
  "totp-or-recovery-code": {
    label: "Authentication code",
    hint: "The 6-digit code from your authenticator app, or a recovery code.",
    autoCapitalize: "none",
    autoCorrect: "off",
    spellCheck: false,
    maxLength: 64,
  },
} satisfies Record<string, ComponentProps<typeof TextField>>;

export function CodeField({
  accepts,
  ...field
}: Omit<ComponentProps<typeof TextField>, "label"> & {
  accepts: keyof typeof codeFields;
}) {
  return (
    <TextField
      name="code"
      type="text"
      required
      autoComplete="one-time-code"
      {...codeFields[accepts]}
      {...field}
    />
  );
}
