import {
  type SignInLinkPreview,
  signInWithLinkTokenRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { api, signInLinkQuery, startSession } from "../api.ts";
import { tokenInHash } from "../forms.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";

export function SignInLinkScreen() {
  const token = useLocation({
    select: (location) => tokenInHash(location.hash),
  });
  return token === null ? <UnusableLink /> : <SignInLink token={token} />;
}

function SignInLink({ token }: { token: string }) {
  const preview = useQuery(signInLinkQuery(token));
  if (isProblem(preview.error, "not-found")) return <UnusableLink />;
  if (preview.isError) {
    return (
      <AuthCard title="Sign in with a link">
        <ErrorAlert error={preview.error} />
      </AuthCard>
    );
  }
  if (preview.isPending) {
    return (
      <AuthCard title="Sign in with a link">
        <p className="text-ink-muted">Checking the link…</p>
      </AuthCard>
    );
  }
  return <ConfirmSignIn token={token} preview={preview.data} />;
}

function ConfirmSignIn({
  token,
  preview,
}: {
  token: string;
  preview: SignInLinkPreview;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const signIn = useMutation({
    mutationFn: () =>
      api.request(signInWithLinkTokenRoute, { body: { token } }),
    onSuccess: async (user) => {
      startSession(queryClient, user);
      await navigate({ to: "/" });
    },
  });
  if (isProblem(signIn.error, "not-found")) return <UnusableLink />;
  return (
    <AuthCard
      title="Sign in with a link"
      description={`This link signs you in as ${preview.email}. It works once.`}
    >
      <ErrorAlert error={signIn.error} />
      <Button
        variant="primary"
        disabled={signIn.isPending}
        onClick={() => signIn.mutate()}
      >
        Sign in as {preview.email}
      </Button>
    </AuthCard>
  );
}

function UnusableLink() {
  return (
    <AuthCard
      title="This sign-in link does not work"
      description="It is unknown, already used, or expired. Ask the server operator for a new one."
    >
      <Link to="/sign-in" className="font-medium text-ink underline">
        Go to sign in
      </Link>
    </AuthCard>
  );
}
