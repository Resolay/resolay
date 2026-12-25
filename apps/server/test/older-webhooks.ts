import {
  User,
  type WebhookCustomHeadersInput,
  type WebhookFilter,
  type WebhookWithSecret,
} from "@resolay/schema";
import { database } from "../src/db/client.ts";
import { insertSubscription } from "../src/http/routes/webhooks.ts";
import { type Credentials, secretKey, send } from "./client.ts";
import type { Workspace } from "./fixtures.ts";

export async function addOlderWebhook(
  { app, pool }: Workspace,
  as: Credentials,
  {
    filter,
    ...body
  }: {
    url: string;
    filter?: { types?: string[]; projectIds?: string[] };
    customHeaders?: WebhookCustomHeadersInput;
  },
): Promise<WebhookWithSecret> {
  const me = User.parse((await send(app, "GET", "/api/v1/me", { as })).body);
  return database(pool).transaction((tx) =>
    insertSubscription(tx, secretKey, {
      ...body,
      ownerId: me.id,
      ownerKind: "human",
      description: "",
      filter: { types: [], projectIds: [], ...filter } as WebhookFilter,
    }),
  );
}
