import {
  deleteTeamRoute,
  getTeamDeletionPreviewRoute,
  type Project,
  type TeamDeletionBlocker,
  TeamDeletionPreview,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { api, meQuery, offlineMessage } from "../api.ts";
import { isFollowed } from "../follow-changes.ts";
import { focusPageHeading, useCommandHost } from "../shell/command-host.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { useWriteTrigger } from "../ui/menu.tsx";
import { Section } from "../ui/section.tsx";
import { TextField } from "../ui/text-field.tsx";

const reasons: Record<TeamDeletionBlocker, string> = {
  members: "The team has other members.",
  tasks: "The team has tasks.",
  taskAliases: "Task identifiers still use this team's key.",
  projects: "The team takes part in projects.",
  views: "The team has shared views.",
  templates: "The team has task templates.",
  webhooks: "The team has webhooks.",
  channels: "The team has chat channels.",
  labels: "The team has labels.",
  groups: "The team has label groups.",
  pullRequestRules: "The team has custom pull request rules.",
  settings: "The team has custom settings.",
  statuses: "The team has custom statuses.",
};

const labels = {
  openTasks: "Open tasks",
  closedTasks: "Closed tasks",
  archivedTasks: "Archived tasks",
  comments: "Comments",
  ledProjects: "Projects led",
  sharedProjects: "Shared projects",
  people: "People",
  agents: "Agents",
  webhooks: "Webhooks",
  channels: "Chat channels",
  sharedViews: "Shared views",
  templates: "Templates",
  pullRequestLinks: "Pull request links",
} satisfies Record<keyof TeamDeletionPreview["counts"], string>;

type Attempt = { preview: TeamDeletionPreview; request: string };

function changed(error: Error | null) {
  return isProblem(error, "team-changed") || isProblem(error, "team-not-empty");
}

export function DeleteTeam({ project }: { project: Project }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { announce } = useCommandHost();
  const offline = useWriteTrigger();
  const cancel = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState<Attempt>();
  const [typed, setTyped] = useState("");
  const preview = attempt?.preview;
  const { name, key } = preview?.team ?? project;

  async function showTeams(deadline?: string) {
    await navigate({ to: "/teams", replace: true });
    void client.invalidateQueries({ predicate: isFollowed });
    requestAnimationFrame(() => {
      focusPageHeading();
      if (deadline) {
        const date = new Date(deadline).toLocaleString(undefined, {
          dateStyle: "medium",
          timeStyle: "long",
        });
        announce(`${name} deleted. Restore before ${date}.`);
      }
    });
  }

  function review(preview: TeamDeletionPreview) {
    setTyped("");
    setAttempt({ preview, request: crypto.randomUUID() });
  }

  function onError(error: Error) {
    if (isProblem(error) && error.status === 404) void showTeams();
    if (isProblem(error) && changed(error)) {
      const fresh = TeamDeletionPreview.safeParse(error.problem.preview);
      if (fresh.success) review(fresh.data);
      else setAttempt(undefined);
      requestAnimationFrame(() => cancel.current?.focus());
    }
    if (error.message === offlineMessage && navigator.onLine)
      void client.refetchQueries(meQuery);
  }

  const read = useMutation({
    mutationFn: () =>
      api.request(getTeamDeletionPreviewRoute, {
        params: { key: project.key },
      }),
  });
  const remove = useMutation({
    mutationFn: ({ preview, request }: Attempt) =>
      api.request(deleteTeamRoute, {
        params: { key },
        body: { key, token: preview.token },
        headers: { "idempotency-key": request },
      }),
    onSuccess: (receipt) => showTeams(receipt.deletionDeadline),
    onError,
  });
  const error = read.error ?? remove.error;
  const forbidden = isProblem(error) && error.status === 403;
  const allowed = preview?.reasons?.length === 0 && !forbidden;
  const description = allowed
    ? `Everyone will lose access now. You can restore this team for 30 days in Teams > Recently deleted. Then its tasks, archived tasks, comments and settings will be permanently removed. Logs, backups and sent messages may keep copies. The key ${key} stays reserved.`
    : "This team cannot be deleted yet.";

  return (
    <Section title="Delete team">
      <p>
        Everyone loses access immediately, and you have 30 days to restore the
        team.
      </p>
      <Dialog
        open={read.isSuccess || read.isError}
        onOpenChange={(open) => {
          if (remove.isPending) return;
          if (open) read.mutate(undefined, { onSuccess: review, onError });
          else {
            read.reset();
            remove.reset();
            setAttempt(undefined);
            setTyped("");
          }
        }}
      >
        <DialogTrigger asChild>
          <Button
            className="justify-self-start text-danger"
            disabled={read.isPending}
            {...offline}
          >
            {read.isPending ? "Checking team…" : "Delete team"}
          </Button>
        </DialogTrigger>
        <DialogContent
          title={`Delete ${name} (${key})?`}
          description={description}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancel.current?.focus();
          }}
        >
          <div role="status" className="empty:sr-only">
            {changed(error) && "The team changed. Review the new details."}
          </div>
          {forbidden ? (
            <FormAlert>
              Only someone who manages this team can delete it.
            </FormAlert>
          ) : error?.message === offlineMessage ? (
            <FormAlert>
              Deletion could not be confirmed. Try again when you're online.
            </FormAlert>
          ) : (
            <ErrorAlert error={changed(error) ? null : error} />
          )}
          {allowed && preview ? (
            <>
              <dl className="grid gap-2 sm:grid-cols-2">
                {(Object.keys(labels) as (keyof typeof labels)[]).map(
                  (field) =>
                    preview.counts[field] > 0 && (
                      <div className="flex justify-between gap-2" key={field}>
                        <dt>{labels[field]}</dt>
                        <dd>{preview.counts[field]}</dd>
                      </div>
                    ),
                )}
              </dl>
              <p>Personal views and favorites for this team go too.</p>
              <TextField
                label={`Type ${key} to confirm.`}
                autoComplete="off"
                spellCheck={false}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </>
          ) : preview?.reasons?.length ? (
            <ul className="grid gap-2">
              {preview.reasons.map((reason) => (
                <li key={reason}>{reasons[reason]}</li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <DialogClose asChild>
              <Button ref={cancel} variant="ghost" disabled={remove.isPending}>
                {allowed ? "Cancel" : "Close"}
              </Button>
            </DialogClose>
            {allowed && attempt && (
              <Button
                variant="primary"
                disabled={typed !== key || remove.isPending}
                {...offline}
                onClick={() => remove.mutate(attempt)}
              >
                Delete team
              </Button>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
