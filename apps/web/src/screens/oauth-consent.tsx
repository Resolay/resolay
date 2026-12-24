import { type OAuthConsent, oauthDecisionRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
import { oauthConsentQuery } from "../api.ts";
import { accessChoices } from "../oauth-access.ts";
import { approvalDestination } from "../oauth-consent.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button } from "../ui/button.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";

type Access = OAuthConsent["access"];

const offeredChoices: Record<Access, readonly Access[]> = {
  full: ["full", "read"],
  read: ["read"],
};

const untitled = "Connect an app to Resolay";

export function OAuthConsentScreen({
  request,
}: {
  request: string | undefined;
}) {
  return request === undefined ? (
    <UnusableRequest />
  ) : (
    <ConsentRequest request={request} />
  );
}

function ConsentRequest({ request }: { request: string }) {
  const consent = useQuery(oauthConsentQuery(request));
  if (isProblem(consent.error, "not-found")) return <UnusableRequest />;
  if (isProblem(consent.error, "client-not-allowed")) {
    return (
      <AuthCard
        title="This app cannot connect"
        description="A workspace admin decides which apps may connect to Resolay. Ask an admin to allow this one."
      >
        <Link to="/" className="font-medium text-ink underline">
          Go to Resolay
        </Link>
      </AuthCard>
    );
  }
  if (consent.isError) {
    return (
      <AuthCard title={untitled}>
        <ErrorAlert error={consent.error} />
      </AuthCard>
    );
  }
  if (consent.isPending) {
    return (
      <AuthCard title={untitled}>
        <p className="text-ink-muted">Checking the request…</p>
      </AuthCard>
    );
  }
  return <Consent request={request} consent={consent.data} />;
}

function Consent({
  request,
  consent,
}: {
  request: string;
  consent: OAuthConsent;
}) {
  const offered = offeredChoices[consent.access];
  return (
    <AuthCard title={`Connect ${consent.client.name} to Resolay`}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
        <dt className="text-ink-muted">App</dt>
        <dd className="min-w-0 break-all">
          {consent.client.host ??
            (consent.client.registeredByAdmin
              ? "registered by an admin"
              : "registered")}
        </dd>
        <dt className="text-ink-muted">Approval goes to</dt>
        <dd className="min-w-0 break-all">{approvalDestination(consent)}</dd>
        <dt className="text-ink-muted">Account</dt>
        <dd className="grid min-w-0 break-all">
          <span>{consent.account.name}</span>
          <span className="text-ink-muted">{consent.account.email}</span>
        </dd>
      </dl>
      {consent.loopbackRedirect ? (
        <p className="rounded-md border border-line bg-hover/60 p-3 text-[13px]">
          {`This app receives the approval on this device (${consent.redirectHost}). Approve only if you started this connection.`}
        </p>
      ) : null}
      <form
        method="post"
        action={oauthDecisionRoute.path}
        className="grid gap-6"
      >
        <input type="hidden" name="request" value={request} />
        <fieldset className="grid gap-2">
          <legend className="mb-1.5 text-[13px] font-medium">Access</legend>
          {offered.map((access) => (
            <AccessChoice
              key={access}
              access={access}
              chosen={access === offered[0]}
            />
          ))}
          {consent.maximumAccess === "read" && (
            <p className="text-[13px] text-ink-muted">
              A workspace admin allows this app to read only.
            </p>
          )}
        </fieldset>
        <div className="flex gap-2">
          <Button
            type="submit"
            name="decision"
            value="approve"
            variant="primary"
          >
            Approve
          </Button>
          <Button type="submit" name="decision" value="cancel">
            Cancel
          </Button>
        </div>
      </form>
    </AuthCard>
  );
}

function AccessChoice({ access, chosen }: { access: Access; chosen: boolean }) {
  const hint = useId();
  const { label, hint: text } = accessChoices[access];
  return (
    <div className="grid gap-0.5">
      <label className="flex items-center gap-2 text-[13px]">
        <input
          type="radio"
          name="access"
          value={access}
          defaultChecked={chosen}
          aria-describedby={hint}
        />
        {label}
      </label>
      <p id={hint} className="pl-5 text-xs text-ink-muted">
        {text}
      </p>
    </div>
  );
}

function UnusableRequest() {
  return (
    <AuthCard
      title="This sign-in request does not work"
      description="It expired, was made in another sign-in or for another account, or is incomplete. Start connecting again from the app."
    >
      <Link to="/" className="font-medium text-ink underline">
        Go to Resolay
      </Link>
    </AuthCard>
  );
}
