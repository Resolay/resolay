import { ProblemError } from "@resolay/sdk";
import { QueryCache, QueryClient } from "@tanstack/react-query";
import { expect, test } from "vitest";
import { meQuery } from "./api.ts";
import {
  auditAccessDeniedKey,
  forgetAuditDenialForOtherUser,
  handleAuditQueryError,
} from "./audit-access.ts";

for (const resource of ["audit-entries", "audit-entry-types"]) {
  test(`a ${resource} denial evicts all cached filter pages when the user is demoted`, async () => {
    const client = new QueryClient({
      queryCache: new QueryCache({
        onError: (error, query) =>
          handleAuditQueryError(client, error, query.queryKey),
      }),
    });
    client.setQueryData(meQuery.queryKey, {
      id: "user",
      role: "admin",
    } as never);
    client.setQueryData(["admin", "audit-entries", { from: "2020-01-01" }], {
      pages: [1],
    });
    client.setQueryData(["admin", "audit-entries", { from: "2020-01-02" }], {
      pages: [2],
    });
    await expect(
      client.fetchQuery({
        queryKey: ["admin", resource, "request"],
        queryFn: () => {
          client.setQueryData(meQuery.queryKey, {
            id: "user",
            role: "member",
          } as never);
          throw new ProblemError({
            type: "about:blank",
            title: "Forbidden",
            status: 403,
            code: "forbidden",
          });
        },
        retry: false,
      }),
    ).rejects.toThrow();
    expect(client.getQueryData(auditAccessDeniedKey)).toBeTruthy();
    expect(
      client.getQueryCache().findAll({ queryKey: ["admin", "audit-entries"] }),
    ).toHaveLength(0);
  });
}

test("a denial lets a loader finish when eviction cancels its pending filter request", async () => {
  const { vi } = await import("vitest");
  const { loadAuditLog } = await import("./screens/audit-log.tsx");
  const client = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) =>
        handleAuditQueryError(client, error, query.queryKey),
    }),
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(meQuery.queryKey, { id: "user", role: "admin" } as never);
  let started = () => {};
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.stubGlobal("fetch", (_input: unknown, init: RequestInit) => {
    started();
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      );
    });
  });
  try {
    const loading = loadAuditLog(client, { from: "2020-01-01" });
    await requested;
    await expect(
      client.fetchQuery({
        queryKey: ["admin", "audit-entry-types"],
        queryFn: () => {
          throw new ProblemError({
            type: "about:blank",
            title: "Forbidden",
            status: 403,
            code: "forbidden",
          });
        },
      }),
    ).rejects.toThrow();
    await expect(loading).resolves.toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    client.clear();
  }
}, 20_000);

test("a denial is cleared when a different user is signed in", () => {
  const client = new QueryClient();
  client.setQueryData(auditAccessDeniedKey, { userId: "first" });
  forgetAuditDenialForOtherUser(client, "first");
  expect(client.getQueryData(auditAccessDeniedKey)).toEqual({
    userId: "first",
  });
  forgetAuditDenialForOtherUser(client, "second");
  expect(client.getQueryData(auditAccessDeniedKey)).toBeNull();
});
