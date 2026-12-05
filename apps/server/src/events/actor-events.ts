import type { User } from "@resolay/schema";
import { type EventActor, type NewEvent, newEvent } from "./log.ts";

const subjectOf = (user: User) => ({ type: "actor" as const, id: user.id });

export function actorCreated(by: EventActor, user: User): NewEvent {
  return newEvent("actor.created", by, subjectOf(user), { object: user });
}

export function actorChanged(
  by: EventActor,
  before: User,
  after: User,
): NewEvent[] {
  const previous = Object.fromEntries(
    Object.entries(before).filter(
      ([key, value]) => after[key as keyof User] !== value,
    ),
  );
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
