import {
  accountSecurityPath,
  type Instance,
  linkFromSettingsReasons,
  loginRoute,
  type SsoDenyReason,
  ssoDenyDetail,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, instanceQuery, startSession } from "../api.ts";
import { fieldErrors, localPath, textOf } from "../forms.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button, buttonStyles } from "../ui/button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { TextField } from "../ui/text-field.tsx";
import { CodeField } from "../ui/two-factor.tsx";
import { useFocusOnMount } from "../ui/use-focus-on-mount.ts";

type SignInStep =
  | { step: "password"; email: string }
  | { step: "code"; email: string; password: string };

type SignInAttempt = { email: string; password: string; code?: string };

export function SignInScreen({
  redirect,
  denied,
}: {
  redirect: string | undefined;
  denied: SsoDenyReason | undefined;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const [shown, setShown] = useState<SignInStep>({
    step: "password",
    email: "",
  });
  const signIn = useMutation({
    mutationFn: (body: SignInAttempt) => api.request(loginRoute, { body }),
    onSuccess: async (user) => {
      startSession(queryClient, user);
      await navigate({ href: localPath(redirect) ?? "/" });
    },
    onError: (error, { email, password }) => {
      if (isProblem(error, "totp-required")) {
        setShown({ step: "code", email, password });
      }
    },
  });
  const error = isProblem(signIn.error, "totp-required") ? null : signIn.error;
  const errors = fieldErrors(error);
  const title = `Sign in to ${instance.workspaceName ?? "Resolay"}`;

  if (shown.step === "code") {
    return (
      <AuthCard title={title}>
        <CodeStep
          error={error}
          pending={signIn.isPending}
          onSubmit={(code) =>
            signIn.mutate({
              email: shown.email,
              password: shown.password,
              code,
            })
          }
          onBack={() => {
            signIn.reset();
            setShown({ step: "password", email: shown.email });
          }}
        />
      </AuthCard>
    );
  }

  return (
    <AuthCard title={title}>
      {denied === undefined ? null : <SingleSignOnDenied reason={denied} />}
      <SingleSignOnLinks providers={instance.ssoProviders} />
      {instance.passwordSignIn ? (
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            signIn.mutate({
              email: textOf(form, "email"),
              password: textOf(form, "password"),
            });
          }}
        >
          <TextField
            label="Email"
            name="email"
            type="email"
            required
            autoComplete="email"
            defaultValue={shown.email}
            error={errors.get("/email")}
          />
          <TextField
            label="Password"
            name="password"
            type="password"
            required
            autoComplete="current-password"
            error={errors.get("/password")}
          />
          <ErrorAlert error={error} />
          <Button type="submit" variant="primary" disabled={signIn.isPending}>
            Sign in
          </Button>
        </form>
      ) : null}
    </AuthCard>
  );
}

function CodeStep({
  error,
  pending,
  onSubmit,
  onBack,
}: {
  error: Error | null;
  pending: boolean;
  onSubmit: (code: string) => void;
  onBack: () => void;
}) {
  const code = useFocusOnMount<HTMLInputElement>();
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(textOf(new FormData(event.currentTarget), "code").trim());
      }}
    >
      <CodeField ref={code} accepts="totp-or-recovery-code" />
      <ErrorAlert error={error} />
      <Button type="submit" variant="primary" disabled={pending}>
        Sign in
      </Button>
      <Button variant="ghost" onClick={onBack}>
        Back
      </Button>
    </form>
  );
}

function SingleSignOnDenied({ reason }: { reason: SsoDenyReason }) {
  return (
    <FormAlert>
      <p>{ssoDenyDetail[reason]}</p>
      {linkFromSettingsReasons.has(reason) ? (
        <Link to={accountSecurityPath} className="font-medium underline">
          Go to Security &amp; access
        </Link>
      ) : null}
    </FormAlert>
  );
}

export function SingleSignOnLinks({
  providers,
}: {
  providers: Instance["ssoProviders"];
}) {
  if (providers.length === 0) return null;
  return (
    <div className="grid gap-2">
      {providers.map((provider) => (
        <a
          key={provider.slug}
          href={`/api/v1/auth/sso/${encodeURIComponent(provider.slug)}/start`}
          className={buttonStyles("secondary")}
        >
          Continue with {provider.displayName}
        </a>
      ))}
    </div>
  );
}
