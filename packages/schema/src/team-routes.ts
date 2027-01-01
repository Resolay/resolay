import { createRoute, type RouteConfig } from "@hono/zod-openapi";
import {
  createProjectChatIntegrationRoute,
  listProjectChatIntegrationsRoute,
} from "./chat-integrations.ts";
import {
  createProjectRoute,
  getProjectRoute,
  joinProjectRoute,
  listProjectMembersRoute,
  listProjectsRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  updateProjectRoute,
} from "./projects.ts";
import { createStatusRoute, listStatusesRoute } from "./statuses.ts";

const teamOperationIds = {
  listProjects: "listTeams",
  createProject: "createTeam",
  getProject: "getTeam",
  updateProject: "updateTeam",
  listProjectMembers: "listTeamMembers",
  setProjectMember: "setTeamMember",
  removeProjectMember: "removeTeamMember",
  joinProject: "joinTeam",
  listStatuses: "listTeamStatuses",
  createStatus: "createTeamStatus",
  listProjectChatIntegrations: "listTeamChatIntegrations",
  createProjectChatIntegration: "createTeamChatIntegration",
} as const;

type ProjectPath = `/api/v1/projects${"" | `/${string}`}`;
type TeamPath<Path extends ProjectPath> =
  Path extends `/api/v1/projects${infer Suffix}`
    ? `/api/v1/teams${Suffix}`
    : never;

function teamTwin<
  const Route extends Pick<RouteConfig, "method" | "responses"> & {
    path: ProjectPath;
    operationId: string;
  },
>({ path, operationId, ...route }: Route) {
  const twinId: string =
    teamOperationIds[operationId as keyof typeof teamOperationIds];
  if (twinId === undefined)
    throw new Error(`Missing Team operation for ${operationId}`);
  return createRoute({
    ...route,
    path: path.replace("/api/v1/projects", "/api/v1/teams") as TeamPath<
      Route["path"]
    >,
    operationId: twinId,
  });
}

export const listTeamsRoute = teamTwin(listProjectsRoute);
export const createTeamRoute = teamTwin(createProjectRoute);
export const getTeamRoute = teamTwin(getProjectRoute);
export const updateTeamRoute = teamTwin(updateProjectRoute);
export const listTeamMembersRoute = teamTwin(listProjectMembersRoute);
export const setTeamMemberRoute = teamTwin(setProjectMemberRoute);
export const removeTeamMemberRoute = teamTwin(removeProjectMemberRoute);
export const joinTeamRoute = teamTwin(joinProjectRoute);
export const listTeamStatusesRoute = teamTwin(listStatusesRoute);
export const createTeamStatusRoute = teamTwin(createStatusRoute);
export const listTeamChatIntegrationsRoute = teamTwin(
  listProjectChatIntegrationsRoute,
);
export const createTeamChatIntegrationRoute = teamTwin(
  createProjectChatIntegrationRoute,
);
