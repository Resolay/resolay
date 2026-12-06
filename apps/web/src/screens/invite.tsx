import { acceptInviteRoute, type InvitePreview } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { api, instanceQuery, inviteQuery, startSession } from "../api.ts";
import { fieldErrors, textOf, tokenInHash } from "../forms.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { TextField } from "../ui/text-field.tsx";
import { SingleSignOnLinks } from "./sign-in.tsx";

export function InviteScreen() {
  const token = useLocation({
    select: (location) => tokenInHash(location.hash),
  });
  return token === null ? <UnusableInvite /> : <InviteLink token={token} />;
}

function InviteLink({ token }: { token: string }) {
  const invite = useQuery(inviteQuery(token));
  if (isProblem(invite.error, "not-found")) return <UnusableInvite />;
  if (invite.isError) {
    return (
      <AuthCard title="Join Resolay">
        <ErrorAlert error={invite.error} />
      </AuthCard>
    );
  }
  if (invite.isPending) {
    return (
      <AuthCard title="Join Resolay">
        <p className="text-ink-muted">Checking the invite…</p>
      </AuthCard>
    );
  }
  return <AcceptInvite token={token} invite={invite.data} />;
}

function AcceptInvite({
  token,
  invite,
}: {
  token: string;
  invite: InvitePreview;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: instance } = useSuspenseQuery(instanceQuery);
  const accept = useMutation({
    mutationFn: (form: FormData) =>
      api.request(acceptInviteRoute, {
        params: { token },
        body: {
          displayName: textOf(form, "displayName"),
          handle: textOf(form, "handle"),
          password: textOf(form, "password"),
        },
      }),
    onSuccess: async (user) => {
      startSession(queryClient, user);
      await navigate({ to: "/" });
    },
  });
  const errors = fieldErrors(accept.error);
  const passwordAllowed =
    instance.localLogin === "all" || invite.role === "admin";

  return (
    <AuthCard
      title={`Join ${instance.workspaceName ?? "Resolay"}`}
      description={`You were invited as ${invite.email}${invite.role === "admin" ? ", an admin" : ""}.`}
    >
      {passwordAllowed ? null : (
        <p className="text-ink-muted">
          Sign in with single sign-on to accept this invite.
        </p>
      )}
      <SingleSignOnLinks providers={instance.ssoProviders} />
      {passwordAllowed ? (
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            accept.mutate(new FormData(event.currentTarget));
          }}
        >
          <TextField
            label="Your name"
            name="displayName"
            required
            maxLength={100}
            autoComplete="name"
            error={errors.get("/displayName")}
          />
          <TextField
            label="Handle"
            name="handle"
            required
            autoComplete="username"
            hint="Lowercase letters, digits, hyphens, and underscores."
            error={errors.get("/handle")}
          />
          <TextField
            label="Password"
            name="password"
            type="password"
            required
            minLength={12}
            autoComplete="new-password"
            hint="At least 12 characters."
            error={errors.get("/password")}
          />
          <ErrorAlert error={accept.error} />
          <Button type="submit" variant="primary" disabled={accept.isPending}>
            Create account
          </Button>
        </form>
      ) : null}
    </AuthCard>
  );
}

function UnusableInvite() {
  return (
    <AuthCard
      title="This invite link does not work"
      description="It is unknown, already used, or expired. Ask an admin for a new one."
    >
      <Link to="/sign-in" className="font-medium text-ink underline">
        Go to sign in
      </Link>
    </AuthCard>
  );
}
