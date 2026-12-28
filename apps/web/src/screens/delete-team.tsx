import {
  deleteTeamRoute,
  getTeamDeletionPreviewRoute,
  type Project,
  TeamDeletionPreview,
  type TeamDeletionReceipt,
} from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  api,
  meQuery,
  networkFailures,
  offlineMessage,
  projectById,
  projectsQuery,
} from "../api.ts";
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

const summary =
  "Everyone will lose access now, and you can restore this team for 30 days.";

function warning(key: string, projects: number) {
  const restoreWithProjects =
    "You can restore the team and its projects for 30 days in Teams > Recently deleted. After that, its projects, tasks, comments and settings will be permanently removed.";
  const removal = projects
    ? `This will delete ${projects} ${projects === 1 ? "project" : "projects"} with the team. ${restoreWithProjects}`
    : "You can restore this team for 30 days in Teams > Recently deleted. Then its tasks, archived tasks, comments and settings will be permanently removed.";
  return `Everyone will lose access now. ${removal} Logs, backups and sent messages may keep copies. The key ${key} stays reserved.`;
}

function Blockers({ blockers }: { blockers: TeamDeletionPreview["blockers"] }) {
  const {
    ledProjects,
    taskLinks,
    readableTaskLinkCount,
    requiresWorkspaceOwnerReview,
  } = blockers;
  const more = readableTaskLinkCount - taskLinks.length;
  function taskLink({ identifier, title }: (typeof taskLinks)[number]["from"]) {
    return (
      <Link
        className="underline"
        to="/tasks/$identifier"
        params={{ identifier }}
      >
        {identifier} {title}
      </Link>
    );
  }
  return (
    <ul className="grid gap-2 wrap-anywhere">
      {ledProjects.map(({ id, name, otherTeamsDeleted }) => (
        <li key={id}>
          <Link className="underline" to="/project/$id" params={{ id }}>
            {name}
          </Link>
          .{" "}
          {otherTeamsDeleted
            ? "Restore the other teams from Recently deleted and remove them from this project first."
            : "Choose another lead team first."}
        </li>
      ))}
      {taskLinks.map(({ kind, from, to }) => (
        <li key={`${kind}-${from.id}-${to.id}`}>
          {taskLink(from)} {kind === "parent" ? "is a sub-task of" : "blocks"}{" "}
          {taskLink(to)}
        </li>
      ))}
      {more > 0 && <li>and {more} more</li>}
      {requiresWorkspaceOwnerReview && (
        <li>A workspace owner must review hidden links.</li>
      )}
    </ul>
  );
}

const labels = {
  openTasks: "Open tasks",
  closedTasks: "Closed tasks",
  archivedTasks: "Archived tasks",
  comments: "Comments",
  ledProjects: "Projects to delete with this team",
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

  async function showTeams(receipt?: TeamDeletionReceipt, repeated = false) {
    const here = cancel.current;
    if (receipt) {
      const { queryKey } = projectsQuery;
      void client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, (teams) =>
        teams?.filter(({ id }) => id !== receipt.teamId),
      );
    }
    if (here) await navigate({ to: "/teams", replace: true });
    void client.invalidateQueries({ predicate: isFollowed });
    if (!here) return;
    requestAnimationFrame(focusPageHeading);
    if (!receipt) return;
    if (repeated) {
      const teams = await client.fetchQuery(projectsQuery).catch(() => null);
      if (!teams || projectById(teams, receipt.teamId)) return;
    }
    if (location.pathname !== "/teams") return;
    const date = new Date(receipt.deletionDeadline).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "long",
    });
    announce(`${name} deleted. Restore before ${date}.`);
  }

  function review(preview: TeamDeletionPreview) {
    setTyped("");
    setAttempt({ preview, request: idempotencyKey() });
  }

  function onError(error: Error) {
    if (isProblem(error) && error.status === 404) return void showTeams();
    if (isProblem(error) && changed(error)) {
      const fresh = TeamDeletionPreview.safeParse(error.problem.preview);
      if (fresh.success) review(fresh.data);
      else setAttempt(undefined);
      requestAnimationFrame(() => cancel.current?.focus());
    }
    if (
      (networkFailures.has(error) || error.message === offlineMessage) &&
      navigator.onLine
    )
      void client.refetchQueries(meQuery);
  }

  const read = useMutation({
    mutationFn: () =>
      api.request(getTeamDeletionPreviewRoute, {
        params: { key: project.key },
      }),
  });
  function readPreview() {
    read.mutate(undefined, { onSuccess: review, onError });
  }
  const remove = useMutation({
    mutationFn: ({ preview, request }: Attempt & { repeated: boolean }) =>
      api.request(deleteTeamRoute, {
        params: { key },
        body: { key, token: preview.token },
        headers: { "idempotency-key": request },
      }),
    onSuccess: (receipt, { repeated }) => showTeams(receipt, repeated),
    onError,
  });
  const error = read.error ?? remove.error;
  const forbidden = isProblem(error) && error.status === 403;
  const allowed = preview && !preview.reasons?.length && !forbidden;
  const description = allowed
    ? warning(key, preview.counts.ledProjects)
    : preview
      ? "This team cannot be deleted yet."
      : summary;

  return (
    <Section title="Delete team">
      <p>{summary}</p>
      <Dialog
        open={!read.isIdle}
        onOpenChange={(open) => {
          if (remove.isPending) return;
          if (open) readPreview();
          else {
            read.reset();
            remove.reset();
            setAttempt(undefined);
          }
        }}
      >
        <DialogTrigger asChild>
          <Button className="justify-self-start text-danger" {...offline}>
            Delete team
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
          {allowed ? (
            <>
              <dl className="grid gap-2 sm:grid-cols-2 sm:gap-x-8">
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
              {preview.projectsToDelete?.length ? (
                <ul className="max-h-32 overflow-y-auto wrap-anywhere">
                  {preview.projectsToDelete.map(({ id, name, archived }) => (
                    <li key={id}>
                      {name}
                      {archived && " (archived)"}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p>Personal views and favorites for this team go too.</p>
              <p>
                Webhooks and channels stop now and stay paused after a restore.
              </p>
              <TextField
                label={`Type ${key} to confirm.`}
                autoComplete="off"
                spellCheck={false}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </>
          ) : preview?.reasons?.length ? (
            <Blockers blockers={preview.blockers} />
          ) : null}
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <DialogClose asChild>
              <Button ref={cancel} variant="ghost" disabled={remove.isPending}>
                {allowed ? "Cancel" : "Close"}
              </Button>
            </DialogClose>
            {read.isError && !forbidden && (
              <Button onClick={readPreview}>Try again</Button>
            )}
            {allowed && attempt && (
              <Button
                variant="primary"
                disabled={typed !== key || remove.isPending}
                {...offline}
                onClick={() =>
                  remove.mutate({
                    ...attempt,
                    repeated: remove.variables?.request === attempt.request,
                  })
                }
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
