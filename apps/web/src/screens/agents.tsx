import {
  type Agent,
  type AgentClientSecret,
  createAgentRoute,
  deleteAgentWebhookRoute,
  revokeAgentTokenRoute,
  rotateAgentSecretRoute,
  setAgentWebhookRoute,
} from "@resolay/schema";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useState } from "react";
import {
  actorsQuery,
  agentsQuery,
  agentTokensQuery,
  agentWebhookQuery,
  api,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { ActorName } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { rows, Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { When } from "../ui/when.tsx";

export async function loadAgents(queryClient: QueryClient): Promise<void> {
  const [agents] = await Promise.all([
    queryClient.ensureQueryData(agentsQuery),
    queryClient.ensureQueryData(actorsQuery),
  ]);
  await Promise.all(
    agents.flatMap((agent) => [
      queryClient.ensureQueryData(agentTokensQuery(agent.id)),
      queryClient.ensureQueryData(agentWebhookQuery(agent.id)),
    ]),
  );
}

export function AgentsScreen() {
  const { data: agents } = useSuspenseQuery(agentsQuery);
  return (
    <div className="mx-auto grid max-w-4xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Agents</h1>
        <p className="mt-1 text-[13px] text-ink-muted">
          Each agent signs in with its own client ID and secret and works only
          in the projects it joins. You answer for the agents you own.
        </p>
      </header>
      <NewAgent />
      {agents.map((agent) => (
        <AgentSection key={agent.id} agent={agent} />
      ))}
    </div>
  );
}

function useAgentsWrite<Input, Output>(
  stale: QueryKey[],
  write: (input: Input) => Promise<Output>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSuccess: () =>
      Promise.all(
        stale.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      ),
  });
}

function NewAgent() {
  const create = useAgentsWrite(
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
          <ShownOnce credentials={create.data} />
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

function AgentSection({ agent }: { agent: Agent }) {
  return (
    <section
      aria-label={agent.displayName}
      className="grid gap-5 rounded-xl border border-line p-5"
    >
      <header>
        <h2 className="text-base font-semibold">
          {agent.displayName}{" "}
          <span className="font-normal text-ink-muted">@{agent.handle}</span>
        </h2>
        <p className="text-[13px] text-ink-muted">
          Owner: <ActorName id={agent.ownerId} />
        </p>
      </header>
      <ClientId agent={agent} />
      <Tokens agent={agent} />
      <Webhook agent={agent} />
    </section>
  );
}

function ClientId({ agent }: { agent: Agent }) {
  const [confirming, setConfirming] = useState(false);
  const rotate = useAgentsWrite(
    [agentTokensQuery(agent.id).queryKey],
    (revokeTokens: boolean) =>
      api.request(rotateAgentSecretRoute, {
        params: { id: agent.id },
        body: { revokeTokens },
      }),
  );
  return (
    <section aria-label="Client ID" className="grid gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid min-w-0 flex-1 gap-1">
          <h3 className="text-[13px] font-medium">Client ID</h3>
          <code className="break-all font-mono text-xs text-ink-muted">
            {agent.clientId}
          </code>
        </div>
        <Dialog open={confirming} onOpenChange={setConfirming}>
          <DialogTrigger asChild>
            <Button>Rotate secret</Button>
          </DialogTrigger>
          {confirming ? (
            <DialogContent
              title="Rotate secret"
              description="The current secret stops working at once."
            >
              <form
                className="grid gap-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = new FormData(event.currentTarget);
                  rotate.mutate(form.get("revokeTokens") === "on", {
                    onSuccess: () => setConfirming(false),
                  });
                }}
              >
                <label className="flex items-center gap-2 text-[13px]">
                  <input type="checkbox" name="revokeTokens" defaultChecked />
                  Revoke issued tokens
                </label>
                <ErrorAlert error={rotate.error} />
                <Button
                  type="submit"
                  variant="primary"
                  disabled={rotate.isPending}
                >
                  Rotate secret
                </Button>
              </form>
            </DialogContent>
          ) : null}
        </Dialog>
      </div>
      {rotate.data === undefined ? null : (
        <ShownOnce credentials={rotate.data} />
      )}
    </section>
  );
}

function ShownOnce({
  credentials,
}: {
  credentials: Pick<AgentClientSecret, "clientId" | "clientSecret">;
}) {
  return (
    <div
      role="status"
      className="grid gap-2 rounded-md border border-line bg-hover/60 p-3 text-[13px]"
    >
      <p>Copy the client secret now. You will not see it again.</p>
      <dl className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1">
        <dt className="text-ink-muted">Client ID</dt>
        <dd>
          <code className="break-all font-mono text-xs">
            {credentials.clientId}
          </code>
        </dd>
        <dd>
          <CopyButton label="Copy client ID" value={credentials.clientId} />
        </dd>
        <dt className="text-ink-muted">Client secret</dt>
        <dd>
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
    </div>
  );
}

function Secret({ label, value }: { label: string; value: string }) {
  return (
    <div
      role="status"
      className="grid gap-1 rounded-md border border-line bg-hover/60 p-3 text-[13px]"
    >
      <p>{label} Copy it now. It is not shown again.</p>
      <code className="break-all font-mono text-xs">{value}</code>
    </div>
  );
}

const cell = "px-3 py-1.5 font-normal";

function Tokens({ agent }: { agent: Agent }) {
  const { data: tokens } = useSuspenseQuery(agentTokensQuery(agent.id));
  const tokensKey = agentTokensQuery(agent.id).queryKey;
  const revoke = useAgentsWrite(
    [tokensKey],
    (tokenId: (typeof tokens)[number]["id"]) =>
      api.request(revokeAgentTokenRoute, { params: { id: agent.id, tokenId } }),
  );
  return (
    <section aria-label="Access tokens" className="grid gap-3">
      <h3 className="text-[13px] font-medium">Access tokens</h3>
      {tokens.length === 0 ? (
        <p className="text-[13px] text-ink-faint">No access tokens.</p>
      ) : (
        <div className={`${rows} overflow-x-auto`}>
          <table className="w-full whitespace-nowrap text-left text-[13px]">
            <thead className="text-xs text-ink-muted">
              <tr className="border-line border-b">
                <th className={cell}>Prefix</th>
                <th className={cell}>Scopes</th>
                <th className={cell}>Created</th>
                <th className={cell}>Expires</th>
                <th className={cell}>Last used</th>
                <th className={cell}>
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
                  <td className={cell}>
                    <code className="font-mono text-xs text-ink-muted">
                      {token.prefix}…
                    </code>
                  </td>
                  <td className={`${cell} whitespace-normal text-ink-muted`}>
                    {token.scopes.join(", ")}
                  </td>
                  <td className={cell}>
                    <When at={token.createdAt} />
                  </td>
                  <td className={cell}>
                    <When at={token.expiresAt} />
                  </td>
                  <td className={cell}>
                    {token.lastUsedAt === null ? (
                      <span className="text-xs text-ink-faint">Not yet</span>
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
    </section>
  );
}

function Webhook({ agent }: { agent: Agent }) {
  const { data: webhook } = useSuspenseQuery(agentWebhookQuery(agent.id));
  const webhookKey = agentWebhookQuery(agent.id).queryKey;
  const set = useAgentsWrite([webhookKey], (url: string) =>
    api.request(setAgentWebhookRoute, {
      params: { id: agent.id },
      body: { url },
    }),
  );
  const remove = useAgentsWrite([webhookKey], () =>
    api.request(deleteAgentWebhookRoute, { params: { id: agent.id } }),
  );
  return (
    <section aria-label="Webhook" className="grid gap-3">
      <h3 className="text-[13px] font-medium">Webhook</h3>
      <p className="text-[13px] text-ink-muted">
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
        <Secret label="The signing secret." value={set.data.secret} />
      ) : null}
      <form
        key={webhook?.url ?? ""}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          set.mutate(textOf(new FormData(event.currentTarget), "url"));
        }}
      >
        <div className="min-w-64 flex-1">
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
    </section>
  );
}
