import {
  type CreateWebhook,
  createWebhookRoute,
  deleteWebhookRoute,
  type EventSeq,
  getWebhookRoute,
  type Project,
  type ProjectId,
  pingWebhookRoute,
  type ReplayRequest,
  replayWebhookRoute,
  rotateWebhookSecretRoute,
  type UpdateWebhook,
  updateWebhookRoute,
  type WebhookCustomHeadersInput,
  WebhookId,
  type WebhookSubscription,
  type WebhookWithSecret,
} from "@resolay/schema";
import {
  type QueryClient,
  type QueryKey,
  useMutation,
  useQueryClient,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  actorsQuery,
  agentWebhookQuery,
  api,
  managesProject,
  meQuery,
  projectById,
  projectsQuery,
  webhookDeliveriesQuery,
  webhookQuery,
  webhooksQuery,
} from "../api.ts";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
import { useComposeProject } from "../shell/command-host.tsx";
import { ActorName } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { CustomHeadersField } from "../ui/custom-headers-field.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "../ui/dialog.tsx";
import { SelectField } from "../ui/fields.tsx";
import { ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { row, rows, Section } from "../ui/section.tsx";
import { ShownOnce } from "../ui/shown-once.tsx";
import { SwitchTrack } from "../ui/switch-track.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useInvalidatingWrite } from "../ui/use-invalidating-write.ts";
import { When } from "../ui/when.tsx";
import {
  deliveriesRefreshIn,
  deliveryStateLabels,
  eventOptionsWith,
  projectOptionsWith,
  prunedReplayOf,
  type WebhookBody,
  type WebhookStatus,
  webhookBodyOf,
  webhookChangeOf,
  webhookKindFrom,
  webhookKindOf,
  webhookStatusOf,
} from "../webhooks.ts";
import { NotFound } from "./not-found.tsx";

export async function loadWebhooks(queryClient: QueryClient): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  if (me.role !== "admin") return;
  await Promise.all([
    queryClient.ensureQueryData(webhooksQuery),
    queryClient.ensureQueryData(actorsQuery),
    queryClient.ensureQueryData(projectsQuery),
  ]);
}

export function WebhooksScreen() {
  const { data: me } = useSuspenseQuery(meQuery);
  return me.role === "admin" ? <Webhooks /> : <NotFound />;
}

export async function loadWebhook(
  queryClient: QueryClient,
  id: string,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  const webhookId = WebhookId.safeParse(id);
  if (me.role !== "admin" || !webhookId.success) return;
  await Promise.all([
    queryClient.ensureQueryData(webhookQuery(webhookId.data)),
    queryClient.ensureQueryData(actorsQuery),
    queryClient
      .ensureInfiniteQueryData(webhookDeliveriesQuery(webhookId.data))
      .catch(() => undefined),
  ]);
}

export function WebhookScreen({ id }: { id: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const webhookId = WebhookId.safeParse(id);
  return me.role === "admin" && webhookId.success ? (
    <WebhookOrNotFound key={webhookId.data} id={webhookId.data} />
  ) : (
    <NotFound />
  );
}

function WebhookOrNotFound({ id }: { id: WebhookId }) {
  const { data: webhook } = useSuspenseQuery(webhookQuery(id));
  return webhook === null ? <NotFound /> : <WebhookDetail webhook={webhook} />;
}

export async function loadTeamWebhook(
  queryClient: QueryClient,
  project: Project,
  id: string,
): Promise<void> {
  const me = await queryClient.ensureQueryData(meQuery);
  const webhookId = WebhookId.safeParse(id);
  if (!managesProject(project, me) || !webhookId.success) return;
  await Promise.all([
    queryClient.ensureQueryData(webhookQuery(webhookId.data)),
    queryClient.ensureQueryData(actorsQuery),
    queryClient
      .ensureInfiniteQueryData(webhookDeliveriesQuery(webhookId.data))
      .catch(() => undefined),
  ]);
}

export function TeamWebhookScreen({
  projectId,
  id,
}: {
  projectId: ProjectId | null;
  id: string;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { data: me } = useSuspenseQuery(meQuery);
  const project =
    projectId === null ? undefined : projectById(projects, projectId);
  useComposeProject(project?.id);
  const webhookId = WebhookId.safeParse(id);
  return project && managesProject(project, me) && webhookId.success ? (
    <TeamWebhookOrNotFound
      key={webhookId.data}
      project={project}
      id={webhookId.data}
    />
  ) : (
    <NotFound />
  );
}

function TeamWebhookOrNotFound({
  project,
  id,
}: {
  project: Project;
  id: WebhookId;
}) {
  const { data: webhook } = useSuspenseQuery(webhookQuery(id));
  return webhook === null ||
    webhook.resource !== "team" ||
    webhook.teamId !== project.id ? (
    <NotFound />
  ) : (
    <WebhookDetail webhook={webhook} team={project} />
  );
}

function shownBy(webhook: WebhookSubscription): QueryKey[] {
  return [
    webhooksQuery.queryKey,
    webhookQuery(webhook.id).queryKey,
    ...(webhook.filter.involvesOwner
      ? [agentWebhookQuery(webhook.ownerId).queryKey]
      : []),
  ];
}

function nameOf(webhook: WebhookSubscription): string {
  return webhook.description === "" ? webhook.url : webhook.description;
}

export function TeamWebhooks({ project }: { project: Project }) {
  const { data: allWebhooks } = useSuspenseQuery(webhooksQuery);
  const webhooks = allWebhooks.filter(
    (webhook) => webhook.resource === "team" && webhook.teamId === project.id,
  );
  return (
    <>
      <p className="text-[13px] text-ink-muted">
        Webhooks send this team's events to a URL as they happen, each delivery
        signed with the webhook's signing secret.
      </p>
      <WebhookList webhooks={webhooks} team={project} />
    </>
  );
}

function Webhooks() {
  const { data: webhooks } = useSuspenseQuery(webhooksQuery);
  return (
    <section
      aria-label="Webhooks"
      className="mx-auto grid max-w-3xl gap-3 px-6 py-8"
    >
      <header>
        <h1 className="text-xl font-semibold tracking-tight">Webhooks</h1>
        <p className="mt-1 text-[13px] text-ink-muted">
          Webhooks send this workspace's events to a URL as they happen, each
          delivery signed with the webhook's signing secret.
        </p>
      </header>
      <WebhookList webhooks={webhooks} />
    </section>
  );
}

function WebhookList({
  webhooks,
  team,
}: {
  webhooks: readonly WebhookSubscription[];
  team?: Project | undefined;
}) {
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<WebhookWithSecret | null>(null);
  return (
    <>
      {created === null ? null : (
        <ShownOnce label="Signing secret" value={created.secret}>
          <WebhookLink
            webhook={created}
            team={team}
            className="font-medium underline"
          >
            Open {nameOf(created)}
          </WebhookLink>
        </ShownOnce>
      )}
      {webhooks.length === 0 ? (
        <p className="text-[13px] text-ink-muted">No webhooks.</p>
      ) : (
        <ul aria-label="Webhooks" className={rows}>
          {webhooks.map((webhook) => (
            <WebhookRow key={webhook.id} webhook={webhook} team={team} />
          ))}
        </ul>
      )}
      {creating ? (
        <NewWebhookForm
          team={team}
          onClose={() => setCreating(false)}
          onCreated={(webhook) => {
            setCreated(webhook);
            setCreating(false);
          }}
        />
      ) : (
        <div>
          <Button
            variant="primary"
            onClick={() => {
              setCreated(null);
              setCreating(true);
            }}
          >
            New webhook
          </Button>
        </div>
      )}
    </>
  );
}

function WebhookLink({
  webhook,
  team,
  className,
  children,
}: {
  webhook: WebhookSubscription;
  team?: Project | undefined;
  className: string;
  children: ReactNode;
}) {
  return team === undefined ? (
    <Link
      to="/settings/admin/webhooks/$id"
      params={{ id: webhook.id }}
      className={className}
    >
      {children}
    </Link>
  ) : (
    <Link
      to="/teams/$key/settings/webhooks/$id"
      params={{ key: team.key, id: webhook.id }}
      className={className}
    >
      {children}
    </Link>
  );
}

function WebhookRow({
  webhook,
  team,
}: {
  webhook: WebhookSubscription;
  team?: Project | undefined;
}) {
  return (
    <li className={`${row} flex-wrap`}>
      <div className="grid min-w-0 flex-1 basis-56 gap-0.5">
        <WebhookLink
          webhook={webhook}
          team={team}
          className="break-words font-medium hover:underline"
        >
          {nameOf(webhook)}
        </WebhookLink>
        {webhook.description === "" ? null : (
          <span className="break-all font-mono text-xs text-ink-muted">
            {webhook.url}
          </span>
        )}
        {team === undefined ? (
          <span className="min-w-0 break-words text-xs text-ink-muted">
            <Kind webhook={webhook} />
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-ink-muted">
          {team === undefined ? null : "Created by "}
          <Owner webhook={webhook} />
        </span>
        <Status webhook={webhook} />
      </div>
    </li>
  );
}

function Kind({ webhook }: { webhook: WebhookSubscription }) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  return webhookKindOf(webhook, projects);
}

function Owner({
  webhook,
  className = "hover:underline",
}: {
  webhook: WebhookSubscription;
  className?: string;
}) {
  return webhook.filter.involvesOwner ? (
    <Link
      to="/settings/admin/agents/$id"
      params={{ id: webhook.ownerId }}
      className={className}
    >
      <ActorName id={webhook.ownerId} />
    </Link>
  ) : (
    <ActorName id={webhook.ownerId} />
  );
}

const statusTones: Record<WebhookStatus["tone"], string> = {
  on: "text-ink",
  off: "text-ink-muted",
  stopped: "text-danger",
};

function Status({ webhook }: { webhook: WebhookSubscription }) {
  const { label, tone } = webhookStatusOf(webhook.disabledReason);
  return <span className={`text-[13px] ${statusTones[tone]}`}>{label}</span>;
}

function NewWebhookForm({
  team,
  onClose,
  onCreated,
}: {
  team?: Project | undefined;
  onClose: () => void;
  onCreated: (webhook: WebhookWithSecret) => void;
}) {
  const create = useInvalidatingWrite(
    [webhooksQuery.queryKey],
    (body: CreateWebhook) => api.request(createWebhookRoute, { body }),
  );
  const [replacement, setReplacement] = useState<WebhookCustomHeadersInput>();
  const errors = fieldErrors(create.error);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const [resource, setResource] = useState<NewKind>(
    team === undefined && projects.length === 0 ? "workspace" : "team",
  );
  return (
    <form
      aria-label="New webhook"
      className="grid gap-4 rounded-xl border border-line p-5"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const kind =
          team === undefined
            ? webhookKindFrom(form)
            : { resource: "team" as const, teamId: team.id };
        create.mutate(
          { ...webhookBodyOf(form, replacement), ...kind },
          { onSuccess: onCreated },
        );
      }}
    >
      <h3 className="text-[15px] font-semibold">New webhook</h3>
      {team === undefined ? (
        <KindFields chosen={resource} onChoose={setResource} errors={errors} />
      ) : null}
      <WebhookFields
        defaults={{
          description: "",
          url: "",
          types: [],
          resource: team === undefined ? resource : "team",
        }}
        errors={errors}
      />
      <CustomHeadersField
        stored={[]}
        replacement={replacement}
        submitted={create.variables?.customHeaders}
        onChange={setReplacement}
        errors={errors}
      />
      {errors.size === 0 ? <ErrorAlert error={create.error} /> : null}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={create.isPending}>
          Create webhook
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const kinds = [
  {
    resource: "team",
    label: "A team",
    hint: "Every event of the team, while it is public and while it is private.",
  },
  {
    resource: "workspace",
    label: "The workspace",
    hint: "The events of public teams, and events outside teams, such as labels and people. Private teams send nothing.",
  },
] as const;

type NewKind = (typeof kinds)[number]["resource"];

function KindFields({
  chosen,
  onChoose,
  errors,
}: {
  chosen: NewKind;
  onChoose: (resource: NewKind) => void;
  errors: ReadonlyMap<string, string>;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const [picked, setPicked] = useState<string>(projects[0]?.id ?? "");
  const teamId = projects.find(({ id }) => id === picked)?.id;
  if (picked && !teamId) setPicked("");
  const id = useId();
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1.5 text-[13px] font-medium">
        Sends events of
      </legend>
      {kinds.map(({ resource, label, hint }) => (
        <div key={resource} className="grid gap-0.5">
          <label className="flex min-h-6 items-center gap-2 text-[13px]">
            <input
              type="radio"
              name="resource"
              value={resource}
              checked={chosen === resource}
              onChange={() => onChoose(resource)}
              disabled={resource === "team" && projects.length === 0}
              aria-describedby={`${id}-${resource}`}
              className="m-0 size-6 shrink-0"
            />
            {label}
          </label>
          <p id={`${id}-${resource}`} className="pl-8 text-xs text-ink-muted">
            {hint}
          </p>
          {resource === "team" ? (
            <div className="pt-1.5 pl-8" hidden={chosen !== "team"}>
              <SelectField
                label="Team"
                name="teamId"
                required
                disabled={chosen !== "team"}
                value={teamId ?? ""}
                onChange={(event) => setPicked(event.currentTarget.value)}
                error={errors.get("/teamId")}
              >
                <option value="" disabled>
                  Choose a team
                </option>
                {projects.map(({ id, name, key }) => (
                  <option key={id} value={id}>
                    {name} ({key})
                  </option>
                ))}
              </SelectField>
            </div>
          ) : null}
        </div>
      ))}
    </fieldset>
  );
}

function WebhookFields({
  defaults,
  errors,
}: {
  defaults: {
    description: string;
    url: string;
    types: readonly string[];
    resource: WebhookSubscription["resource"];
    projectIds?: readonly string[] | undefined;
  };
  errors: ReadonlyMap<string, string>;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { projectIds, types, resource: kind } = defaults;
  return (
    <>
      <TextField
        label="Label"
        name="description"
        maxLength={500}
        defaultValue={defaults.description}
        hint="Names the webhook in the list."
        error={errors.get("/description")}
      />
      <TextField
        label="URL"
        name="url"
        type="url"
        required
        spellCheck={false}
        autoComplete="off"
        placeholder="https://receiver.example.com/resolay"
        defaultValue={defaults.url}
        error={errors.get("/url")}
      />
      <CheckboxGroup
        legend="Events"
        hint="None checked sends every event."
        name="types"
        options={eventOptionsWith(types, kind).map(({ pattern, label }) => ({
          value: pattern,
          label,
          detail: pattern,
        }))}
        checked={defaults.types}
        error={errorAt(errors, "/filter/types")}
      />
      {projectIds === undefined ? null : (
        <CheckboxGroup
          legend="Teams"
          hint="Leave all unchecked to include events from teams you belong to and events outside teams."
          name="projectIds"
          options={projectOptionsWith(projects, projectIds).map(
            ({ id, label, detail }) => ({ value: id, label, detail }),
          )}
          checked={projectIds}
          error={errorAt(errors, "/filter/projectIds")}
        />
      )}
    </>
  );
}

function CheckboxGroup({
  legend,
  hint,
  name,
  options,
  checked,
  error,
}: {
  legend: string;
  hint: string;
  name: string;
  options: readonly { value: string; label: string; detail: string }[];
  checked: readonly string[];
  error: string | undefined;
}) {
  return (
    <fieldset className="grid gap-2">
      <legend className="text-[13px] font-medium">{legend}</legend>
      <p
        className={`-mt-1 text-xs ${error === undefined ? "text-ink-muted" : "text-danger"}`}
      >
        {error ?? hint}
      </p>
      <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2">
        {options.map((option) => (
          <label
            key={option.value}
            className="flex min-w-0 items-baseline gap-2 text-[13px]"
          >
            <input
              type="checkbox"
              name={name}
              value={option.value}
              defaultChecked={checked.includes(option.value)}
            />
            <span className="min-w-0 break-words">
              {option.label}{" "}
              <span className="break-all font-mono text-xs text-ink-muted">
                {option.detail}
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function WebhookDetail({
  webhook,
  team,
}: {
  webhook: WebhookSubscription;
  team?: Project | undefined;
}) {
  const { stoppedBecause } = webhookStatusOf(webhook.disabledReason);
  return (
    <div className="mx-auto grid max-w-3xl gap-10 px-6 py-8">
      <header className="grid gap-3">
        <nav aria-label="Breadcrumb">
          <ol className="flex min-w-0 items-center gap-2 text-[13px] text-ink-muted">
            <li className="flex items-center gap-2">
              {team === undefined ? (
                <Link to="/settings/admin/webhooks" className="hover:text-ink">
                  Webhooks
                </Link>
              ) : (
                <Link
                  to="/teams/$key/settings/{-$section}"
                  params={{ key: team.key, section: "webhooks" }}
                  className="hover:text-ink"
                >
                  {team.name} settings
                </Link>
              )}
              <span aria-hidden>›</span>
            </li>
            <li aria-current="page">Webhook</li>
          </ol>
        </nav>
        <div className="flex flex-wrap items-start gap-3">
          <div className="grid min-w-0 flex-1 basis-64 gap-1">
            <h1 className="break-words text-xl font-semibold tracking-tight">
              {nameOf(webhook)}
            </h1>
            <p className="break-all font-mono text-xs text-ink-muted">
              {webhook.url}
            </p>
            <p className="min-w-0 break-words text-[13px] text-ink-muted">
              <Kind webhook={webhook} />
            </p>
            <p className="text-[13px] text-ink-muted">
              {webhook.resource === "legacy" || webhook.resource === "agent"
                ? "Owner"
                : "Created by"}
              : <Owner webhook={webhook} />
            </p>
          </div>
          <div className="flex items-center gap-2">
            <EnabledSwitch webhook={webhook} />
            <DeleteWebhook webhook={webhook} team={team} />
          </div>
        </div>
        {stoppedBecause === null ? null : (
          <FormAlert>{stoppedBecause}</FormAlert>
        )}
      </header>
      <Section title="Details">
        {webhook.filter.involvesOwner ? (
          <p className="text-[13px] text-ink-muted">
            This webhook belongs to the agent{" "}
            <Owner
              webhook={webhook}
              className="font-medium text-ink underline"
            />
            . It sends the events that involve the agent, and its URL and custom
            headers are set on the Agents page.
          </p>
        ) : (
          <EditWebhookForm webhook={webhook} />
        )}
      </Section>
      <SigningSecret webhook={webhook} />
      <Deliveries webhook={webhook} />
    </div>
  );
}

function EnabledSwitch({ webhook }: { webhook: WebhookSubscription }) {
  const enabled = webhook.disabledReason === null;
  const update = useInvalidatingWrite(
    shownBy(webhook),
    (disabledReason: UpdateWebhook["disabledReason"]) =>
      api.request(updateWebhookRoute, {
        params: { id: webhook.id },
        body: { disabledReason },
      }),
  );
  return (
    <>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        disabled={update.isPending}
        onClick={() => update.mutate(enabled ? "paused" : null)}
        className="inline-flex h-8 items-center gap-2 rounded-md px-2 text-[13px] font-medium hover:bg-hover"
      >
        Enabled
        <SwitchTrack on={enabled} />
      </button>
      <ErrorAlert error={update.error} />
    </>
  );
}

function DeleteWebhook({
  webhook,
  team,
}: {
  webhook: WebhookSubscription;
  team?: Project | undefined;
}) {
  const [confirming, setConfirming] = useState(false);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const remove = useMutation({
    mutationFn: () =>
      api.request(deleteWebhookRoute, { params: { id: webhook.id } }),
    onSuccess: async () => {
      queryClient.setQueryData(webhooksQuery.queryKey, (listed) =>
        listed?.filter(({ id }) => id !== webhook.id),
      );
      await navigate(
        team === undefined
          ? { to: "/settings/admin/webhooks" }
          : {
              to: "/teams/$key/settings/{-$section}",
              params: { key: team.key, section: "webhooks" },
            },
      );
      queryClient.removeQueries({
        queryKey: webhookQuery(webhook.id).queryKey,
      });
      if (webhook.filter.involvesOwner) {
        await queryClient.invalidateQueries({
          queryKey: agentWebhookQuery(webhook.ownerId).queryKey,
        });
      }
    },
  });
  return (
    <Dialog
      open={confirming}
      onOpenChange={(open) => {
        setConfirming(open);
        if (!open) remove.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost">Delete</Button>
      </DialogTrigger>
      {confirming ? (
        <DialogContent
          title="Delete webhook"
          description={`${nameOf(webhook)} stops receiving events, and its deliveries are removed.`}
        >
          <div className="grid gap-4">
            <ErrorAlert error={remove.error} />
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="ghost">Cancel</Button>
              </DialogClose>
              <Button
                variant="primary"
                disabled={remove.isPending}
                onClick={() => remove.mutate()}
              >
                Delete
              </Button>
            </div>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function EditWebhookForm({ webhook }: { webhook: WebhookSubscription }) {
  const [opened, setOpened] = useState(webhook);
  const update = useInvalidatingWrite(
    shownBy(webhook),
    async (entered: WebhookBody) => {
      const params = { id: webhook.id };
      const current = await api.request(getWebhookRoute, { params });
      const body = webhookChangeOf(opened, current, entered);
      return Object.keys(body).length === 0
        ? current
        : api.request(updateWebhookRoute, { params, body });
    },
  );
  const [replacement, setReplacement] = useState<WebhookCustomHeadersInput>();
  const errors = fieldErrors(update.error);
  const submitter = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!update.isPending && document.activeElement === document.body)
      submitter.current?.focus();
  }, [update.isPending]);
  return (
    <form
      aria-label="Edit webhook"
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        submitter.current = event.nativeEvent.submitter;
        const form = event.currentTarget;
        update.mutate(webhookBodyOf(new FormData(form), replacement), {
          onSuccess: (saved) => {
            flushSync(() => {
              setOpened(saved);
              setReplacement(undefined);
            });
            form.reset();
          },
        });
      }}
    >
      <fieldset disabled={update.isPending} className="grid min-w-0 gap-4">
        <WebhookFields
          defaults={{
            ...opened,
            types: opened.filter.types,
            projectIds:
              opened.resource === "legacy"
                ? opened.filter.projectIds
                : undefined,
          }}
          errors={errors}
        />
        <CustomHeadersField
          stored={opened.customHeaders}
          replacement={replacement}
          submitted={update.variables?.customHeaders}
          onChange={setReplacement}
          errors={errors}
        />
      </fieldset>
      {errors.size === 0 ? <ErrorAlert error={update.error} /> : null}
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={update.isPending}>
          Save
        </Button>
        {update.isSuccess ? (
          <p role="status" className="text-[13px] text-ink-muted">
            Saved.
          </p>
        ) : null}
      </div>
    </form>
  );
}

function SigningSecret({ webhook }: { webhook: WebhookSubscription }) {
  const [confirming, setConfirming] = useState(false);
  const rotate = useInvalidatingWrite([], () =>
    api.request(rotateWebhookSecretRoute, { params: { id: webhook.id } }),
  );
  return (
    <Section title="Signing secret">
      <p className="-mt-1 text-[13px] text-ink-muted">
        Every delivery carries a Standard Webhooks signature made with this
        secret. Resolay shows a secret only once, when it is made.
      </p>
      {rotate.data === undefined ? null : (
        <ShownOnce label="Signing secret" value={rotate.data.secret}>
          <p className="text-ink-muted">
            For the next 24 hours the old secret also signs deliveries when the
            server can open it.
          </p>
        </ShownOnce>
      )}
      <div>
        <Dialog
          open={confirming}
          onOpenChange={(open) => {
            setConfirming(open);
            if (!open) rotate.reset();
          }}
        >
          <DialogTrigger asChild>
            <Button>Rotate secret</Button>
          </DialogTrigger>
          {confirming ? (
            <DialogContent
              title="Rotate signing secret"
              description="Resolay makes a new signing secret. For 24 hours the old secret also signs deliveries when the server can open it."
            >
              <div className="grid gap-4">
                <ErrorAlert error={rotate.error} />
                <div className="flex justify-end gap-2">
                  <DialogClose asChild>
                    <Button variant="ghost">Cancel</Button>
                  </DialogClose>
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
              </div>
            </DialogContent>
          ) : null}
        </Dialog>
      </div>
    </Section>
  );
}

const cell = "px-3 py-1.5 font-normal";

function Deliveries({ webhook }: { webhook: WebhookSubscription }) {
  const [awaitedSeq, setAwaitedSeq] = useState<EventSeq | null>(null);
  const deliveriesKey = webhookDeliveriesQuery(webhook.id).queryKey;
  const deliveries = useSuspenseInfiniteQuery({
    ...webhookDeliveriesQuery(webhook.id),
    refetchInterval: (query) =>
      deliveriesRefreshIn({
        shown: query.state.data?.pages.flat() ?? [],
        awaitedSeq,
        sending: webhook.disabledReason === null,
        now: Date.now(),
      }),
  });
  const [notice, setNotice] = useState<string | null>(null);
  const ping = useInvalidatingWrite([deliveriesKey], () =>
    api.request(pingWebhookRoute, { params: { id: webhook.id } }),
  );
  const shown = deliveries.data.pages.flat();
  return (
    <Section title="Deliveries">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={ping.isPending}
          onClick={() =>
            ping.mutate(undefined, {
              onSuccess: ({ seq }) => {
                setAwaitedSeq(seq);
                setNotice(`Ping queued as event ${seq}.`);
              },
            })
          }
        >
          Send ping
        </Button>
        <ReplayDialog
          webhook={webhook}
          onQueued={(queued) =>
            setNotice(
              `Replay queued ${queued} ${queued === 1 ? "delivery" : "deliveries"}.`,
            )
          }
        />
      </div>
      {notice === null ? null : (
        <p role="status" className="text-[13px] text-ink-muted">
          {notice}
        </p>
      )}
      <ErrorAlert error={ping.error} />
      {shown.length === 0 ? (
        <p className="text-[13px] text-ink-muted">No deliveries yet.</p>
      ) : (
        <div className={`${rows} overflow-x-auto`}>
          <table className="w-full whitespace-nowrap text-left text-[13px]">
            <thead className="text-xs text-ink-muted">
              <tr className="border-line border-b">
                <th className={cell}>Event</th>
                <th className={cell}>State</th>
                <th className={cell}>Attempts</th>
                <th className={cell}>Last status</th>
                <th className={cell}>Last error</th>
                <th className={cell}>Next attempt</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((delivery) => (
                <tr
                  key={delivery.eventSeq}
                  className="border-line border-b last:border-b-0"
                >
                  <td className={`${cell} font-mono text-xs`}>
                    {delivery.eventSeq}
                  </td>
                  <td
                    className={`${cell} ${delivery.state === "dead" ? "text-danger" : ""}`}
                  >
                    {deliveryStateLabels[delivery.state]}
                  </td>
                  <td className={cell}>{delivery.attempt}</td>
                  <td className={`${cell} font-mono text-xs`}>
                    {delivery.lastStatus}
                  </td>
                  <td
                    className={`${cell} min-w-48 whitespace-normal break-words text-ink-muted`}
                  >
                    {delivery.lastError}
                  </td>
                  <td className={cell}>
                    {delivery.state === "pending" ? (
                      <When at={delivery.nextAttemptAt} />
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {deliveries.hasNextPage ? (
        <div>
          <Button
            variant="ghost"
            disabled={deliveries.isFetchingNextPage}
            onClick={() => deliveries.fetchNextPage()}
          >
            Show older deliveries
          </Button>
        </div>
      ) : null}
    </Section>
  );
}

function ReplayDialog({
  webhook,
  onQueued,
}: {
  webhook: WebhookSubscription;
  onQueued: (queued: number) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>Replay…</Button>
      </DialogTrigger>
      {open ? (
        <DialogContent
          title="Replay deliveries"
          description="Resolay sends this webhook's events in the range again, with their original webhook-id."
        >
          <ReplayForm
            webhook={webhook}
            onQueued={(queued) => {
              setOpen(false);
              onQueued(queued);
            }}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function ReplayForm({
  webhook,
  onQueued,
}: {
  webhook: WebhookSubscription;
  onQueued: (queued: number) => void;
}) {
  const [fromSeq, setFromSeq] = useState("");
  const replay = useInvalidatingWrite(
    [webhookDeliveriesQuery(webhook.id).queryKey],
    (body: ReplayRequest) =>
      api.request(replayWebhookRoute, { params: { id: webhook.id }, body }),
  );
  const errors = fieldErrors(replay.error);
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        const toSeq = textOf(new FormData(event.currentTarget), "toSeq");
        replay.mutate(
          {
            fromSeq: Number(fromSeq),
            ...(toSeq === "" ? {} : { toSeq: Number(toSeq) }),
          },
          { onSuccess: ({ queued }) => onQueued(queued) },
        );
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField
          label="From event"
          name="fromSeq"
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          required
          value={fromSeq}
          onChange={(event) => setFromSeq(event.currentTarget.value)}
          error={errors.get("/fromSeq")}
        />
        <TextField
          label="To event"
          name="toSeq"
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          hint="Empty replays through the latest event."
          error={errors.get("/toSeq")}
        />
      </div>
      <ReplayProblem
        error={replay.error}
        hasFieldErrors={errors.size > 0}
        onStartFrom={(oldestSeq) => {
          setFromSeq(String(oldestSeq));
          replay.reset();
        }}
      />
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button variant="ghost">Cancel</Button>
        </DialogClose>
        <Button type="submit" variant="primary" disabled={replay.isPending}>
          Replay
        </Button>
      </div>
    </form>
  );
}

function ReplayProblem({
  error,
  hasFieldErrors,
  onStartFrom,
}: {
  error: Error | null;
  hasFieldErrors: boolean;
  onStartFrom: (oldestSeq: EventSeq) => void;
}) {
  const pruned = prunedReplayOf(error);
  if (pruned === null)
    return hasFieldErrors ? null : <ErrorAlert error={error} />;
  const { oldestSeq } = pruned;
  if (oldestSeq === null) {
    return (
      <FormAlert>
        Retention removed every event, so none can be replayed.
      </FormAlert>
    );
  }
  return (
    <FormAlert>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
        Retention removed the events before event {oldestSeq}.
        <Button onClick={() => onStartFrom(oldestSeq)}>
          Start from event {oldestSeq}
        </Button>
      </span>
    </FormAlert>
  );
}
