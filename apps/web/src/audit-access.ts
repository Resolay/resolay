import { isProblem } from "@resolay/sdk";
import { hashKey, type QueryClient } from "@tanstack/react-query";
import {
  agentsQuery,
  identityProvidersQuery,
  meQuery,
  usersQuery,
} from "./api.ts";

export const auditAccessDeniedKey = ["admin", "audit-access-denied"] as const;

const errorsThatReadTheRole = new WeakSet<object>();
const handledAuditDenials = new WeakSet<object>();

function isAuditRead(key: readonly unknown[]): boolean {
  return (
    key[0] === "admin" &&
    (key[1] === "audit-entries" || key[1] === "audit-entry-types")
  );
}

function auditLogShowsDenial(client: QueryClient): boolean {
  const denial = client
    .getQueryCache()
    .find({ queryKey: auditAccessDeniedKey });
  return denial?.state.data != null && denial.getObserversCount() > 0;
}

export function handleAuditQueryError(
  client: QueryClient,
  error: unknown,
  key: readonly unknown[],
): void {
  if (!isAuditRead(key) || !isProblem(error) || error.status !== 403) return;
  if (handledAuditDenials.has(error)) return;
  handledAuditDenials.add(error);
  const userId = client.getQueryData(meQuery.queryKey)?.id;
  const previous = client.getQueryData<{ userId: string | undefined }>(
    auditAccessDeniedKey,
  );
  const alreadyDenied = previous != null && previous.userId === userId;
  client.setQueryData(auditAccessDeniedKey, { userId });
  client.removeQueries({ queryKey: ["admin", "audit-entries"] });
  if (!alreadyDenied && !errorsThatReadTheRole.has(error))
    void client.invalidateQueries({ queryKey: meQuery.queryKey });
}

export function refreshRoleWhenForbidden(
  client: QueryClient,
  error: unknown,
  readKey?: readonly unknown[],
): void {
  const me = client.getQueryData(meQuery.queryKey);
  const lostRole = isProblem(error, "forbidden")
    ? me?.role === "admin"
    : isProblem(error, "workspace-owner-required") &&
      me?.workspaceRole === "owner";
  if (!lostRole) return;
  if (
    readKey !== undefined &&
    (hashKey(readKey) === hashKey(meQuery.queryKey) ||
      isAuditRead(readKey) ||
      auditLogShowsDenial(client))
  )
    return;
  errorsThatReadTheRole.add(error as object);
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
        isAuditRead(query.queryKey) && query.state.status === "error",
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
