import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type {
  ChatTarget,
  CommentType,
  listEventsRoute,
  loginRoute,
  meRoute,
  oauthTokenRoute,
  Scope,
} from "@resolay/schema";
import { sessionCookieName } from "@resolay/schema";
import type { ContractRoute, RequestOptions } from "@resolay/sdk";
import type { ListenAddress } from "./agent-common.ts";

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

export type CallerName = "admin" | "member" | "memberToken" | "agent";

export type Credential =
  | { kind: "password"; email: string; password: string }
  | { kind: "clientCredentials"; clientId: string; clientSecret: string }
  | { kind: "personalAccessToken"; token: string };

export type SectionName =
  | "workspace"
  | "people"
  | "pending invitation"
  | "personal access token"
  | "agent"
  | "projects"
  | "labels"
  | "agent webhook"
  | "workspace webhook"
  | "tasks and hand-offs"
  | "comments"
  | "notifications"
  | "chat integrations"
  | "saved views"
  | "event log views"
  | "identity providers";

export type Snapshot = {
  section: SectionName;
  caller: CallerName;
  path: string;
  body: Json;
};

export type WebhookEndpoint = {
  section: SectionName;
  webhookId: string;
  receiverPath: string;
  secret: string;
};

export type ChatEndpoint = {
  section: SectionName;
  integrationId: string;
  target: ChatTarget;
  manager: CallerName;
  receiverPath: string;
};

export type HandOffTarget = {
  taskId: string;
  agentId: string;
  agentHandle: string;
};

export type IdentityRow = { id: string; subject: string; linkedAt: string };

export type IdentityFixture = {
  providerId: string;
  clientSecret: string;
  userId: string;
  earlier: IdentityRow;
  later: IdentityRow;
};

export const identityFixtureRows = {
  earlier: {
    id: "019b8a00-0000-7000-8000-000000000002",
    subject: "upgrade-earlier",
    linkedAt: "2026-01-05T09:00:00.000Z",
  },
  later: {
    id: "019b8a00-0000-7000-8000-000000000001",
    subject: "upgrade-later",
    linkedAt: "2026-02-05T09:00:00.000Z",
  },
} as const satisfies Record<"earlier" | "later", IdentityRow>;

export type Manifest = {
  sections: SectionName[];
  callers: Partial<Record<CallerName, Credential>>;
  signedIn: { [name: string]: { id: string; headers: Record<string, string> } };
  snapshots: Snapshot[];
  webhooks: (WebhookEndpoint & { lastSeq: number })[];
  chats: ChatEndpoint[];
  handOff: HandOffTarget | null;
  identityFixture: IdentityFixture | null;
  pendingInvite: { token: string; preview: Json } | null;
  projectCounters: { id: string; key: string; nextNumber: number }[];
  events: Json[];
};

export function writeManifest(path: string, manifest: Manifest): void {
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

export function readManifest(path: string): Manifest {
  return JSON.parse(readFileSync(path, "utf8")) as Manifest;
}

function credentialGaps(
  manifest: Manifest,
  caller: CallerName,
  kind: Credential["kind"],
  what: string,
): string[] {
  return manifest.callers[caller]?.kind === kind ? [] : [what];
}

function webhookGaps(manifest: Manifest, section: SectionName): string[] {
  const complete = manifest.webhooks.some(
    (webhook) =>
      webhook.section === section &&
      webhook.lastSeq > 0 &&
      webhook.webhookId !== "" &&
      webhook.receiverPath !== "" &&
      webhook.secret !== "",
  );
  return complete ? [] : [`the ${section}'s ID, receiver path and secret`];
}

const sectionGaps: Partial<
  Record<SectionName, (manifest: Manifest) => string[]>
> = {
  people: (manifest) =>
    credentialGaps(manifest, "member", "password", "the member's password"),
  "pending invitation": (manifest) =>
    manifest.pendingInvite?.token && manifest.pendingInvite.preview
      ? []
      : ["the pending invitation token and preview"],
  "personal access token": (manifest) =>
    credentialGaps(
      manifest,
      "memberToken",
      "personalAccessToken",
      "the member's personal access token",
    ),
  agent: (manifest) =>
    credentialGaps(
      manifest,
      "agent",
      "clientCredentials",
      "the agent's client ID and secret",
    ),
  "agent webhook": (manifest) => webhookGaps(manifest, "agent webhook"),
  "workspace webhook": (manifest) => webhookGaps(manifest, "workspace webhook"),
  "tasks and hand-offs": (manifest) => [
    ...(manifest.handOff ? [] : ["the hand-off target"]),
    ...(manifest.projectCounters?.length === 2 &&
    manifest.projectCounters.every((p) => p.id && p.key && p.nextNumber > 1)
      ? []
      : ["the two project counters"]),
  ],
  "chat integrations": (manifest) =>
    (["slack", "discord"] as const)
      .filter(
        (target) =>
          !manifest.chats.some(
            (chat) =>
              chat.section === "chat integrations" && chat.target === target,
          ),
      )
      .map((target) => `the ${target} chat integration`),
  "identity providers": (manifest) =>
    manifest.identityFixture?.clientSecret ? [] : ["the identity fixture"],
};

export const firstReleaseWithSection: Record<SectionName, string> = {
  workspace: "0.1.0",
  people: "0.1.0",
  "pending invitation": "0.1.0",
  "personal access token": "0.1.0",
  agent: "0.1.0",
  projects: "0.1.0",
  labels: "0.1.0",
  "agent webhook": "0.1.0",
  "workspace webhook": "0.1.0",
  "tasks and hand-offs": "0.1.0",
  comments: "0.1.0",
  notifications: "0.1.0",
  "chat integrations": "0.1.0",
  "saved views": "0.10.0",
  "event log views": "0.1.0",
  "identity providers": "0.1.0",
};

export function sectionsRequiredFrom(
  startPoint: string | undefined,
): SectionName[] {
  return (Object.keys(firstReleaseWithSection) as SectionName[]).filter(
    (section) =>
      startPoint === undefined ||
      compareVersions(startPoint, firstReleaseWithSection[section]) >= 0,
  );
}

export function manifestGaps(
  manifest: Manifest,
  startPoint: string | undefined,
): string[] {
  if (!Array.isArray(manifest.sections)) {
    return ["the list of the sections the seed ran"];
  }
  const required = sectionsRequiredFrom(startPoint);
  const from =
    startPoint === undefined ? "a current server" : `start point ${startPoint}`;
  return [
    ...credentialGaps(manifest, "admin", "password", "the admin's password"),
    ...Object.keys(manifest.callers)
      .filter((name) => !manifest.signedIn?.[name])
      .map((name) => `the session or token that the ${name} already holds`),
    ...(manifest.events.length > 0 ? [] : ["an event history"]),
    ...required
      .filter((section) => !manifest.sections.includes(section))
      .map((section) => `the ${section} section, which ${from} must run`),
    ...manifest.sections.flatMap((section) => [
      ...(sectionGaps[section]?.(manifest) ?? []),
      ...(manifest.snapshots.some((snapshot) => snapshot.section === section)
        ? []
        : [`a snapshot of the ${section} section`]),
    ]),
    ...required
      .filter((section) => manifest.sections.includes(section))
      .flatMap((section) => representativeReadGaps(manifest, section)),
    ...(required.includes("comments") && manifest.sections.includes("comments")
      ? commentTypeGaps(manifest, startPoint)
      : []),
  ];
}

const idForm = "[0-9a-f-]{36}";
const keyForm = "[A-Z][A-Z0-9]*";
const apiRoot = "^/api/v1";
const pathEnd = "(\\?|$)";

const representativeReads: Record<SectionName, Record<string, RegExp>> = {
  workspace: {
    "the workspace": new RegExp(`${apiRoot}/workspace${pathEnd}`),
    "the instance": new RegExp(`${apiRoot}/instance${pathEnd}`),
    "the auth policy": new RegExp(`${apiRoot}/admin/auth-policy${pathEnd}`),
  },
  people: {
    "the caller": new RegExp(`${apiRoot}/me${pathEnd}`),
    "the user list": new RegExp(`${apiRoot}/users${pathEnd}`),
    "the invite list": new RegExp(`${apiRoot}/invites${pathEnd}`),
    "the actor list": new RegExp(`${apiRoot}/actors${pathEnd}`),
  },
  "personal access token": {
    "the token list": new RegExp(`${apiRoot}/me/tokens${pathEnd}`),
  },
  agent: {
    "the agent list": new RegExp(`${apiRoot}/agents${pathEnd}`),
    "one agent": new RegExp(`${apiRoot}/agents/${idForm}${pathEnd}`),
  },
  "pending invitation": {
    "the invite list": new RegExp(`${apiRoot}/invites${pathEnd}`),
  },
  projects: {
    "the project list": new RegExp(`${apiRoot}/projects${pathEnd}`),
    "one project": new RegExp(`${apiRoot}/projects/${keyForm}${pathEnd}`),
    "a project's members": new RegExp(
      `${apiRoot}/projects/${keyForm}/members${pathEnd}`,
    ),
    "a project's statuses": new RegExp(
      `${apiRoot}/projects/${keyForm}/statuses${pathEnd}`,
    ),
  },
  labels: {
    "the label list": new RegExp(`${apiRoot}/labels${pathEnd}`),
    "the label group list": new RegExp(`${apiRoot}/label-groups${pathEnd}`),
  },
  "agent webhook": {
    "the agent's webhook": new RegExp(
      `${apiRoot}/agents/${idForm}/webhook${pathEnd}`,
    ),
    "its deliveries": new RegExp(
      `${apiRoot}/webhooks/${idForm}/deliveries${pathEnd}`,
    ),
  },
  "workspace webhook": {
    "the webhook list": new RegExp(`${apiRoot}/webhooks${pathEnd}`),
    "one webhook": new RegExp(`${apiRoot}/webhooks/${idForm}${pathEnd}`),
    "its deliveries": new RegExp(
      `${apiRoot}/webhooks/${idForm}/deliveries${pathEnd}`,
    ),
  },
  "tasks and hand-offs": {
    "one task": new RegExp(`${apiRoot}/tasks/${idForm}${pathEnd}`),
    "a task's timeline": new RegExp(
      `${apiRoot}/tasks/${idForm}/timeline${pathEnd}`,
    ),
    "a task's graph": new RegExp(`${apiRoot}/tasks/${idForm}/graph${pathEnd}`),
    "a task list": new RegExp(`${apiRoot}/tasks${pathEnd}`),
  },
  comments: {
    "a task's comments": new RegExp(
      `${apiRoot}/tasks/${idForm}/comments${pathEnd}`,
    ),
  },
  notifications: {
    "a task's subscribers": new RegExp(
      `${apiRoot}/tasks/${idForm}/subscribers${pathEnd}`,
    ),
    "an inbox": new RegExp(`${apiRoot}/notifications${pathEnd}`),
    "the notification settings": new RegExp(
      `${apiRoot}/me/notification-settings${pathEnd}`,
    ),
  },
  "chat integrations": {
    "a project's chat integrations": new RegExp(
      `${apiRoot}/projects/${keyForm}/chat-integrations${pathEnd}`,
    ),
    "the caller's chat integrations": new RegExp(
      `${apiRoot}/me/chat-integrations${pathEnd}`,
    ),
  },
  "saved views": {
    "the view list": new RegExp(`${apiRoot}/views${pathEnd}`),
    "a saved view": new RegExp(`${apiRoot}/views/${idForm}${pathEnd}`),
    "the favorites": new RegExp(`${apiRoot}/favorites${pathEnd}`),
  },
  "event log views": {
    "an event log": new RegExp(`${apiRoot}/events${pathEnd}`),
  },
  "identity providers": {
    "the identity provider list": new RegExp(
      `${apiRoot}/admin/identity-providers${pathEnd}`,
    ),
  },
};

function representativeReadGaps(
  manifest: Manifest,
  section: SectionName,
): string[] {
  const paths = manifest.snapshots
    .filter((snapshot) => snapshot.section === section)
    .map((snapshot) => snapshot.path);
  return Object.entries(representativeReads[section])
    .filter(([, form]) => !paths.some((path) => form.test(path)))
    .map(([what]) => `a snapshot of ${what} in the ${section} section`);
}

export const firstReleaseWithCommentType: Record<string, string> = {
  comment: "0.1.0",
  handoff: "0.1.0",
  agent_progress: "0.1.0",
};

function commentTypeGaps(
  manifest: Manifest,
  startPoint: string | undefined,
): string[] {
  const seeded = new Set(
    manifest.snapshots
      .filter((snapshot) => snapshot.section === "comments")
      .flatMap((snapshot) => {
        const comments = valueAt(snapshot.body, "data");
        return Array.isArray(comments)
          ? comments.map((comment) => valueAt(comment, "type"))
          : [];
      }),
  );
  return Object.entries(firstReleaseWithCommentType)
    .filter(
      ([type, since]) =>
        (startPoint === undefined || compareVersions(startPoint, since) >= 0) &&
        !seeded.has(type),
    )
    .map(([type]) => `a seeded comment of type ${type}`);
}

export function eventEssentials(event: Json): Json {
  const pick = (...keys: string[]) => valueAt(event, ...keys) ?? null;
  return {
    id: pick("id"),
    seq: pick("seq"),
    type: pick("type"),
    taskId: pick("taskId"),
    projectId: pick("projectId"),
    subject: pick("subject"),
    actor: pick("actor", "id"),
    object: pick("data", "object", "id"),
    body: pick("data", "object", "body"),
    delegate: pick("data", "delegate", "current", "id"),
    handoff: pick("data", "handoff", "id"),
    handoffBody: pick("data", "handoff", "body"),
  };
}

export function deliveredEventDifferences(
  fromTheApi: Json,
  delivered: Json,
): Difference[] {
  return differencesFromSeeded(
    eventEssentials(fromTheApi),
    eventEssentials(delivered),
  );
}

export function startPointFromEnvironment(): string | undefined {
  const startPoint = process.env.UPGRADE_START_POINT || undefined;
  if (startPoint !== undefined && !isVersion(startPoint)) {
    throw new Error(
      `Set UPGRADE_START_POINT to a release version such as 0.1.0, not ${startPoint}.`,
    );
  }
  return startPoint;
}

const versionForm = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function isVersion(text: string): boolean {
  return versionForm.test(text);
}

function versionParts(version: string): number[] {
  const match = versionForm.exec(version);
  if (!match) throw new Error(`${version} is not a version such as 0.1.0.`);
  return match.slice(1).map(Number);
}

export function compareVersions(a: string, b: string): number {
  const [left, right] = [versionParts(a), versionParts(b)];
  return (
    left.map((part, index) => part - (right[index] ?? 0)).find((d) => d) ?? 0
  );
}

export type SectionPlan =
  | { decision: "run" }
  | { decision: "skip" | "fail"; because: string };

export function planSection(
  section: { name: SectionName; since: string },
  missingRoutes: readonly string[],
  startPoint: string | undefined,
): SectionPlan {
  if (missingRoutes.length === 0) return { decision: "run" };
  const lacks = `the server lacks ${missingRoutes.join(", ")}`;
  if (startPoint === undefined) {
    return {
      decision: "fail",
      because: `${lacks}, and with UPGRADE_START_POINT unset the server is as new as these scripts`,
    };
  }
  const first = `${section.since}, the first release with the ${section.name} section`;
  return compareVersions(startPoint, section.since) < 0
    ? {
        decision: "skip",
        because: `the start point ${startPoint} predates ${first}, and ${lacks}`,
      }
    : {
        decision: "fail",
        because: `${lacks}, though the start point ${startPoint} is at or after ${first}`,
      };
}

export function ok(what: string): void {
  console.log(`ok: ${what}`);
}

export function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause === undefined
    ? error.message
    : `${error.message}: ${messageOf(error.cause)}`;
}

const secretKeys = new Set([
  "secret",
  "clientSecret",
  "client_secret",
  "token",
  "access_token",
  "refresh_token",
  "password",
]);
const tokenInUrl = /([#?&]token=)[^&#]*/g;
const tokenInPath = /(\/invite-tokens\/)[^/?]+/;
const redaction = "[redacted]";

export function redacted(json: Json): Json {
  if (Array.isArray(json)) return json.map(redacted);
  if (json === null || typeof json !== "object") return json;
  return Object.fromEntries(
    Object.entries(json).map(([key, value]) => {
      if (secretKeys.has(key)) return [key, redaction];
      if (key === "url" && typeof value === "string") {
        return [key, value.replace(tokenInUrl, `$1${redaction}`)];
      }
      return [key, redacted(value)];
    }),
  );
}

export function excerptOf(text: string, length: number): string {
  let parsed: Json;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    return text.slice(0, length);
  }
  return JSON.stringify(redacted(parsed)).slice(0, length);
}

function kindOf(json: Json): string {
  if (json === null) return "null";
  if (Array.isArray(json)) return "a list";
  return typeof json === "object" ? "an object" : `a ${typeof json}`;
}

function child(json: Json | undefined, key: string | number): Json | undefined {
  if (Array.isArray(json))
    return typeof key === "number" ? json[key] : undefined;
  if (json === null || typeof json !== "object") return undefined;
  return typeof key === "string" ? json[key] : undefined;
}

export function valueAt(
  json: Json,
  ...keys: (string | number)[]
): Json | undefined {
  return keys.reduce<Json | undefined>(child, json);
}

export function at(json: Json, ...keys: (string | number)[]): Json {
  const found = valueAt(json, ...keys);
  if (found === undefined) {
    throw new Error(
      `No ${keys.join(".")} in ${JSON.stringify(redacted(json)).slice(0, 300)}`,
    );
  }
  return found;
}

export function textAt(json: Json, ...keys: (string | number)[]): string {
  const found = at(json, ...keys);
  if (typeof found !== "string") {
    throw new Error(`${keys.join(".")} is ${kindOf(found)}, not text`);
  }
  return found;
}

export function numberAt(json: Json, ...keys: (string | number)[]): number {
  const found = at(json, ...keys);
  if (typeof found !== "number") {
    throw new Error(`${keys.join(".")} is ${kindOf(found)}, not a number`);
  }
  return found;
}

export function itemsAt(json: Json, ...keys: (string | number)[]): Json[] {
  const found = at(json, ...keys);
  if (!Array.isArray(found)) {
    throw new Error(`${keys.join(".")} is not a list`);
  }
  return found;
}

export type Difference = {
  path: string;
  seeded: Json;
  current: Json | undefined;
};

export function differencesFromSeeded(
  seeded: Json,
  current: Json | undefined,
  path = "$",
): Difference[] {
  if (Array.isArray(seeded)) {
    if (!Array.isArray(current) || current.length !== seeded.length) {
      return [{ path, seeded, current }];
    }
    return seeded.flatMap((item, index) =>
      differencesFromSeeded(item, current[index], `${path}[${index}]`),
    );
  }
  if (seeded !== null && typeof seeded === "object") {
    if (
      current === null ||
      typeof current !== "object" ||
      Array.isArray(current)
    ) {
      return [{ path, seeded, current }];
    }
    return Object.entries(seeded).flatMap(([key, value]) =>
      differencesFromSeeded(value, current[key], `${path}.${key}`),
    );
  }
  return seeded === current ? [] : [{ path, seeded, current }];
}

export function memberAccountSince(
  me: Json,
  startPoint: string | undefined,
): Json {
  if (startPoint === undefined || compareVersions(startPoint, "0.8.0") >= 0) {
    return me;
  }
  const scopes = [...itemsAt(me, "scopes"), "webhooks:manage"];
  return { ...(me as Record<string, Json>), scopes };
}

export function teamWebhookSince(
  startPoint: string | undefined,
  teamId: string,
) {
  const types = ["task.*", "comment.*"];
  return startPoint !== undefined && compareVersions(startPoint, "0.7.0") < 0
    ? { filter: { types, projectIds: [teamId] } }
    : { resource: "team", teamId, filter: { types } };
}

export type WrittenComment = {
  what: string;
  id: string;
  authorId: string;
  type: CommentType;
  body: string;
};

export type ExpectedItem = { what: string; id: string } & {
  [field: string]: Json;
};

export function readBackProblems(
  listed: readonly Json[],
  expectedItems: readonly ExpectedItem[],
  among: string,
): string[] {
  return expectedItems.flatMap(({ what, ...expected }) => {
    const found = listed.find((item) => valueAt(item, "id") === expected.id);
    if (!found) return [`${what} ${expected.id} is not among ${among}`];
    return differencesFromSeeded(expected, found).map(
      ({ path, seeded, current }) =>
        `${what} ${expected.id} reads back with ${path.slice(2)} ${JSON.stringify(current)}, not ${JSON.stringify(seeded)}`,
    );
  });
}

export const everyItem = Symbol("every item");
export type FieldPath = readonly (string | typeof everyItem)[];

export function withoutField(json: Json, field: FieldPath): Json {
  const [head, ...rest] = field;
  if (head === undefined) return json;
  if (head === everyItem) {
    return Array.isArray(json)
      ? json.map((item) => withoutField(item, rest))
      : json;
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    return json;
  }
  const { [head]: inner, ...others } = json;
  if (inner === undefined || rest.length === 0) return others;
  return { ...others, [head]: withoutField(inner, rest) };
}

export type ExpectedGroup = { taskId: string; because: string };

export function groupsMissingFrom(
  inbox: readonly Json[],
  expected: readonly ExpectedGroup[],
): ExpectedGroup[] {
  const present = new Set(inbox.map((group) => textAt(group, "task", "id")));
  return expected.filter((group) => !present.has(group.taskId));
}

export function seqsRunFromOneWithoutGap(seqs: readonly number[]): boolean {
  return seqs.every((seq, index) => seq === index + 1);
}

export type RouteKey = { method: string; path: string };

export function routeKey(route: RouteKey): string {
  return `${route.method.toUpperCase()} ${route.path}`;
}

export function offeredRoutes(openApiDocument: Json): Set<string> {
  const paths = at(openApiDocument, "paths");
  if (paths === null || typeof paths !== "object" || Array.isArray(paths)) {
    throw new Error("The OpenAPI document has no paths object.");
  }
  return new Set(
    Object.entries(paths).flatMap(([path, operations]) =>
      operations !== null &&
      typeof operations === "object" &&
      !Array.isArray(operations)
        ? Object.keys(operations).map((method) => routeKey({ method, path }))
        : [],
    ),
  );
}

export type OptionsArgument<R extends ContractRoute> =
  object extends RequestOptions<R>
    ? [options?: RequestOptions<R>]
    : [options: RequestOptions<R>];

type LooseOptions = {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
};

export function pathOf(route: RouteKey, options?: unknown): string {
  const { params = {}, query = {} } = (options ?? {}) as LooseOptions;
  const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) =>
    encodeURIComponent(String(params[name])),
  );
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) search.set(name, String(value));
  }
  const text = search.toString();
  return text === "" ? path : `${path}?${text}`;
}

export type ApiCaller = {
  readonly name: CallerName;
  heldHeaders(): Record<string, string>;
  send(method: string, path: string, body?: unknown): Promise<Json>;
  call<R extends ContractRoute>(
    route: R,
    ...options: OptionsArgument<R>
  ): Promise<Json>;
};

type Authorization = {
  apply(headers: Headers): void;
  remember(response: Response): void;
};

function apiCaller(
  baseUrl: string,
  name: CallerName,
  authorization: Authorization,
): ApiCaller {
  const base = baseUrl.replace(/\/+$/, "");
  const origin = new URL(process.env.RESOLAY_PUBLIC_URL || baseUrl).origin;
  async function send(method: string, path: string, body?: unknown) {
    const headers = new Headers({ origin });
    if (body !== undefined) headers.set("content-type", "application/json");
    authorization.apply(headers);
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    authorization.remember(response);
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `${method} ${path.replace(tokenInPath, `$1${redaction}`)} as ${name} answered ${response.status}: ${excerptOf(text, 500)}`,
      );
    }
    return text === "" ? null : (JSON.parse(text) as Json);
  }
  return {
    name,
    heldHeaders: () => {
      const headers = new Headers();
      authorization.apply(headers);
      return Object.fromEntries(headers);
    },
    send,
    call: (route, ...[options]) =>
      send(
        route.method.toUpperCase(),
        pathOf(route, options),
        (options as LooseOptions | undefined)?.body,
      ),
  };
}

export function sessionCaller(baseUrl: string, name: CallerName): ApiCaller {
  let cookie: string | undefined;
  return apiCaller(baseUrl, name, {
    apply: (headers) => {
      if (cookie) headers.set("cookie", cookie);
    },
    remember: (response) => {
      const set = response.headers
        .getSetCookie()
        .find((issued) => issued.startsWith(`${sessionCookieName}=`));
      if (set) cookie = set.split(";")[0];
    },
  });
}

export function headerCaller(
  baseUrl: string,
  name: CallerName,
  held: Record<string, string>,
): ApiCaller {
  return apiCaller(baseUrl, name, {
    apply: (headers) => {
      for (const [key, value] of Object.entries(held)) headers.set(key, value);
    },
    remember: () => {},
  });
}

const loginPath: (typeof loginRoute)["path"] = "/api/v1/auth/login";
const oauthTokenPath: (typeof oauthTokenRoute)["path"] = "/oauth/token";
const mePath: (typeof meRoute)["path"] = "/api/v1/me";
const agentScopes: readonly Scope[] = ["read", "tasks:write", "comments:write"];

async function agentAccessToken(
  baseUrl: string,
  { clientId, clientSecret }: { clientId: string; clientSecret: string },
): Promise<string> {
  const response = await fetch(
    `${baseUrl.replace(/\/+$/, "")}${oauthTokenPath}`,
    {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: agentScopes.join(" "),
      }).toString(),
    },
  );
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `POST ${oauthTokenPath} for client ${clientId} answered ${response.status}: ${excerptOf(text, 500)}`,
    );
  }
  return textAt(JSON.parse(text) as Json, "access_token");
}

async function authenticated(
  baseUrl: string,
  name: CallerName,
  credential: Credential,
): Promise<ApiCaller> {
  switch (credential.kind) {
    case "password": {
      const caller = sessionCaller(baseUrl, name);
      await caller.send("POST", loginPath, {
        email: credential.email,
        password: credential.password,
      });
      return caller;
    }
    case "clientCredentials":
      return headerCaller(baseUrl, name, {
        authorization: `Bearer ${await agentAccessToken(baseUrl, credential)}`,
      });
    case "personalAccessToken":
      return headerCaller(baseUrl, name, {
        authorization: `Bearer ${credential.token}`,
      });
  }
}

export type SignedIn = { caller: ApiCaller; id: string; handle: string };

export async function signIn(
  baseUrl: string,
  name: CallerName,
  credential: Credential,
): Promise<SignedIn> {
  const caller = await authenticated(baseUrl, name, credential);
  const me = await caller.send("GET", mePath);
  return { caller, id: textAt(me, "id"), handle: textAt(me, "handle") };
}

const eventsPath: (typeof listEventsRoute)["path"] = "/api/v1/events";
const eventPageSize = 500;

export async function readEventLog(
  caller: ApiCaller,
  after: number,
): Promise<Json[]> {
  const events: Json[] = [];
  for (let cursor = after; ; ) {
    const page = await caller.send(
      "GET",
      `${eventsPath}?after=${cursor}&limit=${eventPageSize}`,
    );
    const data = itemsAt(page, "data");
    events.push(...data);
    if (data.length < eventPageSize) return events;
    cursor = numberAt(page, "lastSeq");
  }
}

export type Delivery = {
  path: string;
  headers: Record<string, string>;
  body: string;
};

export type Receiver = {
  at(path: string): readonly Delivery[];
  waitFor<Found>(what: string, find: () => Found | undefined): Promise<Found>;
  close(): Promise<void>;
};

function flatHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) =>
      value === undefined
        ? []
        : [[name, Array.isArray(value) ? value.join(", ") : value]],
    ),
  );
}

export async function startReceiver(
  listen: ListenAddress,
  waitMs = 30_000,
): Promise<Receiver> {
  const deliveries: Delivery[] = [];
  const waiters: (() => void)[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      response.writeHead(204).end();
      deliveries.push({
        path: request.url ?? "/",
        headers: flatHeaders(request.headers),
        body: Buffer.concat(chunks).toString("utf8"),
      });
      for (const wake of waiters.splice(0)) wake();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listen.port, listen.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    at: (path) => deliveries.filter((delivery) => delivery.path === path),
    waitFor: async (what, find) => {
      const deadline = Date.now() + waitMs;
      for (;;) {
        const found = find();
        if (found !== undefined) return found;
        const left = deadline - Date.now();
        if (left <= 0) {
          throw new Error(`Waited ${waitMs / 1000} s for ${what}.`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

const connectedLine = "Resolay is connected to this channel.";

const pingPayloads: Record<ChatTarget, Json> = {
  slack: {
    text: connectedLine,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: connectedLine } },
    ],
  },
  discord: { content: connectedLine, allowed_mentions: { parse: [] } },
};

export function isChatPing(target: ChatTarget, body: string): boolean {
  let posted: Json;
  try {
    posted = JSON.parse(body) as Json;
  } catch {
    return false;
  }
  return differencesFromSeeded(pingPayloads[target], posted).length === 0;
}

export async function pingChat(
  receiver: Receiver,
  chat: ChatEndpoint,
  ping: () => Promise<unknown>,
): Promise<void> {
  const earlier = receiver.at(chat.receiverPath).length;
  await ping();
  await receiver.waitFor(
    `a new ${chat.target} ping post at ${chat.receiverPath}`,
    () =>
      receiver
        .at(chat.receiverPath)
        .slice(earlier)
        .find((delivery) => isChatPing(chat.target, delivery.body)),
  );
}

export function receiverUrlFor(receiverUrl: URL, receiverPath: string): string {
  return new URL(receiverPath.slice(1), receiverUrl).href;
}
