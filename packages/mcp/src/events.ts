import { type ActorId, type Event, listEventsRoute } from "@resolay/schema";
import type { Client } from "@resolay/sdk";

const eventTypesForMe = "comment.created,task.assigned,task.delegated";
const eventTextLimit = 500;

function boundText(body: string): { text: string; truncated?: true } {
  const chars = [...body];
  if (chars.length <= eventTextLimit) return { text: body };
  return {
    text: `${chars.slice(0, eventTextLimit - 1).join("")}…`,
    truncated: true,
  };
}

function handedTo(
  event: Extract<Event, { type: "task.assigned" | "task.delegated" }>,
  me: ActorId,
): boolean {
  if (event.actor.id === me) return false;
  const { object, change } = event.data;
  const { assigneeId, delegateId } = change.changes;
  if (event.type === "task.assigned" && delegateId?.to) return false;
  const holderBefore =
    (delegateId ? delegateId.from : object.delegateId) ??
    (assigneeId ? assigneeId.from : object.assigneeId);
  return object.holderId === me && holderBefore !== me;
}

function summarizeEvents(events: readonly Event[], me: ActorId) {
  const handoffChanges = new Set<string>();
  const items: Record<string, unknown>[] = [];
  for (const event of events) {
    if (event.type === "task.assigned" || event.type === "task.delegated") {
      if (!handedTo(event, me)) continue;
      handoffChanges.add(event.data.change.id);
      const note = event.data.handoff;
      const text = note ? boundText(note.body) : { text: null };
      items.push({
        seq: event.seq,
        at: event.occurredAt,
        kind: "handoff",
        task: event.data.object.identifier,
        actor: event.actor,
        commentId: note?.id ?? null,
        ...text,
      });
      continue;
    }
    if (event.type !== "comment.created" || event.actor.id === me) continue;
    const mentioned = event.data.mentions.includes(me);
    const comment = event.data.object;
    if (
      comment.type === "handoff" &&
      (!mentioned || handoffChanges.has(comment.changeId))
    ) {
      continue;
    }
    items.push({
      seq: event.seq,
      at: event.occurredAt,
      kind: mentioned ? "mention" : "comment",
      task: event.data.context?.task.identifier ?? event.taskId,
      actor: event.actor,
      commentId: comment.id,
      ...boundText(comment.body),
    });
  }
  return items;
}

export async function eventsForMe(
  client: Client,
  {
    after,
    since,
    limit,
  }: {
    after?: number | undefined;
    since?: string | undefined;
    limit: number;
  },
  me: () => Promise<ActorId>,
  signal?: AbortSignal,
) {
  const from =
    after === undefined
      ? (since ?? new Date(Date.now() - 86_400_000).toISOString())
      : undefined;
  let unreadableCount = 0;
  const page = await client.request(listEventsRoute, {
    query: {
      ...(after !== undefined && { after }),
      ...(from !== undefined && { since: from }),
      types: eventTypesForMe,
      involves: "me",
      limit,
    },
    onUnreadable: () => unreadableCount++,
    ...(signal && { signal }),
  });
  return {
    items: summarizeEvents(page.data, await me()),
    nextAfter: page.lastSeq,
    hasMore: page.data.length + unreadableCount === limit,
    ...(from !== undefined && { since: from }),
    ...(unreadableCount > 0 && { unreadableCount }),
  };
}
