import {
  accountSecurityPath,
  type Instance,
  linkFromSettingsReasons,
  loginRoute,
  type SsoDenyReason,
  ssoDenyDetail,
} from "@resolay/schema";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { api, instanceQuery, startSession } from "../api.ts";
import { fieldErrors, localPath, textOf } from "../forms.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button, buttonStyles } from "../ui/button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { TextField } from "../ui/text-field.tsx";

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
  const signIn = useMutation({
    mutationFn: (form: FormData) =>
      api.request(loginRoute, {
        body: {
          email: textOf(form, "email"),
          password: textOf(form, "password"),
        },
      }),
    onSuccess: async (user) => {
      startSession(queryClient, user);
      await navigate({ href: localPath(redirect) ?? "/" });
    },
  });
  const errors = fieldErrors(signIn.error);

  return (
    <AuthCard title={`Sign in to ${instance.workspaceName ?? "Resolay"}`}>
      {denied === undefined ? null : <SingleSignOnDenied reason={denied} />}
      <SingleSignOnLinks providers={instance.ssoProviders} />
      {instance.passwordSignIn ? (
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            signIn.mutate(new FormData(event.currentTarget));
          }}
        >
          <TextField
            label="Email"
            name="email"
            type="email"
            required
            autoComplete="email"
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
          <ErrorAlert error={signIn.error} />
          <Button type="submit" variant="primary" disabled={signIn.isPending}>
            Sign in
          </Button>
        </form>
      ) : null}
    </AuthCard>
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
