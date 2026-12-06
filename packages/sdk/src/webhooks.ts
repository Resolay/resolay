import { Event } from "@resolay/schema";
import { Webhook } from "standardwebhooks";

export function verifyWebhook(
  payload: string,
  headers: Record<string, string> | Headers,
  secret: string,
): Event {
  const received =
    headers instanceof Headers ? Object.fromEntries(headers) : headers;
  return Event.parse(new Webhook(secret).verify(payload, received));
}
