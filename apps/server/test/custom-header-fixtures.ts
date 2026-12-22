import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Event,
  WebhookDelivery,
  WebhookSubscription,
  WebhookWithSecret,
} from "@resolay/schema";
import { Webhook } from "standardwebhooks";
import { expect, onTestFinished } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { type Credentials, dispatcherFor, type Sent, send } from "./client.ts";
import { addAgent, type Workspace } from "./fixtures.ts";

export type HeaderInput = { name: string; value: string };

export function fakeValue(label: string): string {
  return `fake-${label}-${randomUUID()}`;
}

function encodingsOf(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  return [
    value,
    JSON.stringify(value).slice(1, -1),
    bytes.toString("base64"),
    bytes.toString("base64url"),
    bytes.toString("hex"),
  ];
}

export function leaked(text: string, values: readonly string[]): string[] {
  return values.filter((value) =>
    encodingsOf(value).some((encoded) => text.includes(encoded)),
  );
}

export type Request = {
  path: string;
  rawHeaders: string[];
  headers: IncomingHttpHeaders;
  body: string;
};

export type Reply = {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  beforeReplying?: () => Promise<void>;
};

export type RecordingReceiver = {
  url: string;
  received: Request[];
  readonly requestsStarted: number;
  respondWith: (replies: readonly Reply[]) => void;
  waitFor: (count: number, timeoutMs?: number) => Promise<Request[]>;
};

export async function startRecordingReceiver(): Promise<RecordingReceiver> {
  const received: Request[] = [];
  let requestsStarted = 0;
  let replies: Reply[] = [];
  const server = createServer((request, response) => {
    requestsStarted += 1;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      received.push({
        path: request.url ?? "",
        rawHeaders: request.rawHeaders,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const reply = replies.shift() ?? { status: 204 };
      await reply.beforeReplying?.();
      response.writeHead(reply.status, reply.headers ?? {});
      response.end(reply.body ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    received,
    get requestsStarted() {
      return requestsStarted;
    },
    respondWith(next) {
      replies = [...next];
    },
    async waitFor(count, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (received.length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return received;
    },
  };
}

export function requestsAt(
  receiver: RecordingReceiver,
  count: number,
): Request[] {
  expect(receiver.received, "the requests the receiver got").toHaveLength(
    count,
  );
  return receiver.received;
}

export function wholeRequest(request: Request): string {
  return [request.path, ...request.rawHeaders, request.body].join("\n");
}

export function everythingReceivedBy(receiver: RecordingReceiver): string {
  return receiver.received.map(wholeRequest).join("\n");
}

export function headerOf(request: Request, name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name.toLowerCase()) {
      values.push(request.rawHeaders[index + 1] ?? "");
    }
  }
  return values;
}

export function verified(secret: string, request: Request): Event {
  const headers = Object.fromEntries(
    Object.entries(request.headers).map(([name, value]) => [
      name,
      String(value),
    ]),
  );
  return Event.parse(new Webhook(secret).verify(request.body, headers));
}

export function createWebhook(
  workspace: Workspace,
  body: Record<string, unknown>,
  as: Credentials = workspace.admin,
): Promise<Sent> {
  return send(workspace.app, "POST", "/api/v1/webhooks", { as, body });
}

export function patchWebhook(
  workspace: Workspace,
  id: string,
  body: Record<string, unknown>,
  as: Credentials = workspace.admin,
): Promise<Sent> {
  return send(workspace.app, "PATCH", `/api/v1/webhooks/${id}`, { as, body });
}

export function putAgentWebhook(
  workspace: Workspace,
  agentId: string,
  body: Record<string, unknown>,
  as: Credentials = workspace.admin,
): Promise<Sent> {
  return send(workspace.app, "PUT", `/api/v1/agents/${agentId}/webhook`, {
    as,
    body,
  });
}

export async function readWebhook(
  workspace: Workspace,
  id: string,
): Promise<WebhookSubscription> {
  const sent = await send(workspace.app, "GET", `/api/v1/webhooks/${id}`, {
    as: workspace.admin,
  });
  expect(sent.status, sent.text).toBe(200);
  return WebhookSubscription.parse(sent.body);
}

export function namesOf(headers: readonly HeaderInput[]): { name: string }[] {
  return headers.map(({ name }) => ({ name }));
}

export async function ping(workspace: Workspace, id: string): Promise<void> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/webhooks/${id}/ping`,
    { as: workspace.admin },
  );
  expect(sent.status, sent.text).toBe(202);
}

export async function pingAndDispatch(
  workspace: Workspace,
  id: string,
): Promise<void> {
  await ping(workspace, id);
  await dispatchOnce(dispatcherFor(workspace));
}

export async function makeDue(workspace: Workspace): Promise<void> {
  await workspace.pool.query(
    "UPDATE webhook_delivery SET next_attempt_at = now() WHERE state = 'pending'",
  );
}

export async function deliveriesOf(
  workspace: Workspace,
  id: string,
): Promise<{ text: string; data: WebhookDelivery[] }> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/webhooks/${id}/deliveries`,
    { as: workspace.admin },
  );
  expect(sent.status, sent.text).toBe(200);
  return {
    text: sent.text,
    data: (sent.body as { data: unknown[] }).data.map((row) =>
      WebhookDelivery.parse(row),
    ),
  };
}

export type Hook = {
  id: string;
  secret: string;
  agentId: string | null;
  sent: Sent;
};

export type Change = { url?: string; customHeaders?: HeaderInput[] };

export type Surface = {
  label: string;
  create: (
    workspace: Workspace,
    url: string,
    customHeaders?: HeaderInput[],
  ) => Promise<Hook>;
  change: (
    workspace: Workspace,
    hook: Hook,
    currentUrl: string,
    change: Change,
  ) => Promise<Sent>;
};

let agents = 0;

async function createdByPost(
  workspace: Workspace,
  url: string,
  customHeaders?: HeaderInput[],
): Promise<Hook> {
  const sent = await createWebhook(workspace, {
    url,
    ...(customHeaders ? { customHeaders } : {}),
  });
  expect(sent.status, sent.text).toBe(201);
  const { id, secret } = WebhookWithSecret.parse(sent.body);
  return { id, secret, agentId: null, sent };
}

async function createdByPut(
  workspace: Workspace,
  url: string,
  customHeaders?: HeaderInput[],
): Promise<Hook> {
  agents += 1;
  const agent = await addAgent(workspace, `hook-agent-${agents}`);
  const sent = await putAgentWebhook(workspace, agent.id, {
    url,
    ...(customHeaders ? { customHeaders } : {}),
  });
  expect(sent.status, sent.text).toBe(201);
  const { id, secret } = WebhookWithSecret.parse(sent.body);
  return { id, secret, agentId: agent.id, sent };
}

function patchBody(change: Change): Record<string, unknown> {
  return {
    ...(change.url === undefined ? {} : { url: change.url }),
    ...(change.customHeaders === undefined
      ? {}
      : { customHeaders: change.customHeaders }),
  };
}

function patchNamingTheUrlOfItsHeaders(
  currentUrl: string,
  change: Change,
): Record<string, unknown> {
  return change.customHeaders?.length
    ? { ...patchBody(change), url: change.url ?? currentUrl }
    : patchBody(change);
}

export const workspaceWebhook: Surface = {
  label: "a workspace webhook through PATCH",
  create: createdByPost,
  change: (workspace, hook, currentUrl, change) =>
    patchWebhook(
      workspace,
      hook.id,
      patchNamingTheUrlOfItsHeaders(currentUrl, change),
    ),
};

export const agentWebhookByPut: Surface = {
  label: "an agent's webhook through PUT",
  create: createdByPut,
  change: (workspace, hook, currentUrl, change) => {
    if (hook.agentId === null) throw new Error("This hook has no agent");
    return putAgentWebhook(workspace, hook.agentId, {
      ...patchBody(change),
      url: change.url ?? currentUrl,
    });
  },
};

export const agentWebhookByPatch: Surface = {
  label: "an agent's webhook through PATCH",
  create: createdByPut,
  change: (workspace, hook, currentUrl, change) =>
    patchWebhook(
      workspace,
      hook.id,
      patchNamingTheUrlOfItsHeaders(currentUrl, change),
    ),
};

export const surfaces = [
  workspaceWebhook,
  agentWebhookByPut,
  agentWebhookByPatch,
] as const;
