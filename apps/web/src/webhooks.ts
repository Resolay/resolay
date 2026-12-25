import {
  type CreateWebhook,
  type DisabledReason,
  EventSeq,
  type EventType,
  type Project,
  ProjectId,
  type UpdateWebhook,
  type WebhookCustomHeadersInput,
  type WebhookDelivery,
  type WebhookSubscription,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { textOf } from "./forms.ts";

type EventResource = EventType extends `${infer Resource}.${string}`
  ? Resource
  : never;

const eventResourceLabels: Record<EventResource, string> = {
  task: "Tasks",
  comment: "Comments",
  dependency: "Dependencies",
  pull_request: "Pull requests",
  project: "Teams",
  status: "Statuses",
  label: "Labels",
  label_group: "Label groups",
  actor: "Users and agents",
  agent: "Agent team access",
  webhook: "Webhooks",
};

export type EventOption = { pattern: string; label: string };

export const eventOptions: readonly EventOption[] = Object.entries(
  eventResourceLabels,
).map(([resource, label]) => ({ pattern: `${resource}.*`, label }));

const neverSent: Partial<
  Record<WebhookSubscription["resource"], readonly string[]>
> = { team: ["actor.*", "agent.*"], workspace: ["agent.*"] };

export function eventOptionsWith(
  chosen: readonly string[],
  resource: WebhookSubscription["resource"],
): readonly EventOption[] {
  const offered = eventOptions.filter(
    ({ pattern }) => !neverSent[resource]?.includes(pattern),
  );
  const listed = new Set(offered.map(({ pattern }) => pattern));
  return [
    ...offered,
    ...chosen
      .filter((pattern) => !listed.has(pattern))
      .map((pattern) => ({ pattern, label: pattern })),
  ];
}

export type ProjectOption = { id: string; label: string; detail: string };

export function projectOptionsWith(
  projects: readonly Pick<Project, "id" | "name" | "key">[],
  chosen: readonly string[],
): readonly ProjectOption[] {
  const listed = new Set<string>(projects.map(({ id }) => id));
  return [
    ...projects.map(({ id, name, key }) => ({ id, label: name, detail: key })),
    ...chosen
      .filter((id) => !listed.has(id))
      .map((id) => ({ id, label: "A team you cannot see", detail: id })),
  ];
}

const kindLabels: Record<WebhookSubscription["resource"], string> = {
  team: "Team webhook",
  workspace: "Workspace webhook",
  agent: "Agent's webhook",
  legacy: "Older webhook",
};

export function webhookKindOf(
  { resource, filter }: WebhookSubscription,
  projects: readonly Pick<Project, "id" | "name" | "key">[],
): string {
  const chosen = new Set<string>(filter.projectIds);
  const teams = projectOptionsWith(projects, filter.projectIds)
    .filter(({ id }) => chosen.has(id))
    .map(({ label }) => label);
  return teams.length === 0
    ? kindLabels[resource]
    : `${kindLabels[resource]}: ${teams.join(", ")}`;
}

export type WebhookBody = Omit<CreateWebhook, "resource" | "teamId">;

export function webhookBodyOf(
  form: FormData,
  customHeaders?: WebhookCustomHeadersInput,
): WebhookBody {
  return {
    customHeaders,
    description: textOf(form, "description"),
    url: textOf(form, "url"),
    filter: {
      types: form.getAll("types").map(String),
      projectIds: form.getAll("projectIds").map((id) => ProjectId.parse(id)),
    },
  };
}

export function webhookKindFrom(
  form: FormData,
): Pick<CreateWebhook, "resource" | "teamId"> {
  return form.get("resource") === "workspace"
    ? { resource: "workspace" }
    : { resource: "team", teamId: ProjectId.parse(form.get("teamId")) };
}

function sameChoice(one: readonly string[], other: readonly string[]) {
  return new Set(one).symmetricDifference(new Set(other)).size === 0;
}

export function webhookChangeOf(
  opened: WebhookSubscription,
  current: WebhookSubscription,
  { description, url, filter, customHeaders }: WebhookBody,
): UpdateWebhook {
  const keepsHeaders =
    customHeaders === undefined ||
    (customHeaders.length === 0 && opened.customHeaders.length === 0);
  const keepsTypes = sameChoice(filter.types, opened.filter.types);
  const keepsProjects =
    opened.resource !== "legacy" ||
    sameChoice(filter.projectIds, opened.filter.projectIds);
  return {
    ...(description === opened.description ? {} : { description }),
    ...(url === opened.url && keepsHeaders ? {} : { url }),
    ...(keepsHeaders ? {} : { customHeaders }),
    ...(keepsTypes && keepsProjects
      ? {}
      : {
          filter: {
            types: keepsTypes ? current.filter.types : filter.types,
            projectIds: keepsProjects
              ? current.filter.projectIds
              : filter.projectIds,
          },
        }),
  };
}

export type WebhookStatus = {
  label: string;
  tone: "on" | "off" | "stopped";
  stoppedBecause: string | null;
};

export function webhookStatusOf(reason: DisabledReason | null): WebhookStatus {
  switch (reason) {
    case null:
      return { label: "Enabled", tone: "on", stoppedBecause: null };
    case "paused":
      return { label: "Disabled", tone: "off", stoppedBecause: null };
    case "failing":
      return {
        label: "Disabled after failures",
        tone: "stopped",
        stoppedBecause:
          "Resolay disabled this webhook because a delivery failed on every attempt. Fix the receiver, enable the webhook, then replay the failed deliveries.",
      };
    case "gone":
      return {
        label: "Disabled: URL gone",
        tone: "stopped",
        stoppedBecause:
          "Resolay disabled this webhook because its URL answered 410 Gone. Enable it to send again.",
      };
  }
}

export const deliveryStateLabels: Record<WebhookDelivery["state"], string> = {
  pending: "Pending",
  succeeded: "Succeeded",
  dead: "Failed",
};

export const deliveriesPageSize = 50;

export function olderDeliveriesBefore(
  page: readonly WebhookDelivery[],
): EventSeq | undefined {
  return page.length < deliveriesPageSize ? undefined : page.at(-1)?.eventSeq;
}

export const soonestDeliveriesRefreshMs = 2000;

export function deliveriesRefreshIn({
  shown,
  awaitedSeq,
  sending,
  now,
}: {
  shown: readonly WebhookDelivery[];
  awaitedSeq: EventSeq | null;
  sending: boolean;
  now: number;
}): number | false {
  if (!sending) return false;
  if (
    awaitedSeq !== null &&
    !shown.some(({ eventSeq }) => eventSeq === awaitedSeq)
  ) {
    return soonestDeliveriesRefreshMs;
  }
  const nextAttempts = shown
    .filter(({ state }) => state === "pending")
    .map(({ attempt, nextAttemptAt }) =>
      attempt === 0 ? 0 : Date.parse(nextAttemptAt) - now,
    );
  return nextAttempts.length === 0
    ? false
    : Math.max(soonestDeliveriesRefreshMs, Math.min(...nextAttempts));
}

export type PrunedReplay = { oldestSeq: EventSeq | null };

export function prunedReplayOf(error: unknown): PrunedReplay | null {
  if (!isProblem(error, "events-pruned")) return null;
  const oldest = EventSeq.nullable().safeParse(error.problem.oldestSeq);
  return { oldestSeq: oldest.success ? oldest.data : null };
}
