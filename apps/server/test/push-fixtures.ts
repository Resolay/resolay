import {
  type ActorId,
  Instance,
  type PushChannel,
  PushSubscription,
} from "@resolay/schema";
import { expect } from "vitest";
import { database } from "../src/db/client.ts";
import { preparePushKeys } from "../src/push/vapid.ts";
import { type Credentials, secretKey, send, session } from "./client.ts";
import { memberPassword, setUpWorkspace, type Workspace } from "./fixtures.ts";
import { type Browser, newBrowser } from "./push-browser.ts";
import { type Receiver, startReceiver } from "./receiver.ts";
import { person } from "./task-fixtures.ts";

export type Person = {
  handle: string;
  id: ActorId;
  credentials: Credentials;
};

export type PushWorkspace = Workspace & { pushService: Receiver };

export async function withPush<Served extends Workspace>(
  workspace: Served,
): Promise<Served & { pushService: Receiver }> {
  await preparePushKeys(database(workspace.pool), secretKey);
  return { ...workspace, pushService: await startReceiver() };
}

export async function pushWorkspace(): Promise<PushWorkspace> {
  return withPush(await setUpWorkspace());
}

export async function pushPerson(
  workspace: Workspace,
  handle: string,
): Promise<Person> {
  const added = await person(workspace, handle);
  return {
    handle,
    id: added.id as ActorId,
    credentials: added.credentials,
  };
}

export async function signIn(
  workspace: Workspace,
  { handle }: Person,
  inABrowserWith: Credentials = { kind: "anonymous" },
): Promise<Credentials> {
  const sent = await send(workspace.app, "POST", "/api/v1/auth/login", {
    as: inABrowserWith,
    body: { email: `${handle}@example.test`, password: memberPassword },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return session(sent);
}

export async function instanceKey(workspace: Workspace): Promise<string> {
  const sent = await send(workspace.app, "GET", "/api/v1/instance");
  const { vapidPublicKey } = Instance.parse(sent.body);
  if (vapidPublicKey === null) throw new Error("Push is off");
  return vapidPublicKey;
}

export type Device = { browser: Browser; endpoint: string };

export function deviceOf(pushService: Receiver, name: string): Device {
  return {
    browser: newBrowser(),
    endpoint: new URL(`/push/${name}`, pushService.url).href,
  };
}

export function registration(
  { browser, endpoint }: Device,
  vapidPublicKey: string,
  channel: PushChannel = "desktop",
) {
  return {
    endpoint,
    keys: browser.keys,
    expirationTime: null,
    vapidPublicKey,
    channel,
  };
}

export function register(
  workspace: Workspace,
  as: Credentials,
  body: ReturnType<typeof registration>,
) {
  return send(workspace.app, "POST", "/api/v1/me/push-subscriptions", {
    as,
    body,
  });
}

export async function subscribe(
  workspace: Workspace,
  as: Credentials,
  device: Device,
  channel: PushChannel = "desktop",
): Promise<PushSubscription> {
  const sent = await register(
    workspace,
    as,
    registration(device, await instanceKey(workspace), channel),
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return PushSubscription.parse(sent.body);
}

export async function subscriptionsOf(
  workspace: Workspace,
  as: Credentials,
): Promise<PushSubscription[]> {
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/me/push-subscriptions",
    {
      as,
    },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return (sent.body as { data: unknown[] }).data.map((row) =>
    PushSubscription.parse(row),
  );
}

export async function rowCount(
  workspace: Workspace,
  table:
    | "push_subscription"
    | "push_delivery"
    | "push_test"
    | "push_test_request"
    | "web_session",
): Promise<number> {
  const { rows } = await workspace.pool.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM ${table}`,
  );
  return rows[0]?.count ?? 0;
}
