import { isProblem } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import {
  agentsQuery,
  identityProvidersQuery,
  meQuery,
  usersQuery,
} from "./api.ts";

export const auditAccessDeniedKey = ["admin", "audit-access-denied"] as const;

export function handleAuditQueryError(
  client: QueryClient,
  error: unknown,
  key: readonly unknown[],
): void {
  if (
    key[0] !== "admin" ||
    (key[1] !== "audit-entries" && key[1] !== "audit-entry-types") ||
    !isProblem(error) ||
    error.status !== 403
  )
    return;
  const userId = client.getQueryData(meQuery.queryKey)?.id;
  const previous = client.getQueryData<{ userId: string | undefined }>(
    auditAccessDeniedKey,
  );
  const alreadyDenied = previous != null && previous.userId === userId;
  client.setQueryData(auditAccessDeniedKey, { userId });
  client.removeQueries({ queryKey: ["admin", "audit-entries"] });
  if (!alreadyDenied)
    void client.invalidateQueries({ queryKey: meQuery.queryKey });
}

export function refreshRoleWhenForbidden(
  client: QueryClient,
  error: unknown,
): void {
  if (
    !isProblem(error, "forbidden") ||
    client.getQueryData(meQuery.queryKey)?.role !== "admin" ||
    client.getQueryData(auditAccessDeniedKey)
  )
    return;
  void client.invalidateQueries({ queryKey: meQuery.queryKey, exact: true });
}

export function forgetAuditDenialForOtherUser(
  client: QueryClient,
  userId: string,
): void {
  const denied = client.getQueryData<{ userId: string | undefined }>(
    auditAccessDeniedKey,
  );
  if (denied && denied.userId !== userId) {
    client.removeQueries({
      predicate: (query) =>
        query.queryKey[0] === "admin" &&
        (query.queryKey[1] === "audit-entries" ||
          query.queryKey[1] === "audit-entry-types") &&
        query.state.status === "error",
    });
    for (const queryKey of [
      agentsQuery.queryKey,
      usersQuery.queryKey,
      identityProvidersQuery.queryKey,
    ])
      client.removeQueries({
        queryKey,
        exact: true,
        predicate: (query) => query.state.status === "error",
      });
    client.setQueryData(auditAccessDeniedKey, null);
  }
}
