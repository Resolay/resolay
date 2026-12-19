import { ProblemError } from "@resolay/sdk";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { shouldRetry, unreadInboxBadgeQuery } from "./api.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const networkError = new TypeError("Failed to fetch");

test("a failed request is retried twice while online", () => {
  vi.stubGlobal("navigator", { onLine: true });
  expect([0, 1, 2].map((count) => shouldRetry(count, networkError))).toEqual([
    true,
    true,
    false,
  ]);
});

test("a failed request is not retried while offline, so an unsaved page says so at once", () => {
  vi.stubGlobal("navigator", { onLine: false });
  expect(shouldRetry(0, networkError)).toBe(false);
});

test("a client error is not retried", () => {
  vi.stubGlobal("navigator", { onLine: true });
  const notFound = new ProblemError({
    type: "about:blank",
    title: "Not found",
    status: 404,
    code: "not-found",
  });
  expect(shouldRetry(0, notFound)).toBe(false);
});

test("the unread badge asks for one page of 100 and shows 99+ without following the next page", async () => {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requested.push(url);
    return Response.json({
      data: [],
      nextCursor: url.includes("cursor=") ? null : "next",
    });
  });

  const badge = await new QueryClient().fetchQuery(unreadInboxBadgeQuery);

  expect(badge).toBe("99+");
  expect(requested).toEqual([
    "/api/v1/notifications?unreadOnly=true&limit=100",
  ]);
});
