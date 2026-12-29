import {
  accountSecurityPath,
  type Instance,
  linkFromSettingsReasons,
  loginRoute,
  type SsoDenyReason,
  ssoDenyDetail,
  ssoStartPath,
  type User,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";
import { api, instanceQuery } from "../api.ts";
import { fieldErrors, localPath, returnAfterSignIn, textOf } from "../forms.ts";
import { startOverInEveryTab } from "../session-tabs.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button, buttonStyles } from "../ui/button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { TextField } from "../ui/text-field.tsx";
import { CodeForm } from "../ui/two-factor.tsx";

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
  const { data: instance } = useSuspenseQuery(instanceQuery);
  return (
    <AuthCard title={`Sign in to ${instance.workspaceName ?? "Resolay"}`}>
      <SignInForms
        instance={instance}
        notice={
          denied === undefined ? null : <SingleSignOnDenied reason={denied} />
        }
        returnTo={localPath(redirect)}
        onSignedIn={({ id }) =>
          startOverInEveryTab(returnAfterSignIn(redirect).href, id)
        }
      />
    </AuthCard>
  );
}

export function SignInForms({
  instance,
  email = "",
  notice = null,
  onSignedIn,
  ...providerLinks
}: {
  instance: Instance;
  email?: string | undefined;
  notice?: ReactNode;
  returnTo?: string | null;
  inNewTab?: boolean;
  onSignedIn: (user: User) => void;
}) {
  const [shown, setShown] = useState<SignInStep>({ step: "password", email });
  const attemptOnItsWay = useRef(false);
  const signIn = useMutation({
    gcTime: 0,
    mutationFn: (body: SignInAttempt) => api.request(loginRoute, { body }),
    onSettled: () => {
      attemptOnItsWay.current = false;
    },
    onSuccess: onSignedIn,
    onError: (error, { email, password }) => {
      if (isProblem(error, "totp-required")) {
        setShown({ step: "code", email, password });
      }
    },
  });
  const attempt = (body: SignInAttempt) => {
    if (attemptOnItsWay.current) return;
    attemptOnItsWay.current = true;
    signIn.mutate(body);
  };
  const error = isProblem(signIn.error, "totp-required") ? null : signIn.error;
  const errors = fieldErrors(error);

  if (shown.step === "code") {
    return (
      <>
        {isProblem(error, "too-many-attempts") ? (
          <SingleSignOnLinks
            providers={instance.ssoProviders}
            {...providerLinks}
          />
        ) : null}
        <CodeForm
          accepts="totp-or-recovery-code"
          refusal={error && { kind: "error", error }}
          pending={signIn.isPending}
          submit="Sign in"
          onCode={(code) =>
            attempt({
              email: shown.email,
              password: shown.password,
              code,
            })
          }
        >
          <Button
            variant="ghost"
            disabled={signIn.isPending}
            onClick={() => {
              signIn.reset();
              setShown({ step: "password", email: shown.email });
            }}
          >
            Back
          </Button>
        </CodeForm>
      </>
    );
  }

  return (
    <>
      {notice}
      <SingleSignOnLinks
        providers={instance.ssoProviders}
        passwordSignIn={instance.passwordSignIn}
        {...providerLinks}
      />
      {instance.passwordSignIn ? (
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            attempt({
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
            autoFocus={shown.email !== ""}
            error={errors.get("/password")}
          />
          <ErrorAlert error={error} />
          <Button type="submit" variant="primary" disabled={signIn.isPending}>
            Sign in
          </Button>
        </form>
      ) : null}
    </>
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
  passwordSignIn = true,
  returnTo = null,
  inNewTab = false,
}: {
  providers: Instance["ssoProviders"];
  passwordSignIn?: boolean;
  returnTo?: string | null;
  inNewTab?: boolean;
}) {
  if (providers.length === 0) return null;
  const variant =
    !passwordSignIn && providers.length === 1 ? "primary" : "secondary";
  return (
    <div className="grid gap-2">
      {providers.map((provider) => (
        <a
          key={provider.slug}
          href={ssoStartPath(provider, returnTo)}
          target={inNewTab ? "_blank" : undefined}
          className={buttonStyles(variant)}
        >
          Continue with {provider.displayName}
        </a>
      ))}
    </div>
  );
}
