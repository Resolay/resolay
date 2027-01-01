import {
  type ActorId,
  createInitiativeRoute,
  meRoute,
  type Outcome,
} from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
  actorsQuery,
  api,
  captureSession,
  invalidateOutcomeProgress,
  meQuery,
  outcomeTasksQuery,
  projectsQuery,
  unconfirmed,
} from "../api.ts";
import { connectivity } from "../connectivity.ts";
import { errorAt, fieldErrors } from "../forms.ts";
import {
  emptyInitiative,
  type InitiativeDraft,
  initiativeQuery,
  initiativesQuery,
  keepInitiativeDraft,
  keptInitiativeDraft,
  type ShownInitiatives,
} from "../initiatives.ts";
import { outcomeTasksKey } from "../outcome-cache.ts";
import { whenNothingHasFocus } from "../shell/command-host.tsx";
import {
  duplicateNames,
  type EligibleActor,
  eligibleActors,
} from "../team-actors.ts";
import { Button } from "../ui/button.tsx";
import { DialogContent } from "../ui/dialog.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import {
  type MarkdownEditorHandle,
  useWorkspaceMentionSource,
} from "../ui/markdown.tsx";
import { TextField } from "../ui/text-field.tsx";

function SaveError({ error }: { error: Error | null }) {
  if (!error || isProblem(error, "actor-not-member")) return null;
  const text = isProblem(error, "planning-suspended")
    ? "Planning temporarily unavailable. Your draft is kept."
    : isProblem(error, "not-found")
      ? "The owner, a task or the project is no longer available. Check your choices and save again."
      : unconfirmed(error)
        ? "It’s unclear whether this initiative was saved. Your draft is kept, and saving again does not create it twice."
        : null;
  return text ? <FormAlert>{text}</FormAlert> : <ErrorAlert error={error} />;
}

export function InitiativeCreateDialog({
  outcome,
  members,
  list,
  reload,
  onClose,
}: {
  outcome: Outcome;
  members: readonly EligibleActor[];
  list: ShownInitiatives;
  reload: () => Promise<ShownInitiatives | undefined>;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const mentions = useWorkspaceMentionSource();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const { data: everyone = [] } = useQuery(actorsQuery);
  const home = outcome.id;
  const [draft, setDraft] = useState(
    () => keptInitiativeDraft(me.id, home) ?? emptyInitiative,
  );
  const [seenTag, setSeenTag] = useState(list.etag);
  const [checked, setChecked] = useState(false);
  const [filter, setFilter] = useState("");
  const goal = useRef<MarkdownEditorHandle>(null);
  const picker = useRef<HTMLFieldSetElement>(null);
  const keep = (next: InitiativeDraft) => {
    keepInitiativeDraft(me.id, home, next);
    setDraft(next);
  };
  const change = (patch: Partial<InitiativeDraft>) =>
    keep({ ...draft, ...patch, sent: undefined });

  const teamIds = outcome.teams.map(({ id }) => id);
  const isPublic = teams.some(
    ({ id, visibility }) => visibility === "public" && teamIds.includes(id),
  );
  const eligible = eligibleActors(
    isPublic ? "public" : "private",
    members,
    everyone,
    me.id,
  );
  const owners = [...eligible.members, ...eligible.others];
  const sameNames = duplicateNames(owners);
  const tasks = useQuery(outcomeTasksQuery(me.id, home, teamIds));
  const choices = (tasks.data ?? []).filter((task) =>
    teamIds.includes(task.projectId),
  );
  const picked = choices.filter(({ id }) => draft.taskIds.includes(id));
  const gone = tasks.data ? draft.taskIds.length - picked.length : 0;
  const wanted = filter.trim().toLowerCase();
  const shown = choices.filter(({ identifier, title }) =>
    `${identifier} ${title}`.toLowerCase().includes(wanted),
  );

  const create = useMutation({
    mutationFn: async (ready: InitiativeDraft) => {
      const { sent, tag } = ready;
      if (!sent || !tag) throw new Error("This initiative is not ready.");
      if (connectivity.current() === "offline")
        await api.request(meRoute).catch(() => undefined);
      return api.request(createInitiativeRoute, {
        params: { id: home },
        headers: { "idempotency-key": sent.key, "if-match": tag },
        body: sent.body,
      });
    },
    onMutate: () => captureSession(client),
    onSuccess: (saved, _, session) => {
      if (!session?.isCurrent()) return;
      keepInitiativeDraft(me.id, home);
      client.setQueryData(initiativeQuery(me.id, saved.id).queryKey, saved);
      void client.invalidateQueries(initiativesQuery(me.id, home));
    },
    onError: async (error, sent, session) => {
      if (
        !session?.isCurrent() ||
        unconfirmed(error) ||
        isProblem(error, "unauthenticated")
      )
        return;
      const refused = { ...sent, sent: undefined };
      if (!isProblem(error, "precondition-failed")) {
        keep(refused);
        void client.invalidateQueries({
          queryKey: outcomeTasksKey(me.id, home),
        });
        invalidateOutcomeProgress(client, session, home);
        return;
      }
      const latest = await reload();
      if (!latest || !session.isCurrent()) return;
      setSeenTag(latest.etag);
      keep({ ...refused, tag: undefined });
    },
  });

  const noGoal = checked && !draft.goal.trim();
  const noTasks = checked && !picked.length;
  const errors = fieldErrors(create.error);
  const submit = () => {
    if (create.isPending) return;
    setChecked(true);
    if (!draft.sent) {
      if (!draft.goal.trim()) return goal.current?.focus();
      if (!picked.length)
        return picker.current?.querySelector("input")?.focus();
    }
    const { name, goal: text, targetOn } = draft;
    const ready = {
      ...draft,
      tag: draft.tag ?? seenTag,
      sent: draft.sent ?? {
        key: idempotencyKey(),
        body: {
          name,
          goal: text,
          ownerId: draft.ownerId as ActorId,
          targetOn,
          taskIds: picked.map(({ id }) => id),
        },
      },
    };
    keep(ready);
    create.mutate(ready, {
      onSuccess: ({ id }) => {
        onClose();
        void navigate({ to: "/initiative/$id", params: { id } }).then(() =>
          whenNothingHasFocus(),
        );
      },
    });
  };
  const dismiss = (event?: Event) => {
    event?.preventDefault();
    if (create.isPending) return;
    if (draft !== emptyInitiative) {
      if (!window.confirm("Discard this initiative?")) return;
      keepInitiativeDraft(me.id, home);
    }
    onClose();
  };

  return (
    <DialogContent
      title="Create initiative"
      description="An initiative is a goal with an owner, a target date and the tasks it requires."
      onEscapeKeyDown={dismiss}
      onInteractOutside={dismiss}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <fieldset
          disabled={create.isPending}
          inert={create.isPending}
          className="grid min-w-0 gap-4"
        >
          <TextField
            label="Name"
            error={errorAt(errors, "/name")}
            value={draft.name}
            onChange={(event) => change({ name: event.target.value })}
            required
            maxLength={255}
            autoFocus
          />
          <MarkdownField
            ref={goal}
            label="Goal"
            hint="What is true when this is done?"
            error={noGoal ? "Enter a goal." : errorAt(errors, "/goal")}
            defaultValue={draft.goal}
            mentions={mentions}
            onChange={(text) => change({ goal: text })}
          />
          <SelectField
            label="Owner"
            error={
              isProblem(create.error, "actor-not-member")
                ? create.error.message
                : errorAt(errors, "/ownerId")
            }
            value={draft.ownerId}
            onChange={(event) =>
              change({ ownerId: event.target.value as ActorId })
            }
            required
          >
            <option value="" disabled>
              Choose an owner
            </option>
            {owners.map(({ id, displayName, handle }) => (
              <option key={id} value={id}>
                {sameNames.has(displayName)
                  ? `${displayName} (@${handle})`
                  : displayName}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Target date"
            type="date"
            error={errorAt(errors, "/targetOn")}
            value={draft.targetOn}
            onChange={(event) => change({ targetOn: event.target.value })}
            required
          />
          <fieldset ref={picker} className="grid min-w-0 gap-1.5">
            <legend className="mb-1.5 text-[13px] font-medium">
              Required tasks ({picked.length} picked)
            </legend>
            {tasks.isError && !tasks.data ? (
              <FormAlert>
                Tasks could not load.{" "}
                <Button onClick={() => void tasks.refetch()}>Try again</Button>
              </FormAlert>
            ) : !tasks.data ? (
              <p role="status" className="text-ink-muted">
                Loading tasks…
              </p>
            ) : choices.length === 0 ? (
              <p className="text-ink-muted">
                This project has no tasks yet. Add one before you create an
                initiative.
              </p>
            ) : (
              <>
                <TextField
                  label="Find a task"
                  type="search"
                  autoComplete="off"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.preventDefault();
                  }}
                />
                <div className="grid max-h-48 overflow-y-auto rounded-md border border-line p-1">
                  {shown.map(({ id, identifier, title }) => (
                    <label
                      key={id}
                      className="flex min-h-8 min-w-0 items-center gap-2 rounded px-1.5 py-1 hover:bg-hover any-pointer-coarse:min-h-11"
                    >
                      <input
                        type="checkbox"
                        className="shrink-0"
                        checked={draft.taskIds.includes(id)}
                        onChange={(event) =>
                          change({
                            taskIds: event.target.checked
                              ? [...draft.taskIds, id]
                              : draft.taskIds.filter((other) => other !== id),
                          })
                        }
                      />
                      <span className="min-w-0 wrap-anywhere">
                        <span className="text-ink-muted">{identifier}</span>{" "}
                        {title}
                      </span>
                    </label>
                  ))}
                  {shown.length === 0 && (
                    <p className="p-1.5 text-ink-muted">No matching tasks</p>
                  )}
                </div>
              </>
            )}
            {gone > 0 && (
              <p className="text-xs text-ink-muted">
                Picked tasks that left this project: {gone}. They are not
                included.
              </p>
            )}
            {(noTasks || errorAt(errors, "/taskIds")) && (
              <p role="alert" className="text-xs text-danger">
                {noTasks
                  ? "Pick at least one task."
                  : errorAt(errors, "/taskIds")}
              </p>
            )}
          </fieldset>
          {isProblem(create.error, "precondition-failed") ? (
            <FormAlert>
              The initiatives of this project changed, so yours was not saved.
              Your draft is kept. Look at the current ones, then save again.
              <ul className="mt-1 max-h-32 list-disc overflow-y-auto pl-5">
                {list.rows.map(({ id, name }) => (
                  <li key={id} className="wrap-anywhere">
                    {name}
                  </li>
                ))}
              </ul>
            </FormAlert>
          ) : (
            <SaveError error={create.error} />
          )}
          <p className="text-ink-muted">
            Everyone who can open this project, now or later, sees the name,
            goal, owner and target date.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={() => dismiss()}>Cancel</Button>
            <Button variant="primary" type="submit">
              Create initiative
            </Button>
          </div>
        </fieldset>
      </form>
    </DialogContent>
  );
}
