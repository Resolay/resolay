import type { Actor, ActorKind, ProjectId } from "@resolay/schema";
import {
  type EventActor,
  type NewEvent,
  newEvent,
  previousValues,
} from "./log.ts";

const subjectOf = (actor: { id: string }) => ({
  type: "actor" as const,
  id: actor.id,
});

export function actorCreated(by: EventActor, actor: Actor): NewEvent {
  return newEvent("actor.created", by, subjectOf(actor), { object: actor });
}

export function actorChanged(
  by: EventActor,
  before: Actor,
  after: Actor,
): NewEvent[] {
  const previous = previousValues(before, after);
  if (Object.keys(previous).length === 0) return [];
  const updated = newEvent("actor.updated", by, subjectOf(after), {
    object: after,
    previous,
  });
  const deactivated =
    before.deactivatedAt === null && after.deactivatedAt !== null
      ? [newEvent("actor.deactivated", by, subjectOf(after), { object: after })]
      : [];
  return [updated, ...deactivated];
}

export function projectAccessChanged(
  by: EventActor,
  member: { id: string; kind: ActorKind },
  change: { added: ProjectId } | { removed: ProjectId },
): NewEvent[] {
  if (member.kind !== "agent") return [];
  return [
    newEvent("agent.project_access_changed", by, subjectOf(member), {
      addedProjectIds: "added" in change ? [change.added] : [],
      removedProjectIds: "removed" in change ? [change.removed] : [],
    }),
  ];
}
