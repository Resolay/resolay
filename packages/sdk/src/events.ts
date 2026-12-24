import {
  Event,
  EventsPage,
  type EventsQuery,
  listEventsRoute,
  WebhookPingEvent,
} from "@resolay/schema";
import { z } from "zod";
import type { Client } from "./client.ts";

const KnownType = z.object({
  type: z.literal(Event.options.map(({ shape }) => shape.type.value)),
});

const UnknownEvent = WebhookPingEvent.extend({
  type: z.string(),
  subject: WebhookPingEvent.shape.subject.extend({ type: z.string() }),
  data: z.unknown(),
});

export type ReceivedEvent =
  | { known: true; event: Event }
  | { known: false; event: z.infer<typeof UnknownEvent> };

export function receivedEvent(value: unknown): ReceivedEvent {
  return KnownType.safeParse(value).success
    ? { known: true, event: Event.parse(value) }
    : { known: false, event: UnknownEvent.parse(value) };
}

const uncheckedPage = EventsPage.extend({ data: z.array(z.unknown()) });

const uncheckedEventsRoute = {
  ...listEventsRoute,
  responses: {
    ...listEventsRoute.responses,
    200: { content: { "application/json": { schema: uncheckedPage } } },
  },
} as unknown as typeof listEventsRoute;

export async function readEvents(
  client: Client,
  query: z.input<typeof EventsQuery>,
): Promise<{ data: ReceivedEvent[]; lastSeq: number }> {
  const page = await client.request(uncheckedEventsRoute, { query });
  return { data: page.data.map(receivedEvent), lastSeq: page.lastSeq };
}
