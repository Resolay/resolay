import {
  getInviteRoute,
  getTaskRoute,
  instanceRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTasksRoute,
  meRoute,
  type ProjectKey,
  type User,
} from "@resolay/schema";
import { createClient, isProblem, ProblemError } from "@resolay/sdk";
import { type QueryClient, queryOptions } from "@tanstack/react-query";

export const api = createClient();

export const instanceQuery = queryOptions({
  queryKey: ["instance"],
  queryFn: ({ signal }) => api.request(instanceRoute, { signal }),
});

export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: ({ signal }) => api.request(meRoute, { signal }),
});

export const projectsQuery = queryOptions({
  queryKey: ["projects"],
  queryFn: ({ signal }) =>
    api.requestAll(listProjectsRoute, { query: { limit: 200 }, signal }),
});

export function statusesQuery(key: ProjectKey) {
  return queryOptions({
    queryKey: ["projects", key, "statuses"],
    queryFn: async ({ signal }) =>
      (await api.request(listStatusesRoute, { params: { key }, signal })).data,
  });
}

export const onMeQuery = queryOptions({
  queryKey: ["tasks", "on-me"],
  queryFn: ({ signal }) =>
    api.requestAll(listTasksRoute, {
      query: { holder: "me", open: "true", sort: "priority", limit: 200 },
      signal,
    }),
});

export function taskQuery(identifier: string) {
  return queryOptions({
    queryKey: ["tasks", identifier],
    queryFn: ({ signal }) =>
      api.request(getTaskRoute, { params: { ref: identifier }, signal }),
  });
}

export function inviteQuery(token: string) {
  return queryOptions({
    queryKey: ["invite-tokens", token],
    queryFn: ({ signal }) =>
      api.request(getInviteRoute, { params: { token }, signal }),
  });
}

export async function signedInUser(
  queryClient: QueryClient,
): Promise<User | null> {
  try {
    return await queryClient.ensureQueryData(meQuery);
  } catch (error) {
    if (isProblem(error, "unauthenticated")) return null;
    throw error;
  }
}

export function startSession(queryClient: QueryClient, user: User): void {
  queryClient.clear();
  queryClient.setQueryData(meQuery.queryKey, user);
}

export function shouldRetry(failureCount: number, error: unknown): boolean {
  const clientError = error instanceof ProblemError && error.status < 500;
  return !clientError && failureCount < 2;
}
