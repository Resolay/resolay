import {
  type ActorId,
  type Initiative,
  meRoute,
  type Outcome,
  type OutcomeId,
  type Task,
  type TaskId,
  type UpdateInitiative,
} from "@resolay/schema";
import { idempotencyKey, isProblem } from "@resolay/sdk";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import {
  actorsQuery,
  api,
  captureSession,
  invalidateOutcomeProgress,
  membersQuery,
  meQuery,
  outcomesQuery,
  outcomeTasksQuery,
  projectsQuery,
  unconfirmed,
} from "../api.ts";
import { connectivity } from "../connectivity.ts";
import { shortDay } from "../due.ts";
import { errorAt, fieldErrors } from "../forms.ts";
import {
  emptyDraft,
  keepPlanDraft,
  keptPlanDraft,
  type PlanDraft,
  type PlanId,
  type PlanKind,
  type Planned,
  planKinds,
  planQuery,
  plansQuery,
  type ShownPlans,
} from "../initiatives.ts";
import { useActorNames } from "../names.ts";
import { useCommandHost, whenNothingHasFocus } from "../shell/command-host.tsx";
import { eligibleActors } from "../team-actors.ts";
import { DelegateOptions } from "../ui/actor-picker.tsx";
import { Button } from "../ui/button.tsx";
import { DialogContent } from "../ui/dialog.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { useWorkspaceMentionSource } from "../ui/markdown.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useToday } from "../ui/when.tsx";

type Ready = Partial<PlanDraft> & {
  tag: string;
  sent: NonNullable<PlanDraft["sent"]>;
};

export function refusal(error: unknown, missing: string, again?: boolean) {
  if (isProblem(error, "outcome-archived"))
    return `The project is archived${again ? "" : ", so nothing was saved"}.`;
  if (isProblem(error, "task-archived"))
    return "The task is archived, so nothing was saved.";
  if (isProblem(error, "initiative-withdrawn"))
    return "The initiative is withdrawn, so nothing was saved.";
  if (isProblem(error, "not-found"))
    return `The ${missing} is no longer available${again ? "" : ", so nothing was saved"}.`;
  return undefined;
}

type Read = { isError: boolean; data: unknown; refetch: () => unknown };

export function retryOf(...reads: Read[]) {
  const failed = reads.filter((read) => read.isError && !read.data);
  return failed.length
    ? () => void Promise.all(failed.map((read) => read.refetch()))
    : undefined;
}

export function useProjectTasks(projects: Outcome[] | undefined) {
  const { data: me } = useSuspenseQuery(meQuery);
  const lists = useQueries({
    queries: (projects ?? []).map(({ id, teams }) =>
      outcomeTasksQuery(
        me.id,
        id,
        teams.map((team) => team.id),
      ),
    ),
  });
  const choices = lists.every((list) => list.data)
    ? projects?.flatMap(({ name, teams }, at) =>
        (lists[at]?.data ?? [])
          .filter((task) => teams.some(({ id }) => id === task.projectId))
          .map((task) => ({
            ...task,
            project: projects.length > 1 ? name : undefined,
          })),
      )
    : undefined;
  return { choices, lists };
}

export function TaskName({
  task,
}: {
  task: Pick<Task, "identifier" | "title"> & { project?: string | undefined };
}) {
  return (
    <>
      <span className="text-ink-muted">{task.identifier}</span> {task.title}
      {task.project && (
        <span className="block text-ink-muted">{task.project}</span>
      )}
    </>
  );
}

export function Choices<T>({
  one,
  choices,
  retry,
  empty,
  text,
  children,
}: {
  one: "task" | "project";
  choices: T[] | undefined;
  retry: (() => void) | undefined;
  empty: string;
  text: (choice: T) => string;
  children: (choice: T) => ReactNode;
}) {
  const [filter, setFilter] = useState("");
  if (retry)
    return (
      <FormAlert>
        {one === "task" ? "Tasks" : "Projects"} could not load.{" "}
        <Button onClick={retry}>Try again</Button>
      </FormAlert>
    );
  if (!choices)
    return (
      <p role="status" className="text-ink-muted">
        Loading {one}s…
      </p>
    );
  if (!choices.length) return <p className="text-ink-muted">{empty}</p>;
  const wanted = filter.trim().toLowerCase();
  const shown = choices.filter((choice) =>
    text(choice).toLowerCase().includes(wanted),
  );
  return (
    <>
      <TextField
        label={`Find a ${one}`}
        type="search"
        autoComplete="off"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.preventDefault();
        }}
      />
      <div className="grid max-h-48 overflow-y-auto rounded-md border border-line p-1">
        {shown.map(children)}
        {shown.length === 0 && (
          <p className="p-1.5 text-ink-muted">No matching {one}s</p>
        )}
      </div>
    </>
  );
}

function Tick({
  list,
  id,
  onChange,
  children,
}: {
  list: string[];
  id: string;
  onChange: (list: string[]) => void;
  children: ReactNode;
}) {
  return (
    <label className="flex min-h-8 min-w-0 items-center gap-2 rounded px-1.5 py-1 hover:bg-hover any-pointer-coarse:min-h-11">
      <input
        type="checkbox"
        className="shrink-0"
        checked={list.includes(id)}
        onChange={(event) =>
          onChange(
            event.target.checked
              ? [...list, id]
              : list.filter((other) => other !== id),
          )
        }
      />
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </label>
  );
}

export function PlanDialog({
  kind,
  outcome,
  base,
  onClose,
}: {
  kind: PlanKind;
  outcome: Outcome;
  base: ShownPlans | Planned;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const mentions = useWorkspaceMentionSource();
  const { announce } = useCommandHost();
  const actorName = useActorNames();
  const today = useToday();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const { data: everyone = [] } = useQuery(actorsQuery);
  const home = outcome.id;
  const id = "rows" in base ? undefined : base.id;
  const form = id ?? home;
  const owned = kind === "initiative";
  const parent = planKinds[kind];
  const [draft, setDraft] = useState(
    () => keptPlanDraft(me.id, kind, form) ?? {},
  );
  const [seen, setSeen] = useState(base);
  const current = "rows" in seen ? undefined : seen;
  const now:
    | Partial<Omit<Initiative, "id" | "homeOutcomeId" | "etag">>
    | undefined = current;
  const values = { ...emptyDraft, ...current, ...draft };
  const keep = (next: Partial<PlanDraft>) => {
    keepPlanDraft(me.id, kind, form, next);
    setDraft(next);
  };
  const unclear = draft.unclear || draft.sent !== undefined;
  const change = (patch: Partial<PlanDraft>) =>
    keep({
      ...draft,
      ...patch,
      tag: draft.tag ?? current?.etag,
      sent: undefined,
      unclear,
    });

  const members = useQueries({
    queries: outcome.teams.map((team) => membersQuery(team.key)),
  }).flatMap((result) => result.data?.map(({ actor }) => actor) ?? []);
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
  const listed = (ownerId: string) =>
    [...eligible.members, ...eligible.others].some(({ id }) => id === ownerId);
  const ownerId =
    values.ownerId === now?.ownerId || listed(values.ownerId)
      ? values.ownerId
      : "";
  const others = useQuery({
    ...outcomesQuery(me.id),
    enabled: owned && !id,
  });
  const linkable = others.data?.filter((other) => other.id !== home);
  const linked =
    linkable?.filter((other) => values.linkedOutcomeIds.includes(other.id)) ??
    [];
  const tasks = useProjectTasks(
    id ? undefined : owned ? others.data && [outcome, ...linked] : [outcome],
  );
  const picked = (tasks.choices ?? []).filter(({ id }) =>
    values.taskIds.includes(id),
  );
  const [told, setTold] = useState("");
  const [names] = useState(() => new Map<string, string>());
  const [projectOf] = useState(() => new Map<string, OutcomeId | null>());
  for (const { id, name } of linkable ?? []) names.set(id, name);
  for (const { id, identifier, title, outcomeId } of tasks.choices ?? []) {
    names.set(id, `${identifier} ${title}`);
    projectOf.set(id, outcomeId);
  }
  const gone = [
    ...(linkable ? values.linkedOutcomeIds : []),
    ...(tasks.choices ? values.taskIds : []),
  ].filter(
    (id) =>
      !draft.sent && ![...linked, ...picked].some((pick) => pick.id === id),
  );
  if (told && tasks.choices && !draft.sent && !gone.length) setTold("");

  const save = useMutation({
    mutationFn: async ({ sent: { key, body }, tag }: Ready) => {
      if (connectivity.current() === "offline")
        await api.request(meRoute).catch(() => undefined);
      const headers = { "idempotency-key": key, "if-match": tag };
      return "taskIds" in body
        ? api.request(parent.create, { params: { id: home }, headers, body })
        : api.request(parent.update, {
            params: { id: id as PlanId },
            headers,
            body,
          });
    },
    onMutate: () => captureSession(client),
    onSuccess: (saved, _, session) => {
      if (!session?.isCurrent()) return;
      keepPlanDraft(me.id, kind, form);
      client.setQueryData(planQuery(me.id, kind, saved.id).queryKey, saved);
      void client.invalidateQueries(plansQuery(me.id, kind, home));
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
          queryKey: ["tasks", "outcome", me.id],
        });
        if (id) void client.invalidateQueries(planQuery(me.id, kind, id));
        invalidateOutcomeProgress(client, session, home);
        return;
      }
      const { queryKey } = id
        ? planQuery(me.id, kind, id)
        : plansQuery(me.id, kind, home);
      const latest = await client
        .refetchQueries({ queryKey }, { throwOnError: true })
        .then(() => client.getQueryData(queryKey))
        .catch(() => undefined);
      if (!latest || !session.isCurrent()) return;
      setSeen(latest);
      keep({
        ...refused,
        tag: latest.etag,
        unclear: id ? undefined : sent.unclear,
      });
    },
  });

  const errors = fieldErrors(save.error);
  const taken = isProblem(save.error, "task-in-milestone");
  const tasksError = taken
    ? "A picked task is already in another milestone of this project. Untick it, then save again."
    : errorAt(errors, "/taskIds");
  const discard = () => {
    keepPlanDraft(me.id, kind, form);
    onClose();
  };
  const { name, goal, targetOn } = values;
  const mine = {
    name,
    ...(owned && { goal, ownerId: ownerId as ActorId }),
    targetOn,
  };
  const differs = (field: keyof typeof mine) => mine[field] !== now?.[field];
  const fields = (
    [
      ["name", "Name", now?.name],
      ["goal", "Goal", now?.goal],
      ["ownerId", "Owner", now?.ownerId && actorName(now.ownerId)],
      [
        "targetOn",
        "Target date",
        now?.targetOn && shortDay(now.targetOn, today),
      ],
    ] as const
  ).filter(([field]) => field in mine);
  const submit = () => {
    const edit: UpdateInitiative = { ...mine };
    for (const [field] of fields)
      if (!differs(field) && !(unclear && field in draft)) delete edit[field];
    const body = current
      ? edit
      : {
          ...mine,
          taskIds: picked.map(({ id }) => id),
          ...(linked.length > 0 && {
            linkedOutcomeIds: linked.map(({ id }) => id),
          }),
        };
    if (!draft.sent && !Object.keys(body).length) return discard();
    if (gone.length > 0 && told !== gone.join()) return setTold(gone.join());
    const ready = {
      ...draft,
      unclear,
      tag: draft.tag ?? seen.etag,
      sent: draft.sent ?? { key: idempotencyKey(), body },
    };
    keep(ready);
    save.mutate(ready, {
      onSuccess: (saved) => {
        onClose();
        if (id) announce(`Saved changes to the ${kind}.`, true);
        else
          void navigate({
            to: `/${kind}/$id`,
            params: { id: saved.id },
          }).then(() => whenNothingHasFocus());
      },
    });
  };
  const dismiss = (event?: Event) => {
    event?.preventDefault();
    if (save.isPending) return;
    if (!Object.keys(draft).length) return onClose();
    const what = id ? "your changes" : `this ${kind}`;
    if (window.confirm(`Discard ${what}?`)) discard();
  };
  return (
    <DialogContent
      title={id ? `Edit ${kind}` : `Create ${kind}`}
      description={
        !id
          ? parent.about
          : owned
            ? "Change its name, goal, owner or target date."
            : "Change its name or target date."
      }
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
          disabled={save.isPending}
          inert={save.isPending}
          className="grid min-w-0 gap-4"
        >
          <TextField
            label="Name"
            error={errorAt(errors, "/name")}
            value={values.name}
            onChange={(event) => change({ name: event.target.value })}
            required
            maxLength={255}
            autoFocus
          />
          {owned && (
            <>
              <MarkdownField
                key={current?.etag}
                label="Goal"
                hint="What is true when this is done?"
                error={errorAt(errors, "/goal")}
                defaultValue={values.goal}
                mentions={mentions}
                onChange={(goal) => change({ goal })}
              />
              <SelectField
                label="Owner"
                error={
                  isProblem(save.error, "actor-not-member")
                    ? save.error.message
                    : errorAt(errors, "/ownerId")
                }
                value={ownerId}
                onChange={(event) =>
                  change({ ownerId: event.target.value as ActorId })
                }
                required
              >
                <option value="" disabled>
                  Choose an owner
                </option>
                <DelegateOptions {...eligible} />
                {now?.ownerId && !listed(now.ownerId) && (
                  <option value={now.ownerId}>{actorName(now.ownerId)}</option>
                )}
              </SelectField>
            </>
          )}
          <TextField
            label="Target date"
            type="date"
            error={errorAt(errors, "/targetOn")}
            value={values.targetOn}
            onChange={(event) => change({ targetOn: event.target.value })}
            required
          />
          {!id && owned && (
            <fieldset className="grid min-w-0 gap-1.5">
              <legend className="mb-1.5 text-[13px] font-medium">
                Linked projects, optional ({linked.length} picked)
              </legend>
              <Choices
                one="project"
                choices={linkable}
                retry={retryOf(others)}
                empty="There is no other project to link."
                text={(other) => other.name}
              >
                {(other) => (
                  <Tick
                    key={other.id}
                    list={values.linkedOutcomeIds}
                    id={other.id}
                    onChange={(ids) =>
                      change({
                        linkedOutcomeIds: ids as OutcomeId[],
                        taskIds: values.taskIds.filter(
                          (task) => projectOf.get(task) !== other.id,
                        ),
                      })
                    }
                  >
                    {other.name}
                  </Tick>
                )}
              </Choices>
            </fieldset>
          )}
          {!id && (
            <fieldset className="grid min-w-0 gap-1.5">
              <legend className="mb-1.5 text-[13px] font-medium">
                Required tasks, at least one ({picked.length} picked)
              </legend>
              <Choices
                one="task"
                choices={tasks.choices}
                retry={retryOf(others, ...tasks.lists)}
                empty={
                  owned
                    ? "No tasks yet. Add one to this project, or link a project that has tasks."
                    : "This project has no tasks yet. Add one before you create a milestone."
                }
                text={(task) => `${task.identifier} ${task.title}`}
              >
                {(task) => (
                  <Tick
                    key={task.id}
                    list={values.taskIds}
                    id={task.id}
                    onChange={(ids) => change({ taskIds: ids as TaskId[] })}
                  >
                    <TaskName task={task} />
                  </Tick>
                )}
              </Choices>
              {tasksError && (
                <p role="alert" className="text-xs text-danger">
                  {tasksError}
                </p>
              )}
            </fieldset>
          )}
          {gone.length > 0 && (
            <FormAlert>
              Left out, because archived or no longer available:{" "}
              {gone
                .map((id) => names.get(id) ?? "an unreadable pick")
                .join(", ")}
              .
              {told === gone.join() &&
                ` Nothing is saved yet. Press Create ${kind} again to confirm.`}
            </FormAlert>
          )}
          {isProblem(save.error, "precondition-failed") ||
          (!id && draft.unclear && save.isIdle) ? (
            <FormAlert>
              {current
                ? `${save.variables?.unclear ? "Your earlier save may already be applied." : `This ${kind} changed, so nothing was saved.`} Your draft is kept. ${now?.withdrawn ? "This initiative is withdrawn and can be changed again after it is reinstated." : "Look at the current values, then save again."}`
                : draft.unclear
                  ? `Your earlier save may be in this list${owned ? ", or withdrawn since" : ""}. Your draft is kept. Save again only if it is ${owned ? "neither" : "not"}.`
                  : `The ${kind}s of this project changed, so yours was not saved. Your draft is kept. Look at the current ones, then save again.`}
              <ul className="mt-1 max-h-32 list-disc overflow-y-auto pl-5">
                {"rows" in base
                  ? base.rows.map(({ id, name }) => (
                      <li key={id} className="wrap-anywhere">
                        {name}
                      </li>
                    ))
                  : fields.map(
                      ([field, label, now]) =>
                        differs(field) && (
                          <li key={field} className="wrap-anywhere">
                            {label} is now: {now}
                          </li>
                        ),
                    )}
              </ul>
            </FormAlert>
          ) : save.error &&
            unconfirmed(save.error) &&
            !isProblem(save.error, "planning-suspended") ? (
            <FormAlert>
              It’s unclear whether{" "}
              {id ? "your changes were" : `this ${kind} was`} saved. Your draft
              is kept, and saving it again unchanged does not{" "}
              {id ? "apply" : "create"} it twice.
            </FormAlert>
          ) : id && refusal(save.error, kind) ? (
            <FormAlert>{refusal(save.error, kind)}</FormAlert>
          ) : (
            !isProblem(save.error, "actor-not-member") &&
            !taken && <ErrorAlert error={save.error} />
          )}
          <p className="text-ink-muted">
            Everyone who can open this project, now or later, sees the{" "}
            {owned
              ? "name, goal, owner and target date"
              : "name and target date"}
            .
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={() => dismiss()}>Cancel</Button>
            <Button
              variant="primary"
              type="submit"
              disabled={
                (owned && !values.goal.trim()) ||
                (!id && !draft.sent && !picked.length)
              }
            >
              {id ? "Save" : `Create ${kind}`}
            </Button>
          </div>
        </fieldset>
      </form>
    </DialogContent>
  );
}
