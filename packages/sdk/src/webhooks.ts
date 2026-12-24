import { Event } from "@resolay/schema";
import { Webhook } from "standardwebhooks";
import { type ReceivedEvent, receivedEvent } from "./events.ts";

function verified(
  payload: string,
  headers: Record<string, string> | Headers,
  secret: string,
): unknown {
  const received =
    headers instanceof Headers ? Object.fromEntries(headers) : headers;
  return new Webhook(secret).verify(payload, received);
}

export function verifyWebhook(
  payload: string,
  headers: Record<string, string> | Headers,
  secret: string,
): Event {
  return Event.parse(verified(payload, headers, secret));
}

export function readWebhook(
  payload: string,
  headers: Record<string, string> | Headers,
  secret: string,
): ReceivedEvent {
  return receivedEvent(verified(payload, headers, secret));
}
