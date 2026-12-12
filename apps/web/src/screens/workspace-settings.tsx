import { type UpdateWorkspace, updateWorkspaceRoute } from "@resolay/schema";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  actorsQuery,
  api,
  instanceQuery,
  meQuery,
  projectsQuery,
  workspaceQuery,
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { Button } from "../ui/button.tsx";
import { MarkdownField } from "../ui/fields.tsx";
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
  return me.role === "admin" ? <WorkspaceSettings /> : <NotFound />;
}

function WorkspaceSettings() {
  const { data: workspace } = useSuspenseQuery(workspaceQuery);
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 gap-10 px-6 py-8">
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Workspace</h1>
      </header>
      <WorkspaceName saved={workspace.name} />
      <AgentGuidance saved={workspace.agentGuidance} />
      <EventRetention saved={workspace.eventRetentionDays} />
    </div>
  );
}

function useWorkspaceWrite() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateWorkspace) =>
      api.request(updateWorkspaceRoute, { body }),
    onSuccess: (updated) => {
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
        Instructions agents receive when they work on tasks in any project.
        Write them in Markdown.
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

function EventRetention({ saved }: { saved: number }) {
  const update = useWorkspaceWrite();
  const error = fieldErrors(update.error).get("/eventRetentionDays");
  return (
    <Section title="Event retention">
      <p className="-mt-2 text-[13px] text-ink-muted">
        Resolay deletes events and archived notifications older than this, from
        1 to 3650 days.
      </p>
      <form
        noValidate
        className="grid max-w-xs gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate({
            eventRetentionDays: Number(
              textOf(new FormData(event.currentTarget), "eventRetentionDays"),
            ),
          });
        }}
      >
        <TextField
          label="Days"
          name="eventRetentionDays"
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
    </Section>
  );
}
