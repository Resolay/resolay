import {
  AuditRetentionDays,
  TeamCreation,
  type UpdateWorkspace,
  updateWorkspaceRoute,
} from "@resolay/schema";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
  actorsQuery,
  api,
  instanceQuery,
  meQuery,
  projectsQuery,
  workspaceQuery,
} from "../api.ts";
import { dayCount } from "../audit-log.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogClose, DialogContent } from "../ui/dialog.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { useWorkspaceMentionSource } from "../ui/markdown.tsx";
import { Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";
import { NotFound } from "./not-found.tsx";

export async function loadWorkspaceSettings(
  queryClient: QueryClient,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role !== "admin") return;
  await Promise.all([
    queryClient.ensureQueryData(workspaceQuery),
    queryClient.ensureQueryData(actorsQuery),
    queryClient.ensureQueryData(projectsQuery),
  ]);
}

export function WorkspaceSettingsScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? (
    <WorkspaceSettings owner={me.workspaceRole === "owner"} />
  ) : (
    <NotFound />
  );
}

function WorkspaceSettings({ owner }: { owner: boolean }) {
  const { data: workspace } = useSuspenseQuery(workspaceQuery);
  if (!owner) {
    return (
      <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
        <header>
          <h1 className="text-xl font-semibold tracking-tight">Workspace</h1>
        </header>
        <AgentGuidance saved={workspace.agentGuidance} />
      </div>
    );
  }
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Workspace</h1>
      </header>
      <WorkspaceName saved={workspace.name} />
      <AgentGuidance saved={workspace.agentGuidance} />
      <TeamCreationSetting saved={workspace.teamCreation} />
      <Retention
        title="Event retention"
        description="Resolay deletes events and archived notifications older than this, from 1 to 3650 days."
        name="eventRetentionDays"
        saved={workspace.eventRetentionDays}
      />
      <Retention
        title="Audit log retention"
        description="Resolay keeps audit entries and the records of changes made through an app connection for this long, from 1 to 3650 days. A shorter time hides older entries at once. The next hourly cleanup deletes them, and this cannot be undone."
        name="auditRetentionDays"
        saved={workspace.auditRetentionDays}
        confirms
      />
    </div>
  );
}

function useWorkspaceWrite() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: UpdateWorkspace) => {
      const warn = (event: BeforeUnloadEvent) => event.preventDefault();
      window.addEventListener("beforeunload", warn);
      try {
        return await api.request(updateWorkspaceRoute, { body });
      } finally {
        window.removeEventListener("beforeunload", warn);
      }
    },
    onSuccess: (updated, { auditRetentionDays }) => {
      if (auditRetentionDays !== undefined) {
        void queryClient.resetQueries({
          predicate: ({ queryKey }) =>
            queryKey[1] === "audit-entries" ||
            queryKey[2] === "connection-events",
        });
      }
      queryClient.setQueryData(workspaceQuery.queryKey, updated);
      queryClient.setQueryData(
        instanceQuery.queryKey,
        (instance) => instance && { ...instance, workspaceName: updated.name },
      );
    },
  });
}

function WorkspaceName({ saved }: { saved: string }) {
  const update = useWorkspaceWrite();
  const error = fieldErrors(update.error).get("/name");
  return (
    <form
      aria-label="Name"
      className="grid max-w-md gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        update.mutate({
          name: textOf(new FormData(event.currentTarget), "name"),
        });
      }}
    >
      <TextField
        label="Name"
        name="name"
        required
        maxLength={100}
        autoComplete="off"
        defaultValue={saved}
        error={error}
      />
      {error === undefined ? <ErrorAlert error={update.error} /> : null}
      <div>
        <Button type="submit" variant="primary" disabled={update.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}

function AgentGuidance({ saved }: { saved: string | null }) {
  const update = useWorkspaceWrite();
  const error = fieldErrors(update.error).get("/agentGuidance");
  return (
    <Section title="Agent guidance">
      <p className="-mt-2 text-[13px] text-ink-muted">
        Instructions agents receive when they work on tasks in any team. Write
        them in Markdown.
      </p>
      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const text = textOf(new FormData(event.currentTarget), "guidance");
          update.mutate({ agentGuidance: text.trim() === "" ? null : text });
        }}
      >
        <MarkdownField
          key={saved ?? ""}
          label="Guidance"
          name="guidance"
          defaultValue={saved ?? ""}
          placeholder="Add guidance for agents…"
          mentions={useWorkspaceMentionSource()}
          error={error}
        />
        {error === undefined ? <ErrorAlert error={update.error} /> : null}
        <div className="flex gap-2">
          <Button type="submit" variant="primary" disabled={update.isPending}>
            Save
          </Button>
          {saved === null ? null : (
            <Button
              variant="ghost"
              disabled={update.isPending}
              onClick={() => update.mutate({ agentGuidance: null })}
            >
              Clear
            </Button>
          )}
        </div>
      </form>
    </Section>
  );
}

function TeamCreationSetting({ saved }: { saved: TeamCreation }) {
  const update = useWorkspaceWrite();
  return (
    <Section title="Team creation">
      <p className="-mt-2 text-[13px] text-ink-muted">
        Workspace owners and admins can always create teams. With Admins only,
        their API keys need the Admin permission for it.
      </p>
      <form
        className="grid max-w-xs gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const chosen = textOf(new FormData(event.currentTarget), "creation");
          update.mutate({ teamCreation: TeamCreation.parse(chosen) });
        }}
      >
        <SelectField
          label="Who can create teams"
          name="creation"
          defaultValue={saved}
        >
          <option value="everyone">Everyone</option>
          <option value="admins">Admins only</option>
        </SelectField>
        <ErrorAlert error={update.error} />
        <div>
          <Button type="submit" variant="primary" disabled={update.isPending}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

function Retention({
  title,
  description,
  name,
  saved,
  confirms = false,
}: {
  title: string;
  description: string;
  name: "eventRetentionDays" | "auditRetentionDays";
  saved: number;
  confirms?: boolean;
}) {
  const update = useWorkspaceWrite();
  const error = fieldErrors(update.error).get(`/${name}`);
  const input = useRef<HTMLInputElement>(null);
  const [confirming, setConfirming] = useState<number | null>(null);
  const save = (days: number) => update.mutate({ [name]: days });
  return (
    <Section title={title}>
      <p className="-mt-2 text-[13px] text-ink-muted">{description}</p>
      <form
        noValidate
        className="grid max-w-xs gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const days = Number(textOf(new FormData(event.currentTarget), name));
          update.reset();
          if (confirms && AuditRetentionDays.safeParse(days).success)
            setConfirming(days);
          else save(days);
        }}
      >
        <TextField
          ref={input}
          label="Days"
          name={name}
          type="number"
          inputMode="numeric"
          min={1}
          max={3650}
          step={1}
          required
          defaultValue={saved}
          error={error}
        />
        {error === undefined ? <ErrorAlert error={update.error} /> : null}
        <div>
          <Button type="submit" variant="primary" disabled={update.isPending}>
            Save
          </Button>
        </div>
      </form>
      <Dialog
        open={confirming !== null}
        onOpenChange={() => setConfirming(null)}
      >
        {confirming === null ? null : (
          <DialogContent
            title="Change audit log retention?"
            description={`Audit entries and records of changes made through an app connection are kept for ${dayCount(confirming)}. Older ones are hidden at once, and the next hourly cleanup deletes them. This cannot be undone.`}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              input.current?.focus();
            }}
          >
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="ghost">Cancel</Button>
              </DialogClose>
              <DialogClose asChild>
                <Button variant="primary" onClick={() => save(confirming)}>
                  Change retention
                </Button>
              </DialogClose>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </Section>
  );
}
