import { unsubscribeFromEmailRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../api.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";

export function EmailUnsubscribeScreen({
  token,
}: {
  token: string | undefined;
}) {
  return token === undefined ? <InvalidLink /> : <Unsubscribe token={token} />;
}

function Unsubscribe({ token }: { token: string }) {
  const unsubscribe = useMutation({
    mutationFn: () =>
      api.request(unsubscribeFromEmailRoute, { query: { token } }),
  });
  if (isProblem(unsubscribe.error, "forbidden")) return <InvalidLink />;
  if (unsubscribe.isSuccess) {
    return (
      <AuthCard
        title="Notification emails are off"
        description="To turn them back on, switch on Email in Settings > Notifications."
      >
        <SettingsLink />
      </AuthCard>
    );
  }
  return (
    <AuthCard
      title="Unsubscribe from notification emails"
      description="Resolay stops emailing you about notifications. Your Inbox still gets every notification."
    >
      <ErrorAlert error={unsubscribe.error} />
      <Button
        variant="primary"
        disabled={unsubscribe.isPending}
        onClick={() => unsubscribe.mutate()}
      >
        Unsubscribe
      </Button>
    </AuthCard>
  );
}

function InvalidLink() {
  return (
    <AuthCard
      title="This unsubscribe link is not valid"
      description="To turn off notification emails, switch off Email in Settings > Notifications."
    >
      <SettingsLink />
    </AuthCard>
  );
}

function SettingsLink() {
  return (
    <Link
      to="/settings/account/notifications"
      className="font-medium text-ink underline"
    >
      Go to Settings &gt; Notifications
    </Link>
  );
}
