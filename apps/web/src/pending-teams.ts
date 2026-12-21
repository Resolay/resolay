import type { ProjectId, User } from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";

type Pending = { userId: User["id"] };
const pendingByClient = new WeakMap<QueryClient, Map<ProjectId, Pending>>();

function pendingFor(client: QueryClient) {
  let pending = pendingByClient.get(client);
  if (pending !== undefined) return pending;
  pending = new Map();
  pendingByClient.set(client, pending);
  const records = pending;
  client.getQueryCache().subscribe((event) => {
    if (event.query.queryKey.length !== 1 || event.query.queryKey[0] !== "me")
      return;
    const user = client.getQueryData<User>(["me"]);
    for (const [id, record] of records) {
      if (record.userId !== user?.id) records.delete(id);
    }
  });
  return pending;
}

export function recordCreatedTeam(client: QueryClient, id: ProjectId) {
  const user = client.getQueryData<User>(["me"]);
  if (user !== undefined) pendingFor(client).set(id, { userId: user.id });
}

export function pendingTeams(client: QueryClient) {
  const user = client.getQueryData<User>(["me"]);
  return new Map(
    [...pendingFor(client)].filter(([, record]) => record.userId === user?.id),
  );
}

export function retirePendingTeams(
  client: QueryClient,
  snapshot: Map<ProjectId, Pending>,
) {
  const pending = pendingFor(client);
  for (const [id, record] of snapshot) {
    if (pending.get(id) === record) pending.delete(id);
  }
}
