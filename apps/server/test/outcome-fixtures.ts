import { Outcome, page } from "@resolay/schema";
import { expect } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import type { Workspace } from "./fixtures.ts";

const path = "/api/v1/outcomes";

export function outcomes(
  { app }: Workspace,
  as: Credentials,
  headers: Record<string, string> = {},
) {
  const request = (
    method: string,
    suffix: string,
    body?: unknown,
    extra?: Record<string, string>,
  ) =>
    send(app, method, path + suffix, {
      as,
      body,
      headers: { ...headers, ...extra },
    });
  return {
    create: (body: unknown, key?: string) =>
      request("POST", "", body, key ? { "Idempotency-Key": key } : {}),
    list: (query = "") => request("GET", query),
    get: (id: string) => request("GET", `/${id}`),
    edit: (id: string, body: unknown, match?: string) =>
      request("PATCH", `/${id}`, body, match ? { "If-Match": match } : {}),
    archive: (id: string) => request("POST", `/${id}/archive`),
    restore: (id: string) => request("POST", `/${id}/restore`),
  };
}

export function result(sent: Sent, status = 200) {
  expect(sent.status, JSON.stringify(sent.body)).toBe(status);
  const item = Outcome.parse(sent.body);
  expect(sent.headers.get("ETag")).toBe(`"${item.version}"`);
  return item;
}

export function listed(sent: Sent) {
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return page(Outcome).parse(sent.body);
}
