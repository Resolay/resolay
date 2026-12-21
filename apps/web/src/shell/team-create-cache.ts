import { listProjectsRoute, type Project } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import { apiFetch, meQuery, projectsQuery } from "../api.ts";
import { savedAnswerReasonOf } from "../offline.ts";
import {
  pendingTeams,
  recordCreatedTeam,
  retirePendingTeams,
} from "../pending-teams.ts";

const currentTeams = createClient({
  fetch: async (input, init) => {
    const response = await apiFetch(input, init);
    if (savedAnswerReasonOf(response) !== null)
      throw new Error("Saved team list");
    return response;
  },
});

export function loadCurrentTeams(signal?: AbortSignal) {
  return currentTeams.requestAll(listProjectsRoute, {
    query: { limit: 200 },
    ...(signal ? { signal } : {}),
  });
}

export function teamCreateSession(queryClient: QueryClient) {
  const user = queryClient.getQueryData(meQuery.queryKey);
  const query = queryClient
    .getQueryCache()
    .find({ queryKey: meQuery.queryKey, exact: true });
  return () =>
    user !== undefined &&
    queryClient.getQueryData(meQuery.queryKey)?.id === user.id &&
    queryClient
      .getQueryCache()
      .find({ queryKey: meQuery.queryKey, exact: true }) === query;
}

export function showCreatedTeam(
  queryClient: QueryClient,
  team: Project,
  sessionIsCurrent: () => boolean,
  onCreated: () => void,
  refresh = loadCurrentTeams,
) {
  if (!sessionIsCurrent()) return;
  recordCreatedTeam(queryClient, team.id);
  void queryClient.cancelQueries({
    queryKey: projectsQuery.queryKey,
    exact: true,
  });
  queryClient.setQueryData(projectsQuery.queryKey, (teams) =>
    teams?.some((existing) => existing.id === team.id)
      ? teams
      : [...(teams ?? []), team],
  );
  onCreated();
  void queryClient
    .fetchQuery({
      queryKey: projectsQuery.queryKey,
      queryFn: async ({ signal }) => {
        const pending = pendingTeams(queryClient);
        const teams = await refresh(signal);
        if (!sessionIsCurrent()) throw new Error("Session changed");
        retirePendingTeams(queryClient, pending);
        return teams;
      },
      staleTime: 0,
      retry: false,
    })
    .catch(() => {});
}
