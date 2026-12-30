import {
  ActorId,
  type Agent,
  type AgentClientSecret,
  type AgentOAuthGrant,
  accessOf,
  createAgentRoute,
  deleteAgentWebhookRoute,
  revokeAgentOAuthGrantRoute,
  revokeAgentTokenRoute,
  rotateAgentSecretRoute,
  type SetAgentWebhook,
  setAgentWebhookRoute,
  type WebhookCustomHeadersInput,
  type WebhookSubscription,
} from "@resolay/schema";
import {
  type QueryClient,
  useQueries,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import {
  actorsQuery,
  agentOAuthGrantsQuery,
  agentQuery,
  agentsQuery,
  agentTokensQuery,
  agentWebhookQuery,
  api,
  managesProject,
  membersQuery,
  meQuery,
  projectsQuery,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { useActorNames } from "../names.ts";
import { accessLabels } from "../oauth-access.ts";
import { ActorName } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { ConfirmRevoke } from "../ui/confirm-revoke.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { CustomHeadersField } from "../ui/custom-headers-field.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { KeyActionCell, KeyCell, KeyRow, KeyTable } from "../ui/key-table.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { ShownOnce } from "../ui/shown-once.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { shownTime, When } from "../ui/when.tsx";
import { NotFound } from "./not-found.tsx";
import { useFocusAfterRevoke, useRevokeGrant } from "./security-and-access.tsx";

export async function loadAgents(queryClient: QueryClient): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role !== "admin") return;
  await Promise.all([
    queryClient.ensureQueryData(agentsQuery),
    queryClient.ensureQueryData(actorsQuery),
  ]);
}

export function AgentsScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <Agents /> : <NotFound />;
}

export async function loadAgent(
  queryClient: QueryClient,
  id: string,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  const agentId = ActorId.safeParse(id);
  if (me.role !== "admin" || !agentId.success) return;
  await Promise.all([
    queryClient.ensureQueryData(agentQuery(agentId.data)),
    queryClient.ensureQueryData(actorsQuery),
    queryClient
      .ensureQueryData(agentTokensQuery(agentId.data))
      .catch(() => undefined),
    queryClient.ensureQueryData(agentOAuthGrantsQuery(agentId.data)),
    queryClient.ensureQueryData(agentWebhookQuery(agentId.data)),
  ]);
}

export function AgentScreen({ id }: { id: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const agentId = ActorId.safeParse(id);
  return me.role === "admin" && agentId.success ? (
    <AgentOrNotFound id={agentId.data} />
  ) : (
    <NotFound />
  );
}

function AgentOrNotFound({ id }: { id: ActorId }) {
  const { data: agent } = useSuspenseQuery(agentQuery(id));
  return agent === null ? <NotFound /> : <AgentDetail agent={agent} />;
}

function Agents() {
  const { data: agents } = useSuspenseQuery(agentsQuery);
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Agents</h1>
      </header>
      <NewAgent />
      <section aria-label="Agents" className="grid gap-3">
        <p className="text-[13px] text-ink-muted">
          Each agent signs in with its own client ID and secret and works only
          in the teams it joins.
        </p>
        {agents.length === 0 ? (
          <p className="text-[13px] text-ink-muted">No agents.</p>
        ) : (
          <ul aria-label="Agents" className={rows}>
            {agents.map((agent) => (
              <AgentRow key={agent.id} agent={agent} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function AgentRow({ agent }: { agent: Agent }) {
  return (
    <li className={`${row} flex-wrap`}>
      <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-baseline gap-x-2">
        <Link
          to="/settings/admin/agents/$id"
          params={{ id: agent.id }}
          className="break-words font-medium hover:underline"
        >
          {agent.displayName}
        </Link>
        <span className="break-all text-ink-muted">@{agent.handle}</span>
      </div>
      <span className="text-ink-muted">
        Added by: <ActorName id={agent.ownerId} />
      </span>
    </li>
  );
}

function NewAgent() {
  const create = useInvalidatingWrite(
    [agentsQuery.queryKey, actorsQuery.queryKey],
    (form: FormData) =>
      api.request(createAgentRoute, {
        body: {
          handle: textOf(form, "handle"),
          displayName: textOf(form, "displayName"),
          description: textOf(form, "description"),
        },
      }),
  );
  const errors = fieldErrors(create.error);
  return (
    <Section title="New agent">
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          create.mutate(new FormData(form), { onSuccess: () => form.reset() });
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label="Name"
            name="displayName"
            required
            error={errors.get("/displayName")}
          />
          <TextField
            label="Handle"
            name="handle"
            required
            error={errors.get("/handle")}
          />
        </div>
        <TextField
          label="Description"
          name="description"
          error={errors.get("/description")}
        />
        {errors.size === 0 ? <ErrorAlert error={create.error} /> : null}
        {create.data === undefined ? null : (
          <ClientSecretShownOnce credentials={create.data}>
            <Link
              to="/settings/admin/agents/$id"
              params={{ id: create.data.id }}
              className="font-medium underline"
            >
              Open {create.data.displayName}
            </Link>
          </ClientSecretShownOnce>
        )}
        <div>
          <Button type="submit" variant="primary" disabled={create.isPending}>
            Create agent
          </Button>
        </div>
      </form>
    </Section>
  );
}

function AgentDetail({ agent }: { agent: Agent }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const queries = teams.map((t) => membersQuery(t.key));
  const members = useQueries({ queries });
  const [joined, add]: [ReactNode[], ReactNode[]] = [[], []];
  for (const [i, team] of teams.entries()) {
    const roster = members[i];
    if (!roster?.isSuccess) continue;
    const member = roster.data.some(({ actor }) => actor.id === agent.id);
    if (!member && (agent.deactivatedAt || !managesProject(team, me))) continue;
    const items = member ? joined : add;
    const to = member ? "/teams/$key" : "/teams/$key/settings/{-$section}";
    const section = member ? undefined : "members";
    if (items.length) items.push(", ");
    items.push(
      <Link key={team.id} to={to} params={{ key: team.key, section }}>
        {team.name}
      </Link>,
    );
  }
  const loading = members.some((query) => query.isPending || query.isFetching);
  const failed = members.filter((query) => query.isError);
  const retry = () => failed.forEach((query) => void query.refetch());
  const empty = "This agent belongs to no teams you can see.";
  const noMemberships = !joined.length && !failed.length;
  const notice = loading ? "Loading…" : noMemberships && empty;
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <header className="grid gap-3">
        <nav aria-label="Breadcrumb">
          <ol className="flex min-w-0 items-center gap-2 text-[13px] text-ink-muted">
            <li className="flex items-center gap-2">
              <Link to="/settings/admin/agents" className="hover:text-ink">
                Agents
              </Link>
              <span aria-hidden>›</span>
            </li>
            <li aria-current="page">Agent</li>
          </ol>
        </nav>
        <div className="grid min-w-0 gap-1">
          <h1 className="break-words text-xl font-semibold tracking-tight">
            {agent.displayName}
          </h1>
          <p className="break-all text-[13px] text-ink-muted">
            @{agent.handle}
          </p>
          {agent.description === "" ? null : (
            <p className="break-words text-[13px]">{agent.description}</p>
          )}
          <p className="text-[13px] text-ink-muted">
            Added by: <ActorName id={agent.ownerId} />
          </p>
        </div>
      </header>
      <ClientId agent={agent} />
      <Tokens agent={agent} />
      <Connections agent={agent} />
      <Webhook agent={agent} />
      <Section title="Teams">
        <div className="wrap-anywhere [&_a]:underline">
          {joined.length > 0 && <p>{joined}</p>}
          {add.length > 0 && <p>Add to: {add}</p>}
        </div>
        {notice && (
          <p role="status" className="text-ink-muted">
            {notice}
          </p>
        )}
        {failed.length > 0 && <p>Could not load every team.</p>}
        {failed.length > 0 && <Button onClick={retry}>Try again</Button>}
      </Section>
    </div>
  );
}

function ClientId({ agent }: { agent: Agent }) {
  const [confirming, setConfirming] = useState(false);
  const { data: webhook } = useSuspenseQuery(agentWebhookQuery(agent.id));
  const rotate = useInvalidatingWrite(
    [agentTokensQuery(agent.id).queryKey],
    () => api.request(rotateAgentSecretRoute, { params: { id: agent.id } }),
  );
  return (
    <Section title="Client ID">
      <div className="flex flex-wrap items-center gap-3">
        <code className="min-w-0 flex-1 break-all font-mono text-xs text-ink-muted">
          {agent.clientId}
        </code>
        <Dialog open={confirming} onOpenChange={setConfirming}>
          {webhook === "owner-only" ? null : (
            <DialogTrigger asChild>
              <Button>Rotate secret</Button>
            </DialogTrigger>
          )}
          {confirming ? (
            <DialogContent
              title="Rotate secret"
              description="The current secret stops working at once, and every access token the agent got with it is revoked. App connections that act as the agent keep working."
            >
              <div className="grid gap-4">
                <ErrorAlert error={rotate.error} />
                <Button
                  variant="primary"
                  disabled={rotate.isPending}
                  onClick={() =>
                    rotate.mutate(undefined, {
                      onSuccess: () => setConfirming(false),
                    })
                  }
                >
                  Rotate secret
                </Button>
              </div>
            </DialogContent>
          ) : null}
        </Dialog>
      </div>
      {webhook === "owner-only" ? (
        <p className="text-[13px] text-ink-muted">
          Only a workspace owner, or an admin who has joined every private team
          of this agent, can rotate its secret.
        </p>
      ) : null}
      {rotate.data === undefined ? null : (
        <ClientSecretShownOnce credentials={rotate.data} />
      )}
    </Section>
  );
}

function ClientSecretShownOnce({
  credentials,
  children,
}: {
  credentials: Pick<AgentClientSecret, "clientId" | "clientSecret">;
  children?: ReactNode;
}) {
  return (
    <div
      role="status"
      className="grid gap-2 rounded-md border border-line bg-hover/60 p-3 text-[13px]"
    >
      <p>Copy the client secret now. You will not see it again.</p>
      <dl className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1">
        <dt className="text-ink-muted">Client ID</dt>
        <dd className="min-w-0">
          <code className="break-all font-mono text-xs">
            {credentials.clientId}
          </code>
        </dd>
        <dd>
          <CopyButton label="Copy client ID" value={credentials.clientId} />
        </dd>
        <dt className="text-ink-muted">Client secret</dt>
        <dd className="min-w-0">
          <code className="break-all font-mono text-xs">
            {credentials.clientSecret}
          </code>
        </dd>
        <dd>
          <CopyButton
            label="Copy client secret"
            value={credentials.clientSecret}
          />
        </dd>
      </dl>
      {children}
    </div>
  );
}

function Tokens({ agent }: { agent: Agent }) {
  const { data: tokens } = useSuspenseQuery(agentTokensQuery(agent.id));
  const revoke = useInvalidatingWrite(
    [agentTokensQuery(agent.id).queryKey],
    (tokenId: (typeof tokens)[number]["id"]) =>
      api.request(revokeAgentTokenRoute, { params: { id: agent.id, tokenId } }),
  );
  return (
    <Section title="Access tokens">
      {tokens.length === 0 ? (
        <p className="text-[13px] text-ink-muted">No access tokens.</p>
      ) : (
        <KeyTable
          columns={["Prefix", "Scopes", "Created", "Expires", "Last used"]}
        >
          {tokens.map((token) => (
            <KeyRow key={token.id}>
              <KeyCell column="Prefix">
                <code className="font-mono text-xs text-ink-muted">
                  {token.prefix}…
                </code>
              </KeyCell>
              <KeyCell column="Scopes" className="text-ink-muted">
                {token.scopes.join(", ")}
              </KeyCell>
              <KeyCell column="Created">
                <When at={token.createdAt} />
              </KeyCell>
              <KeyCell column="Expires">
                <When at={token.expiresAt} />
              </KeyCell>
              <KeyCell column="Last used">
                {token.lastUsedAt === null ? (
                  <span className="text-xs text-ink-muted">Not yet</span>
                ) : (
                  <When at={token.lastUsedAt} />
                )}
              </KeyCell>
              <KeyActionCell>
                <Button
                  variant="ghost"
                  aria-label={`Revoke ${token.prefix}`}
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(token.id)}
                >
                  Revoke
                </Button>
              </KeyActionCell>
            </KeyRow>
          ))}
        </KeyTable>
      )}
      <ErrorAlert error={revoke.error} />
    </Section>
  );
}

function Connections({ agent }: { agent: Agent }) {
  const { data: grants } = useSuspenseQuery(agentOAuthGrantsQuery(agent.id));
  const { heading, list, revoked } =
    useFocusAfterRevoke<HTMLTableSectionElement>(grants);
  return (
    <Section title="App connections" headingRef={heading}>
      <p className="-mt-1 text-[13px] text-ink-muted">
        MCP clients that a workspace admin approved to act as{" "}
        {agent.displayName}.
      </p>
      {grants.length === 0 ? (
        <p className="text-[13px] text-ink-muted">No app connections.</p>
      ) : (
        <KeyTable
          bodyRef={list}
          columns={["App", "Approved by", "Access", "Authorized", "Last used"]}
        >
          {grants.map((grant, index) => (
            <KeyRow key={grant.id}>
              <KeyCell column="App" wrap="anywhere">
                <span className="font-medium">{grant.client.name}</span>
                {!grant.clientAllowed && (
                  <p className="text-xs text-ink-muted">
                    A workspace admin does not allow this app now.
                  </p>
                )}
                <p className="flex flex-wrap gap-x-3 text-xs text-ink-muted">
                  <span>{grant.client.host ?? "registered"}</span>
                  <code className="font-mono">{grant.resource}</code>
                </p>
              </KeyCell>
              <KeyCell column="Approved by" wrap="anywhere">
                <ActorName id={grant.approvedBy} />
              </KeyCell>
              <KeyCell column="Access" className="text-ink-muted">
                {accessLabels[accessOf(grant.scopes)]}
              </KeyCell>
              <KeyCell column="Authorized">
                <When at={grant.createdAt} />
              </KeyCell>
              <KeyCell column="Last used">
                {grant.lastUsedAt === null ? (
                  <span className="text-xs text-ink-muted">Not yet</span>
                ) : (
                  <When at={grant.lastUsedAt} />
                )}
              </KeyCell>
              <KeyActionCell>
                <RevokeConnection
                  agent={agent}
                  grant={grant}
                  onRevoked={() => {
                    revoked.current = { id: grant.id, index };
                  }}
                />
              </KeyActionCell>
            </KeyRow>
          ))}
        </KeyTable>
      )}
    </Section>
  );
}

function RevokeConnection({
  agent,
  grant,
  onRevoked,
}: {
  agent: Agent;
  grant: AgentOAuthGrant;
  onRevoked: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const approver = useActorNames()(grant.approvedBy);
  const authorized = shownTime(grant.createdAt);
  const revoke = useRevokeGrant(
    grant,
    agentOAuthGrantsQuery(agent.id).queryKey,
    () =>
      api.request(revokeAgentOAuthGrantRoute, {
        params: { id: agent.id, grantId: grant.id },
      }),
    onRevoked,
  );
  return (
    <ConfirmRevoke
      confirming={confirming}
      setConfirming={setConfirming}
      revoke={revoke}
      onRevoke={() => revoke.mutate()}
      action="Revoke"
      actionLabel={`Revoke ${grant.client.name} on ${grant.resource}, approved by ${approver}, authorized ${authorized}`}
      title="Revoke app connection"
      description={`${grant.client.name} can no longer act as ${agent.displayName} on ${grant.resource} through this connection, and its tokens stop working at once. ${approver} approved it on ${authorized}.`}
    />
  );
}

function Webhook({ agent }: { agent: Agent }) {
  const { data: webhook } = useSuspenseQuery(agentWebhookQuery(agent.id));
  const webhookKey = agentWebhookQuery(agent.id).queryKey;
  const set = useInvalidatingWrite([webhookKey], (body: SetAgentWebhook) =>
    api.request(setAgentWebhookRoute, { params: { id: agent.id }, body }),
  );
  const remove = useInvalidatingWrite([webhookKey], () =>
    api.request(deleteAgentWebhookRoute, { params: { id: agent.id } }),
  );
  if (webhook === "owner-only") {
    return (
      <Section title="Webhook">
        <p className="text-[13px] text-ink-muted">
          Only a workspace owner, or an admin who has joined every private team
          of this agent, can see or change its webhook.
        </p>
      </Section>
    );
  }
  return (
    <Section title="Webhook">
      <p className="-mt-1 text-[13px] text-ink-muted">
        Resolay sends the events that involve {agent.displayName} to this URL:
        hand-offs, mentions, and comments on tasks it holds.
      </p>
      {webhook?.disabledReason === "paused" ? (
        <p className="text-[13px] text-danger">
          A workspace admin paused sending.
        </p>
      ) : webhook?.disabledReason ? (
        <p className="text-[13px] text-danger">
          Sending stopped because the URL{" "}
          {webhook.disabledReason === "gone"
            ? "answered 410 Gone"
            : "kept failing"}
          . Saving the URL again resumes it.
        </p>
      ) : null}
      {set.data !== undefined && "secret" in set.data ? (
        <ShownOnce label="Signing secret" value={set.data.secret} />
      ) : null}
      <WebhookForm
        key={`${webhook?.id}:${webhook?.url}`}
        webhook={webhook}
        set={set}
        remove={remove}
      />
    </Section>
  );
}

function WebhookForm({
  webhook,
  set,
  remove,
}: {
  webhook: WebhookSubscription | null;
  set: ReturnType<typeof useInvalidatingWrite<SetAgentWebhook, unknown>>;
  remove: ReturnType<typeof useInvalidatingWrite<unknown, unknown>>;
}) {
  const [replacement, setReplacement] = useState<WebhookCustomHeadersInput>();
  const errors = fieldErrors(set.error);
  return (
    <>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          set.mutate(
            {
              url: textOf(new FormData(event.currentTarget), "url"),
              customHeaders: replacement,
            },
            { onSuccess: () => setReplacement(undefined) },
          );
        }}
      >
        <TextField
          label="Webhook URL"
          name="url"
          type="url"
          required
          defaultValue={webhook?.url ?? ""}
          placeholder="https://agent.example.com/resolay"
          error={errors.get("/url")}
        />
        <CustomHeadersField
          stored={webhook?.customHeaders ?? []}
          replacement={replacement}
          submitted={set.variables?.customHeaders}
          onChange={setReplacement}
          errors={errors}
        />
        <div className="flex gap-3">
          <Button type="submit" disabled={set.isPending}>
            Save
          </Button>
          {webhook === null ? null : (
            <Button
              variant="ghost"
              disabled={remove.isPending}
              onClick={() =>
                remove.mutate(undefined, { onSuccess: () => set.reset() })
              }
            >
              Remove
            </Button>
          )}
        </div>
      </form>
      {errors.size === 0 ? <ErrorAlert error={set.error} /> : null}
      <ErrorAlert error={remove.error} />
    </>
  );
}
