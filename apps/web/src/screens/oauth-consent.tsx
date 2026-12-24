import {
  type OAuthConsent,
  type OAuthConsentAgent,
  oauthDecisionRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ComponentProps, useId, useState } from "react";
import { oauthConsentQuery } from "../api.ts";
import { accessLabels } from "../oauth-access.ts";
import {
  accessHint,
  approvalDestination,
  approvalOf,
  chosenSubject,
  readableTeams,
  selectedAccess,
} from "../oauth-consent.ts";
import { AuthCard } from "../ui/auth-card.tsx";
import { Button } from "../ui/button.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";

type Access = OAuthConsent["access"];

const offeredChoices: Record<Access, readonly Access[]> = {
  full: ["read", "full"],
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
  return <Consent key={request} request={request} consent={consent.data} />;
}

function Consent({
  request,
  consent,
}: {
  request: string;
  consent: OAuthConsent;
}) {
  const { agents = [], client } = consent;
  const [chosen, setChosen] = useState<string | null>(null);
  const [selected, setSelected] = useState<Access>("read");
  const selectedNow = selectedAccess(consent.access, selected);
  if (selectedNow !== selected) setSelected(selectedNow);
  const subject = chosenSubject(consent, chosen);
  const approval = approvalOf(consent, subject);
  return (
    <AuthCard title={`Connect ${client.name} to Resolay`}>
      <form
        method="post"
        action={oauthDecisionRoute.path}
        className="grid gap-6"
      >
        <input type="hidden" name="request" value={request} />
        {(agents.length > 0 || chosen !== null) && (
          <fieldset className="grid gap-2">
            <legend className="mb-1.5 text-[13px] font-medium">
              Connect as
            </legend>
            <Choice
              name="agent"
              value=""
              checked={subject?.kind === "self"}
              onChange={() => setChosen("self")}
              hint={`${client.name} acts as you.`}
            >
              Yourself
            </Choice>
            {agents.map((agent) => (
              <Choice
                key={agent.id}
                name="agent"
                value={agent.id}
                checked={chosen === agent.id}
                onChange={() => setChosen(agent.id)}
                hint={agent.description}
              >
                <AgentName agent={agent} />
              </Choice>
            ))}
          </fieldset>
        )}
        {chosen !== null && subject === null && (
          <FormAlert>
            The agent you chose is no longer available. Choose Yourself to
            connect the app as you, or start connecting again from the app.
          </FormAlert>
        )}
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
          <dt className="text-ink-muted">App</dt>
          <dd className="min-w-0 break-all">
            {client.host ??
              (client.registeredByAdmin
                ? "registered by an admin"
                : "registered")}
          </dd>
          <dt className="text-ink-muted">Approval goes to</dt>
          <dd className="min-w-0 break-all">{approvalDestination(consent)}</dd>
          <dt className="text-ink-muted">Approved by</dt>
          <dd className="grid min-w-0 break-all">
            <span>{consent.account.name}</span>
            <span className="text-ink-muted">{consent.account.email}</span>
          </dd>
          <dt className="text-ink-muted">Acts as</dt>
          <dd className="min-w-0 wrap-anywhere">
            {subject === null ? (
              "Not chosen yet"
            ) : subject.kind === "self" ? (
              "You"
            ) : (
              <AgentName agent={subject.agent} />
            )}
          </dd>
          {subject !== null && (
            <>
              <dt className="text-ink-muted">Can read</dt>
              <dd className="min-w-0 wrap-anywhere">
                {readableTeams(consent, subject)}
              </dd>
            </>
          )}
        </dl>
        {consent.loopbackRedirect ? (
          <p className="rounded-md border border-line bg-hover/60 p-3 text-[13px]">
            {`This app receives the approval on this device (${consent.redirectHost}). Approve only if you started this connection.`}
          </p>
        ) : null}
        <fieldset className="grid gap-2">
          <legend className="mb-1.5 text-[13px] font-medium">Access</legend>
          {offeredChoices[consent.access].map((access) => (
            <Choice
              key={access}
              name="access"
              value={access}
              checked={access === selectedNow}
              onChange={() => setSelected(access)}
              hint={subject === null ? "" : accessHint(access, subject)}
            >
              {accessLabels[access]}
            </Choice>
          ))}
          {consent.maximumAccess === "read" && (
            <p className="text-[13px] text-ink-muted">
              A workspace admin allows this app to read only.
            </p>
          )}
        </fieldset>
        <div className="grid gap-2 text-xs text-ink-muted">
          {subject?.kind === "agent" && (
            <p>
              The connection is yours. It ends when you are no longer a
              workspace admin or the agent is deactivated.
            </p>
          )}
          <p>
            Each approval adds a connection. Earlier ones keep working until you
            revoke them in Settings &gt; Security &amp; access or the app leaves
            them unused for 25 days.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            name="decision"
            value={approval.decision}
            variant="primary"
            disabled={subject === null}
            className="h-auto! min-h-8 min-w-0 py-1 wrap-anywhere"
          >
            {approval.label}
          </Button>
          <Button type="submit" name="decision" value="cancel">
            Cancel
          </Button>
        </div>
      </form>
    </AuthCard>
  );
}

function AgentName({ agent }: { agent: OAuthConsentAgent }) {
  return (
    <span className="wrap-anywhere">
      {agent.displayName}{" "}
      <span className="text-ink-muted">@{agent.handle}</span>{" "}
      <span className="rounded bg-hover px-1 py-0.5 text-ink-muted text-xs">
        Agent
      </span>
    </span>
  );
}

function Choice({
  hint,
  children,
  ...input
}: Omit<ComponentProps<"input">, "type"> & { hint: string }) {
  const id = useId();
  return (
    <div className="grid gap-0.5">
      <label className="flex min-w-0 items-center gap-2 text-[13px]">
        <input
          type="radio"
          aria-describedby={hint === "" ? undefined : id}
          {...input}
        />
        <span className="min-w-0">{children}</span>
      </label>
      {hint !== "" && (
        <p id={id} className="pl-5 text-xs wrap-anywhere text-ink-muted">
          {hint}
        </p>
      )}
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
