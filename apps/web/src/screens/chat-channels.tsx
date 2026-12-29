import {
  type ChatIntegrationId,
  ChatTarget,
  type DisabledReason,
  deleteChatIntegrationRoute,
  pingChatIntegrationRoute,
  updateChatIntegrationRoute,
} from "@resolay/schema";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  api,
  meQuery,
  type myChatIntegrationsQuery,
  type projectChatIntegrationsQuery,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";

type NewChannel = { target: ChatTarget; url: string };

export const targetNames: Record<ChatTarget, string> = {
  discord: "Discord",
  slack: "Slack",
};

const stoppedBecause: Record<DisabledReason, string | null> = {
  paused: null,
  gone: "Posting stopped because the channel's URL is gone. Resume posts again.",
  failing:
    "Posting stopped because the channel's URL kept failing. Resume posts again.",
};

export function ChatChannels({
  description,
  query,
  create,
  createField,
  showHeading = true,
}: {
  description: string;
  query:
    | typeof myChatIntegrationsQuery
    | ReturnType<typeof projectChatIntegrationsQuery>;
  create: (channel: NewChannel, form: FormData) => Promise<unknown>;
  createField?: ReactNode;
  showHeading?: boolean;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: integrations } = useSuspenseQuery(query);
  const queryClient = useQueryClient();
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: query.queryKey });
  const add = useMutation({
    mutationFn: (form: FormData) =>
      create(
        {
          target: ChatTarget.parse(textOf(form, "target")),
          url: textOf(form, "url"),
        },
        form,
      ),
    onSuccess: refresh,
  });
  const ping = useMutation({
    mutationFn: (id: ChatIntegrationId) =>
      api.request(pingChatIntegrationRoute, { params: { id } }),
  });
  const update = useMutation({
    mutationFn: ({
      id,
      disabledReason,
    }: {
      id: ChatIntegrationId;
      disabledReason: "paused" | null;
    }) =>
      api.request(updateChatIntegrationRoute, {
        params: { id },
        body: { disabledReason },
      }),
    onMutate: () => ping.reset(),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: ChatIntegrationId) =>
      api.request(deleteChatIntegrationRoute, { params: { id } }),
    onMutate: () => ping.reset(),
    onSuccess: refresh,
  });
  const urlError = fieldErrors(add.error).get("/url");
  const margin = showHeading ? "-mt-2 " : "";
  const content = (
    <>
      <p className={`${margin}text-[13px] text-ink-muted`}>{description}</p>
      {integrations.length === 0 ? (
        <p className="text-[13px] text-ink-muted">No channels.</p>
      ) : (
        <ul className={rows}>
          {integrations.map((integration) => {
            const target = targetNames[integration.target];
            const name = `${target} channel ${integration.url}`;
            const reason = integration.disabledReason;
            const stopped =
              reason !== null && integration.createdById === me.id
                ? stoppedBecause[reason]
                : null;
            const toggle =
              reason === null
                ? { label: "Pause", disabledReason: "paused" as const }
                : { label: "Resume", disabledReason: null };
            return (
              <li key={integration.id} className={`${row} flex-wrap`}>
                <span className="font-medium">{target}</span>
                <code className="flex-1 truncate font-mono text-xs text-ink-muted">
                  {integration.url}
                </code>
                {reason === null ? null : (
                  <span className="text-xs text-ink-muted">
                    {reason === "paused" ? "Paused" : "Stopped"}
                  </span>
                )}
                {reason === null ? (
                  <Button
                    variant="ghost"
                    aria-label={`Send test message to ${name}`}
                    disabled={
                      ping.isPending && ping.variables === integration.id
                    }
                    onClick={() => ping.mutate(integration.id)}
                  >
                    Send test message
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  aria-label={`${toggle.label} ${name}`}
                  disabled={update.isPending}
                  onClick={() =>
                    update.mutate({
                      id: integration.id,
                      disabledReason: toggle.disabledReason,
                    })
                  }
                >
                  {toggle.label}
                </Button>
                <Button
                  variant="ghost"
                  aria-label={`Delete ${name}`}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(integration.id)}
                >
                  Delete
                </Button>
                {stopped === null ? null : (
                  <p role="alert" className="basis-full text-danger">
                    {stopped}
                  </p>
                )}
                {ping.isSuccess && ping.variables === integration.id ? (
                  <p
                    role="status"
                    className="basis-full text-xs text-ink-muted"
                  >
                    Test message queued.
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <ErrorAlert error={update.error ?? remove.error ?? ping.error} />
      <form
        className="grid grid-cols-[8rem_minmax(0,1fr)] items-start gap-x-2 gap-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          add.mutate(new FormData(form), { onSuccess: () => form.reset() });
        }}
      >
        <SelectField label="Service" name="target" defaultValue="discord">
          {ChatTarget.options.map((target) => (
            <option key={target} value={target}>
              {targetNames[target]}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Webhook URL"
          name="url"
          type="url"
          required
          autoComplete="off"
          error={urlError}
        />
        {createField === undefined ? null : (
          <div className="col-span-2">{createField}</div>
        )}
        <div className="col-span-2">
          <Button type="submit" variant="primary" disabled={add.isPending}>
            Add channel
          </Button>
        </div>
        {urlError === undefined ? (
          <div className="col-span-2">
            <ErrorAlert error={add.error} />
          </div>
        ) : null}
      </form>
    </>
  );
  if (!showHeading) return content;
  return <Section title="Chat channels">{content}</Section>;
}
