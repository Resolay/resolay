import { type Instance, loginRoute } from "@resolay/schema";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { api, instanceQuery, startSession } from "../api.ts";
import { fieldErrors, localPath, textOf } from "../forms.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button, buttonStyles } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { TextField } from "../ui/text-field.tsx";

export function SignInScreen({ redirect }: { redirect: string | undefined }) {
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
      <SingleSignOnLinks providers={instance.ssoProviders} />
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
        {instance.localLogin === "admins" ? (
          <p className="text-xs text-ink-muted">
            Password sign-in is open to workspace admins only.
          </p>
        ) : null}
      </form>
    </AuthCard>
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
