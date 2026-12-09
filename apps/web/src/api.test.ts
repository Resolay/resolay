import { ProblemError } from "@resolay/sdk";
import { afterEach, expect, test, vi } from "vitest";
import { shouldRetry } from "./api.ts";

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
