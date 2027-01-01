import {
  type contractRoutes,
  EventsPage,
  listAgentTasksRoute,
  listTasksRoute,
  oauthTokenRoute,
  Problem,
  problemMediaType,
} from "@resolay/schema";
import type { z } from "zod";
import {
  type Authorize,
  type ClientCredentials,
  clientCredentialsAuthorization,
} from "./client-credentials.ts";
import { receivedEvent } from "./events.ts";
import { ProblemError } from "./problem-error.ts";

export type ContractRoute = (typeof contractRoutes)[number];

type JsonContent<Schema extends z.ZodType> = {
  content: { "application/json": { schema: Schema } };
};

type RouteRequest<R> = R extends { request: infer Request } ? Request : object;

type OptionalWhenEmpty<Key extends string, Value> = object extends Value
  ? { [K in Key]?: Value }
  : { [K in Key]: Value };

type PartOption<R, Key extends "params" | "query" | "headers"> =
  RouteRequest<R> extends { [K in Key]: infer Schema extends z.ZodType }
    ? OptionalWhenEmpty<Key, z.input<Schema>>
    : unknown;

type BodyOption<R> =
  RouteRequest<R> extends { body: JsonContent<infer Schema> }
    ? { body: z.input<Schema> }
    : unknown;

export type RequestOptions<R extends ContractRoute> = PartOption<R, "params"> &
  PartOption<R, "query"> &
  PartOption<R, "headers"> &
  BodyOption<R> &
  Pick<Options, "signal" | "onUnreadable" | "onReplayed">;

type OptionsArgument<R extends ContractRoute> =
  object extends RequestOptions<R>
    ? [options?: RequestOptions<R>]
    : [options: RequestOptions<R>];

type SuccessStatus = 200 | 201 | 202 | 204;

type BodyOf<Response> =
  Response extends JsonContent<infer Schema> ? z.output<Schema> : undefined;

export type ResponseBody<R extends ContractRoute> = {
  [Status in keyof R["responses"] & SuccessStatus]: BodyOf<
    R["responses"][Status]
  >;
}[keyof R["responses"] & SuccessStatus];

export type PageItem<R extends ContractRoute> =
  ResponseBody<R> extends { data: (infer Item)[]; nextCursor: string | null }
    ? Item
    : never;

type PersonalToken = {
  token?: string;
  clientId?: never;
  clientSecret?: never;
  scopes?: never;
};

export type ClientOptions = {
  onMismatch?: (response: Response) => void;
  baseUrl?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
} & (PersonalToken | (ClientCredentials & { token?: never }));

export type Client = {
  request<R extends ContractRoute>(
    route: R,
    ...options: OptionsArgument<R>
  ): Promise<ResponseBody<R>>;
  requestAll<R extends ContractRoute>(
    route: R,
    ...options: OptionsArgument<R>
  ): Promise<PageItem<R>[]>;
};

type Route = {
  method: string;
  path: string;
  request?: {
    params?: unknown;
    query?: unknown;
    headers?: { shape: Partial<Record<string, z.ZodType>> };
    body?: unknown;
  };
  responses: Partial<
    Record<
      number,
      {
        description: string;
        content?: Partial<Record<string, { schema: z.ZodType }>>;
      }
    >
  >;
};

type Options = {
  onUnreadable?: (index: number, item: unknown) => void;
  onReplayed?: () => void;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, string | undefined>;
  body?: unknown;
  signal?: AbortSignal;
};

type Page = { data: unknown[]; nextCursor: string | null };

const idempotencyKeyHeader = "idempotency-key";

function getsIdempotencyKey(route: Route): boolean {
  const header = route.request?.headers?.shape[idempotencyKeyHeader];
  return header ? header.safeParse(undefined).success : route.method === "post";
}

export function idempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

function pathOf(template: string, params: Record<string, unknown> = {}) {
  return template.replace(/\{(\w+)\}/g, (_, name: string) =>
    encodeURIComponent(String(params[name])),
  );
}

function searchOf(query: Record<string, unknown> = {}) {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (Array.isArray(value)) {
      for (const item of value) search.append(name, String(item));
    } else if (value !== undefined) search.set(name, String(value));
  }
  const text = search.toString();
  return text === "" ? "" : `?${text}`;
}

function refuseOtherView(answer: unknown, asked: string) {
  const view = (answer as { view?: { id: string } } | undefined)?.view;
  if (view?.id === asked.toLowerCase()) return;
  throw new Error(
    `Asked for the tasks of view ${asked}, and the answer names ${view ? `view ${view.id}` : "no view"}. An older server ignores \`view\`.`,
  );
}

async function problemOf(response: Response): Promise<ProblemError> {
  const contentType = response.headers.get("content-type") ?? "";
  const header = response.headers.get("retry-after");
  const date = header === null ? NaN : Date.parse(header);
  const retryAfter =
    Number(header) || Math.max(0, (date - Date.now()) / 1000) || null;
  if (contentType.startsWith(problemMediaType)) {
    const parsed = Problem.safeParse(await response.json().catch(() => null));
    if (parsed.success) return new ProblemError(parsed.data, retryAfter);
  }
  const { status, statusText } = response;
  const title = statusText || `HTTP ${status}`;
  return new ProblemError({ type: "about:blank", title, status }, retryAfter);
}

function underExtraHeaders(
  send: typeof fetch,
  extraHeaders: Headers,
): typeof fetch {
  return (input, init) => {
    const headers = new Headers(extraHeaders);
    for (const [name, value] of new Headers(init?.headers)) {
      headers.set(name, value);
    }
    return send(input, { ...init, headers });
  };
}

export function createClient(options: ClientOptions = {}): Client {
  const { token, onMismatch } = options;
  const send = underExtraHeaders(
    options.fetch ?? globalThis.fetch,
    new Headers(options.headers),
  );
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  const bearer = token === undefined ? null : `Bearer ${token}`;
  const authorize: Authorize =
    options.clientId === undefined
      ? (attempt) => attempt(bearer)
      : clientCredentialsAuthorization(
          `${baseUrl}${oauthTokenRoute.path}`,
          send,
          options,
        );

  async function call(route: Route, options: Options = {}, pos = { row: 0 }) {
    const { params, query, body, signal } = options;
    const headers = new Headers();
    if (body !== undefined) headers.set("content-type", "application/json");
    if (getsIdempotencyKey(route)) {
      headers.set(idempotencyKeyHeader, idempotencyKey());
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (value !== undefined) headers.set(name, value);
    }
    const url = `${baseUrl}${pathOf(route.path, params)}${searchOf(query)}`;
    const json = body === undefined ? {} : { body: JSON.stringify(body) };
    const listsTasks =
      route.method === "get" &&
      (route.path === listTasksRoute.path ||
        route.path === listAgentTasksRoute.path);
    const view = listsTasks ? query?.view : undefined;
    const response = await authorize((authorization) => {
      const sent = new Headers(headers);
      if (authorization !== null) sent.set("authorization", authorization);
      return send(url, {
        method: route.method.toUpperCase(),
        headers: sent,
        credentials: "include",
        ...json,
        ...(signal === undefined ? {} : { signal }),
      });
    });
    if (!response.ok) throw await problemOf(response);
    const schema =
      route.responses[response.status]?.content?.["application/json"]?.schema;
    const empty = view !== undefined && !(await response.clone().text());
    const raw = schema && !empty ? await response.json() : undefined;
    const result = schema && !empty ? schema.safeParse(raw) : undefined;
    let answer = result?.data;
    const { onUnreadable } = options;
    const rows = (raw as Partial<Page> | null)?.data;
    const skipped = new Set<number>();
    if (schema && result?.error) {
      if (!onUnreadable) onMismatch?.(response);
      if (!onUnreadable || !Array.isArray(rows)) throw result.error;
      const isText = (v: unknown) => typeof v === "string";
      for (const e of result.error.issues) {
        const [field, index] = e.path;
        if (field !== "data" || typeof index !== "number") throw result.error;
        const tag = e.code === "invalid_union" && e.discriminator;
        const value = e.code === "invalid_value" && e.values.every(isText);
        if (!tag && !value) throw result.error;
        let actual = raw;
        for (const key of e.path) actual = Reflect.get(Object(actual), key);
        if (!isText(actual)) throw result.error;
        if (schema === EventsPage) receivedEvent(rows[index]);
        skipped.add(index);
      }
      const data = rows.filter((_, i) => !skipped.has(i));
      answer = schema.parse({ ...(raw as object), data });
    }
    if (view !== undefined) refuseOtherView(answer, String(view));
    for (const i of skipped) onUnreadable?.(pos.row + i, rows?.[i]);
    pos.row += rows?.length ?? 0;
    if (response.headers.has("idempotency-replayed")) options.onReplayed?.();
    return answer;
  }

  async function callAll(route: Route, options: Options = {}) {
    const items: unknown[] = [];
    const pos = { row: 0 };
    let cursor: string | null = null;
    do {
      const query = { ...options.query, cursor: cursor ?? undefined };
      const page = (await call(route, { ...options, query }, pos)) as Page;
      items.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return items;
  }

  return {
    request: (route, ...[options]) =>
      call(route, options) as Promise<ResponseBody<typeof route>>,
    requestAll: (route, ...[options]) =>
      callAll(route, options) as Promise<PageItem<typeof route>[]>,
  };
}
