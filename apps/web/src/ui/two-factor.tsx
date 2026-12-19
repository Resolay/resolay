import {
  enableTotpRoute,
  startTotpEnrollmentRoute,
  type TotpEnrollment,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { type ComponentProps, type ReactNode, useMemo } from "react";
import { api, totpQuery } from "../api.ts";
import { textOf } from "../forms.ts";
import { qrCodeOf } from "../qr-code.ts";
import {
  type Enrollment,
  groupedRecoveryCode,
  groupedSetupKey,
  type Refusal,
  recoveryCodesFile,
  recoveryCodesFileName,
  recoveryCodesText,
  refusalOf,
} from "../two-factor.ts";
import { Button, buttonStyles } from "./button.tsx";
import { CopyButton } from "./copy-button.tsx";
import { ErrorAlert, FormAlert } from "./form-alert.tsx";
import { TextField } from "./text-field.tsx";
import { useFocusOnMount } from "./use-focus-on-mount.ts";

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

const totpWriteKey = ["totp-write"];

const staysOpen = {
  onEscapeKeyDown: (event: Event) => event.preventDefault(),
  onInteractOutside: (event: Event) => event.preventDefault(),
};

export function useStaysOpenWhile(showsRecoveryCodes: boolean) {
  const answerPending = useIsMutating({ mutationKey: totpWriteKey }) > 0;
  return showsRecoveryCodes || answerPending ? staysOpen : {};
}

export function useTotpWrite<Input, Output>(
  write: (input: Input) => Promise<Output>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: totpWriteKey,
    mutationFn: write,
    gcTime: 0,
    onSettled: (_answer, error) =>
      error === null || isProblem(error, "totp-enabled")
        ? queryClient.invalidateQueries({
            queryKey: totpQuery.queryKey,
            exact: true,
          })
        : undefined,
  });
}

export function CodeForm({
  accepts,
  refusal,
  pending,
  submit,
  onCode,
  onStartAgain,
  children,
}: {
  accepts: keyof typeof codeFields;
  refusal: Refusal | null;
  pending: boolean;
  submit: string;
  onCode: (code: string) => void;
  onStartAgain?: () => void;
  children?: ReactNode;
}) {
  const code = useFocusOnMount<HTMLInputElement>();
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onCode(textOf(new FormData(event.currentTarget), "code"));
      }}
    >
      <TextField
        ref={code}
        name="code"
        type="text"
        required
        pattern=".*\S.*"
        autoComplete="one-time-code"
        {...codeFields[accepts]}
        error={refusal?.kind === "field" ? refusal.message : undefined}
      />
      <RefusalAlert refusal={refusal} onStartAgain={onStartAgain} />
      <Button type="submit" variant="primary" disabled={pending}>
        {submit}
      </Button>
      {children}
    </form>
  );
}

function RefusalAlert({
  refusal,
  onStartAgain,
}: {
  refusal: Refusal | null;
  onStartAgain: (() => void) | undefined;
}) {
  switch (refusal?.kind) {
    case "notice":
      return <FormAlert>{refusal.message}</FormAlert>;
    case "expired":
      return (
        <FormAlert>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {refusal.message}
            <Button onClick={onStartAgain}>Start again</Button>
          </div>
        </FormAlert>
      );
    case "error":
      return <ErrorAlert error={refusal.error} />;
    default:
      return null;
  }
}

export type Heading = { title: string; description?: string };

export const recoveryCodesHeading: Heading = {
  title: "Save your recovery codes",
  description:
    "Each recovery code signs you in once if you lose your authenticator app. You will not see them again.",
};

export function EnrollmentFlow({
  enrollment,
  onChange,
  onDone,
}: {
  enrollment: Enrollment;
  onChange: (next: Enrollment) => void;
  onDone: () => void;
}) {
  switch (enrollment.step) {
    case "password":
      return <PasswordStep onChange={onChange} />;
    case "confirm":
      return (
        <ConfirmStep enrollment={enrollment.enrollment} onChange={onChange} />
      );
    case "recovery-codes":
      return <RecoveryCodes codes={enrollment.recoveryCodes} onDone={onDone} />;
  }
}

function PasswordStep({ onChange }: { onChange: (next: Enrollment) => void }) {
  const password = useFocusOnMount<HTMLInputElement>();
  const start = useTotpWrite((password: string) =>
    api.request(startTotpEnrollmentRoute, { body: { password } }),
  );
  const refusal = refusalOf("start", start.error);
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate(textOf(new FormData(event.currentTarget), "password"), {
          onSuccess: (enrollment) => onChange({ step: "confirm", enrollment }),
        });
      }}
    >
      <TextField
        ref={password}
        label="Password"
        name="password"
        type="password"
        required
        autoComplete="current-password"
        error={refusal?.kind === "field" ? refusal.message : undefined}
      />
      <RefusalAlert refusal={refusal} onStartAgain={undefined} />
      <Button type="submit" variant="primary" disabled={start.isPending}>
        Continue
      </Button>
    </form>
  );
}

function ConfirmStep({
  enrollment,
  onChange,
}: {
  enrollment: TotpEnrollment;
  onChange: (next: Enrollment) => void;
}) {
  const enable = useTotpWrite((code: string) =>
    api.request(enableTotpRoute, {
      body: { enrollmentToken: enrollment.enrollmentToken, code },
    }),
  );
  return (
    <div className="grid gap-4">
      <p>
        Scan the QR code with your authenticator app, or enter the setup key by
        hand. Then enter the 6-digit code the app shows.
      </p>
      <AuthenticatorQrCode uri={enrollment.otpauthUri} />
      <SetupKey secret={enrollment.secret} />
      <CodeForm
        accepts="totp"
        refusal={refusalOf("enable", enable.error)}
        pending={enable.isPending}
        submit="Turn on"
        onCode={(code) =>
          enable.mutate(code, {
            onSuccess: ({ recoveryCodes }) =>
              onChange({ step: "recovery-codes", recoveryCodes }),
          })
        }
        onStartAgain={() => onChange({ step: "password" })}
      />
    </div>
  );
}

function AuthenticatorQrCode({ uri }: { uri: string }) {
  const { size, path } = useMemo(() => qrCodeOf(uri), [uri]);
  return (
    <svg
      role="img"
      aria-label="QR code for your authenticator app"
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-48 max-w-full justify-self-center rounded-md"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

function SetupKey({ secret }: { secret: string }) {
  return (
    <figure className="grid gap-1.5">
      <figcaption className="text-[13px] font-medium">Setup key</figcaption>
      <div className="flex items-center gap-2 rounded-md border border-line bg-hover/60 px-3 py-1.5">
        <code className="min-w-0 flex-1 break-words font-mono text-[13px]">
          {groupedSetupKey(secret)}
        </code>
        <CopyButton label="Copy setup key" value={secret} />
      </div>
    </figure>
  );
}

export function RecoveryCodes({
  codes,
  onDone,
}: {
  codes: readonly string[];
  onDone: () => void;
}) {
  const list = useFocusOnMount<HTMLUListElement>();
  return (
    <div className="grid gap-4">
      <ul
        ref={list}
        tabIndex={-1}
        aria-label="Recovery codes"
        className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md border border-line bg-hover/60 px-3 py-2 font-mono text-[13px]"
      >
        {codes.map((code) => (
          <li key={code}>{groupedRecoveryCode(code)}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <CopyButton
          label="Copy recovery codes"
          value={recoveryCodesText(codes)}
        />
        <a
          download={recoveryCodesFileName}
          href={`data:text/plain;charset=utf-8,${encodeURIComponent(recoveryCodesFile(codes))}`}
          className={buttonStyles("secondary")}
        >
          Download
        </a>
      </div>
      <Button variant="primary" onClick={onDone}>
        I saved my recovery codes
      </Button>
    </div>
  );
}
