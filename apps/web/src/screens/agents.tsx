import {
  type Agent,
  createAgentRoute,
  createAgentTokenRoute,
  deleteAgentWebhookRoute,
  revokeAgentTokenRoute,
  type Scope,
  setAgentWebhookRoute,
} from "@resolay/schema";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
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
import { ErrorAlert } from "../ui/form-alert.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";

const agentScopes: Scope[] = ["read", "tasks:write", "comments:write"];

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
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Agents</h1>
        <p className="mt-1 text-[13px] text-ink-muted">
          Each agent signs in with its own token and works only in the projects
          it joins. You answer for the agents you own.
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
      <Tokens agent={agent} />
      <Webhook agent={agent} />
    </section>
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

function Tokens({ agent }: { agent: Agent }) {
  const { data: tokens } = useSuspenseQuery(agentTokensQuery(agent.id));
  const tokensKey = agentTokensQuery(agent.id).queryKey;
  const issue = useAgentsWrite([tokensKey], (form: FormData) =>
    api.request(createAgentTokenRoute, {
      params: { id: agent.id },
      body: {
        name: textOf(form, "name"),
        scopes: agentScopes.filter((scope) => form.get(scope) === "on"),
      },
    }),
  );
  const revoke = useAgentsWrite(
    [tokensKey],
    (tokenId: (typeof tokens)[number]["id"]) =>
      api.request(revokeAgentTokenRoute, { params: { id: agent.id, tokenId } }),
  );
  return (
    <section aria-label="Tokens" className="grid gap-3">
      <h3 className="text-[13px] font-medium">Tokens</h3>
      {tokens.length === 0 ? (
        <p className="text-[13px] text-ink-faint">No tokens.</p>
      ) : (
        <ul className={rows}>
          {tokens.map((token) => (
            <li key={token.id} className={row}>
              <span className="font-medium">{token.name}</span>
              <code className="font-mono text-xs text-ink-muted">
                {token.prefix}…
              </code>
              <span className="flex-1 text-ink-muted">
                {token.scopes.join(", ")}
              </span>
              <Button
                variant="ghost"
                aria-label={`Revoke ${token.name}`}
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(token.id)}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ErrorAlert error={revoke.error} />
      {issue.data === undefined ? null : (
        <Secret label="The new token." value={issue.data.secret} />
      )}
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          issue.mutate(new FormData(form), { onSuccess: () => form.reset() });
        }}
      >
        <div className="min-w-48 flex-1">
          <TextField label="Token name" name="name" required />
        </div>
        <fieldset className="flex h-9 items-center gap-3 text-[13px]">
          <legend className="sr-only">Scopes</legend>
          {agentScopes.map((scope) => (
            <label key={scope} className="flex items-center gap-1">
              <input type="checkbox" name={scope} defaultChecked />
              {scope}
            </label>
          ))}
        </fieldset>
        <Button type="submit" disabled={issue.isPending}>
          Issue token
        </Button>
      </form>
      <ErrorAlert error={issue.error} />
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
