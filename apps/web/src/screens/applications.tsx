import {
  ActorId,
  type Agent,
  type AgentClientSecret,
  createAgentRoute,
  deleteAgentWebhookRoute,
  revokeAgentTokenRoute,
  rotateAgentSecretRoute,
  setAgentWebhookRoute,
} from "@resolay/schema";
import { type QueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import {
  actorsQuery,
  agentQuery,
  agentsQuery,
  agentTokensQuery,
  agentWebhookQuery,
  api,
  meQuery,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { ActorName } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { ShownOnce } from "../ui/shown-once.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { When } from "../ui/when.tsx";
import { NotFound } from "./not-found.tsx";

export async function loadApplications(
  queryClient: QueryClient,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role !== "admin") return;
  await Promise.all([
    queryClient.ensureQueryData(agentsQuery),
    queryClient.ensureQueryData(actorsQuery),
  ]);
}

export function ApplicationsScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <Applications /> : <NotFound />;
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

function Applications() {
  const { data: agents } = useSuspenseQuery(agentsQuery);
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Applications</h1>
      </header>
      <NewAgent />
      <Section title="Agents">
        <p className="-mt-1 text-[13px] text-ink-muted">
          Each agent signs in with its own client ID and secret and works only
          in the projects it joins.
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
      </Section>
    </div>
  );
}

function AgentRow({ agent }: { agent: Agent }) {
  return (
    <li className={`${row} flex-wrap`}>
      <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-baseline gap-x-2">
        <Link
          to="/settings/applications/$id"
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
              to="/settings/applications/$id"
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
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <header className="grid gap-3">
        <nav aria-label="Breadcrumb">
          <ol className="flex min-w-0 items-center gap-2 text-[13px] text-ink-muted">
            <li className="flex items-center gap-2">
              <Link to="/settings/applications" className="hover:text-ink">
                Applications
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
      <Webhook agent={agent} />
    </div>
  );
}

function ClientId({ agent }: { agent: Agent }) {
  const [confirming, setConfirming] = useState(false);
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
          <DialogTrigger asChild>
            <Button>Rotate secret</Button>
          </DialogTrigger>
          {confirming ? (
            <DialogContent
              title="Rotate secret"
              description="The current secret stops working at once, and every access token the agent holds is revoked."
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

const cell = "px-3 py-1.5 font-normal";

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
        <div className={`${rows} overflow-x-auto`}>
          <table className="key-table w-full text-left text-[13px]">
            <thead className="text-xs text-ink-muted">
              <tr className="border-line border-b">
                <th className={cell}>Prefix</th>
                <th className={cell}>Scopes</th>
                <th className={cell}>Created</th>
                <th className={cell}>Expires</th>
                <th className={cell}>Last used</th>
                <th className={`${cell}`}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((token) => (
                <tr
                  key={token.id}
                  className="border-line border-b last:border-b-0"
                >
                  <td data-label="Prefix" className={cell}>
                    <code className="font-mono text-xs text-ink-muted">
                      {token.prefix}…
                    </code>
                  </td>
                  <td
                    data-label="Scopes"
                    className={`${cell} whitespace-normal text-ink-muted`}
                  >
                    {token.scopes.join(", ")}
                  </td>
                  <td data-label="Created" className={cell}>
                    <When at={token.createdAt} />
                  </td>
                  <td data-label="Expires" className={cell}>
                    <When at={token.expiresAt} />
                  </td>
                  <td data-label="Last used" className={cell}>
                    {token.lastUsedAt === null ? (
                      <span className="text-xs text-ink-muted">Not yet</span>
                    ) : (
                      <When at={token.lastUsedAt} />
                    )}
                  </td>
                  <td className={`${cell} text-right`}>
                    <Button
                      variant="ghost"
                      aria-label={`Revoke ${token.prefix}`}
                      disabled={revoke.isPending}
                      onClick={() => revoke.mutate(token.id)}
                    >
                      Revoke
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ErrorAlert error={revoke.error} />
    </Section>
  );
}

function Webhook({ agent }: { agent: Agent }) {
  const { data: webhook } = useSuspenseQuery(agentWebhookQuery(agent.id));
  const webhookKey = agentWebhookQuery(agent.id).queryKey;
  const set = useInvalidatingWrite([webhookKey], (url: string) =>
    api.request(setAgentWebhookRoute, {
      params: { id: agent.id },
      body: { url },
    }),
  );
  const remove = useInvalidatingWrite([webhookKey], () =>
    api.request(deleteAgentWebhookRoute, { params: { id: agent.id } }),
  );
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
      <form
        key={webhook?.url ?? ""}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          set.mutate(textOf(new FormData(event.currentTarget), "url"));
        }}
      >
        <div className="min-w-56 flex-1">
          <TextField
            label="Webhook URL"
            name="url"
            type="url"
            required
            defaultValue={webhook?.url ?? ""}
            placeholder="https://agent.example.com/resolay"
          />
        </div>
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
      </form>
      <ErrorAlert error={set.error ?? remove.error} />
    </Section>
  );
}
