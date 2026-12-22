import {
  type CreateWebhook,
  type DisabledReason,
  EventSeq,
  type EventType,
  type Project,
  ProjectId,
  type WebhookCustomHeaderInput,
  WebhookCustomHeadersInput,
  type WebhookDelivery,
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

export function eventOptionsWith(
  chosen: readonly string[],
): readonly EventOption[] {
  const listed = new Set(eventOptions.map(({ pattern }) => pattern));
  return [
    ...eventOptions,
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
      .map((id) => ({ id, label: "A deleted team", detail: id })),
  ];
}

export type HeadersDraft =
  | { kind: "keep" }
  | { kind: "remove" }
  | { kind: "replace"; rows: readonly number[] };

export const keepHeaders: HeadersDraft = { kind: "keep" };

type CustomHeadersBody = { customHeaders?: WebhookCustomHeaderInput[] };

export function customHeadersBodyOf(
  form: FormData,
  draft: HeadersDraft,
): CustomHeadersBody {
  switch (draft.kind) {
    case "keep":
      return {};
    case "remove":
      return { customHeaders: [] };
    case "replace": {
      const values = form.getAll("customHeaderValue").map(String);
      return {
        customHeaders: form.getAll("customHeaderName").map((name, index) => ({
          name: String(name),
          value: values[index] ?? "",
        })),
      };
    }
  }
}

export function customHeaderErrorsOf(
  headers: readonly WebhookCustomHeaderInput[] | undefined,
): Map<string, string> {
  const errors = new Map<string, string>();
  if (headers === undefined) return errors;
  const parsed = WebhookCustomHeadersInput.safeParse(headers);
  for (const issue of parsed.error?.issues ?? []) {
    const pointer = ["/customHeaders", ...issue.path].join("/");
    if (!errors.has(pointer)) errors.set(pointer, issue.message);
  }
  return errors;
}

export type WebhookBody = Omit<CreateWebhook, "customHeaders"> &
  CustomHeadersBody;

export function webhookBodyOf(
  form: FormData,
  headers: HeadersDraft,
): WebhookBody {
  return {
    description: textOf(form, "description"),
    url: textOf(form, "url"),
    filter: {
      types: form.getAll("types").map(String),
      projectIds: form.getAll("projectIds").map((id) => ProjectId.parse(id)),
    },
    ...customHeadersBodyOf(form, headers),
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
