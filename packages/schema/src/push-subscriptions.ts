import { z } from "@hono/zod-openapi";
import { NotificationChannel } from "./notifications.ts";

export const PushSubscriptionId = z
  .uuid()
  .brand<"PushSubscriptionId">()
  .openapi("PushSubscriptionId");
export type PushSubscriptionId = z.infer<typeof PushSubscriptionId>;

export const PushChannel = NotificationChannel.extract([
  "desktop",
  "mobile",
]).openapi("PushChannel", {
  description:
    "The preference channel this browser's pushes follow: `mobile` for a phone or tablet, `desktop` otherwise.",
});
export type PushChannel = z.infer<typeof PushChannel>;
