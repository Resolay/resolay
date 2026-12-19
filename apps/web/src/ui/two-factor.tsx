import {
  enableTotpRoute,
  startTotpEnrollmentRoute,
  type TotpEnrollment,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { api, totpQuery, usersQuery } from "../api.ts";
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
import { Button } from "./button.tsx";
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

export type TwoFactorHold = {
  answerOnItsWay: RefObject<boolean>;
  release: () => void;
  dialogEvents: {
    onEscapeKeyDown: (event: Event) => void;
    onInteractOutside: (event: Event) => void;
  };
};

export function useTwoFactorHold(showsRecoveryCodes: boolean): TwoFactorHold {
  const answerOnItsWay = useRef(false);
  const released = useRef(false);
  const holds = () =>
    answerOnItsWay.current || (showsRecoveryCodes && !released.current);
  useBlocker({ shouldBlockFn: holds, enableBeforeUnload: holds });
  const stayOpen = (event: Event) => {
    if (holds()) event.preventDefault();
  };
  return {
    answerOnItsWay,
    release: () => {
      released.current = true;
    },
    dialogEvents: { onEscapeKeyDown: stayOpen, onInteractOutside: stayOpen },
  };
}

const shownTwoFactorState = [totpQuery.queryKey, usersQuery.queryKey];

export function useTotpWrite<Input, Output>(
  hold: TwoFactorHold,
  write: (input: Input) => Promise<Output>,
) {
  const queryClient = useQueryClient();
  const { mutate, error, isPending } = useMutation({
    mutationFn: write,
    gcTime: 0,
    onSettled: (_answer, error) => {
      hold.answerOnItsWay.current = false;
      if (error !== null && !isProblem(error, "totp-enabled")) return;
      for (const queryKey of shownTwoFactorState) {
        void queryClient.invalidateQueries({ queryKey, exact: true });
      }
    },
  });
  return {
    error,
    isPending,
    submit(input: Input, onSuccess: (answer: Output) => void) {
      if (hold.answerOnItsWay.current) return;
      hold.answerOnItsWay.current = true;
      mutate(input, { onSuccess });
    },
  };
}

function useFieldFocusedAtFirstAndWhenRefused(
  pending: boolean,
  refused: boolean,
) {
  const field = useFocusOnMount<HTMLInputElement>();
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !pending && refused) field.current?.focus();
    wasPending.current = pending;
  }, [pending, refused, field]);
  return field;
}

type RefusalActions = {
  onStartAgain?: (() => void) | undefined;
  onAlreadyOn?: (() => void) | undefined;
};

export function CodeForm({
  accepts,
  refusal,
  pending,
  submit,
  onCode,
  onStartAgain,
  onAlreadyOn,
  children,
}: RefusalActions & {
  accepts: keyof typeof codeFields;
  refusal: Refusal | null;
  pending: boolean;
  submit: string;
  onCode: (code: string) => void;
  children?: ReactNode;
}) {
  const code = useFieldFocusedAtFirstAndWhenRefused(
    pending,
    refusal?.kind === "field",
  );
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
      <RefusalAlert
        refusal={refusal}
        onStartAgain={onStartAgain}
        onAlreadyOn={onAlreadyOn}
      />
      <Button type="submit" variant="primary" disabled={pending}>
        {submit}
      </Button>
      {children}
    </form>
  );
}

function AlertWithAction({
  message,
  action,
  onAction,
}: {
  message: string;
  action: string;
  onAction: (() => void) | undefined;
}) {
  return (
    <FormAlert>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {message}
        {onAction === undefined ? null : (
          <Button onClick={onAction}>{action}</Button>
        )}
      </div>
    </FormAlert>
  );
}

function RefusalAlert({
  refusal,
  onStartAgain,
  onAlreadyOn,
}: RefusalActions & { refusal: Refusal | null }) {
  switch (refusal?.kind) {
    case "notice":
      return (
        <AlertWithAction
          message={refusal.message}
          action="Continue"
          onAction={onAlreadyOn}
        />
      );
    case "expired":
      return (
        <AlertWithAction
          message={refusal.message}
          action="Start again"
          onAction={onStartAgain}
        />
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

type EnrollmentStep = {
  hold: TwoFactorHold;
  onChange: (next: Enrollment) => void;
  onAlreadyOn?: (() => void) | undefined;
};

export function EnrollmentFlow({
  enrollment,
  onDone,
  ...step
}: EnrollmentStep & { enrollment: Enrollment; onDone: () => void }) {
  switch (enrollment.step) {
    case "password":
      return <PasswordStep {...step} />;
    case "confirm":
      return <ConfirmStep enrollment={enrollment.enrollment} {...step} />;
    case "recovery-codes":
      return (
        <RecoveryCodes
          codes={enrollment.recoveryCodes}
          hold={step.hold}
          onDone={onDone}
        />
      );
  }
}

function PasswordStep({ hold, onChange, onAlreadyOn }: EnrollmentStep) {
  const start = useTotpWrite(hold, (password: string) =>
    api.request(startTotpEnrollmentRoute, { body: { password } }),
  );
  const refusal = refusalOf("start", start.error);
  const password = useFieldFocusedAtFirstAndWhenRefused(
    start.isPending,
    refusal?.kind === "field",
  );
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        start.submit(
          textOf(new FormData(event.currentTarget), "password"),
          (enrollment) => onChange({ step: "confirm", enrollment }),
        );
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
      <RefusalAlert refusal={refusal} onAlreadyOn={onAlreadyOn} />
      <Button type="submit" variant="primary" disabled={start.isPending}>
        Continue
      </Button>
    </form>
  );
}

function ConfirmStep({
  enrollment,
  hold,
  onChange,
  onAlreadyOn,
}: EnrollmentStep & { enrollment: TotpEnrollment }) {
  const enable = useTotpWrite(hold, (code: string) =>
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
          enable.submit(code, ({ recoveryCodes }) =>
            onChange({ step: "recovery-codes", recoveryCodes }),
          )
        }
        onStartAgain={() => onChange({ step: "password" })}
        onAlreadyOn={onAlreadyOn}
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

function downloadRecoveryCodes(codes: readonly string[]) {
  const file = URL.createObjectURL(
    new Blob([recoveryCodesFile(codes)], { type: "text/plain;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = file;
  link.download = recoveryCodesFileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(file));
}

export function RecoveryCodes({
  codes,
  hold,
  onDone,
}: {
  codes: readonly string[];
  hold: TwoFactorHold;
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
        <Button onClick={() => downloadRecoveryCodes(codes)}>Download</Button>
      </div>
      <Button
        variant="primary"
        onClick={() => {
          hold.release();
          onDone();
        }}
      >
        I saved my recovery codes
      </Button>
    </div>
  );
}
