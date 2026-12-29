import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, ActorSummary, WorkspaceRoleWithOwner } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  sessionOnly,
  sessionOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { StatusId } from "./status-id.ts";

export const ProjectId = brandedId("ProjectId");
export type ProjectId = z.infer<typeof ProjectId>;

export const projectKeyPattern = /^[A-Z][A-Z0-9]{1,9}$/;

export const ProjectKey = z
  .string()
  .regex(projectKeyPattern, {
    error: "Use 2 to 10 uppercase letters or digits, starting with a letter.",
  })
  .brand<"ProjectKey">()
  .openapi("ProjectKey", { example: "ENG" });
export type ProjectKey = z.infer<typeof ProjectKey>;

export function suggestTeamKey(name: string): ProjectKey | null {
  const prefix = name
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]/g, "")
    .slice(0, 3);
  return ProjectKey.safeParse(prefix).data ?? null;
}

export const ProjectRole = z.enum(["admin", "member"]).openapi("ProjectRole");
export type ProjectRole = z.infer<typeof ProjectRole>;

export const colorPattern = /^#[0-9a-f]{6}$/;

export const Color = z
  .string()
  .regex(colorPattern, { error: "Use a lowercase hex color such as #5e6ad2." })
  .openapi("Color", { example: "#5e6ad2" });

export const ProjectName = z.string().trim().min(1).max(100);

export const teamDescriptionLimit = 255;

export const TeamDescription = z.string().nullable().optional();

const teamDescriptionInput = z
  .string()
  .trim()
  .max(teamDescriptionLimit)
  .regex(/^[^\r\n\u0085\u2028\u2029]*$/, { error: "Use a single paragraph." })
  .nullable()
  .transform((text) => text || null)
  .openapi({
    description: "One paragraph of plain text. Blank or null clears it.",
  });

export const AgentGuidance = z.string().max(20_000).openapi({
  description: "Markdown that agents read before working in this project.",
});

export const TeamVisibility = z
  .enum(["public", "private"])
  .openapi("TeamVisibility", {
    description:
      "Everyone in the workspace can open a `public` team and work in it. Only its members and workspace owners can open a `private` team.",
  });
export type TeamVisibility = z.infer<typeof TeamVisibility>;

const statusOrNull = z.union([StatusId, z.null()]);

export const PullRequestStatuses = z
  .object({
    draft: statusOrNull,
    opened: statusOrNull,
    review: statusOrNull,
    merged: statusOrNull,
  })
  .openapi("PullRequestStatuses", {
    description:
      "The status that a task gets when its linked pull requests reach each stage. Null changes nothing after a merge, and uses the stage before it otherwise.",
  });
export type PullRequestStatuses = z.infer<typeof PullRequestStatuses>;
export type PullRequestStage = keyof PullRequestStatuses;

const mergedDefaultOnly = z.boolean().openapi({
  description:
    "Apply the Merged status only when every closing pull request merged into its repository's default branch. Off by default.",
});

const projectFields = {
  mergedDefaultOnly: mergedDefaultOnly.optional(),
  id: ProjectId,
  key: ProjectKey,
  name: z.string(),
  description: TeamDescription,
  agentGuidance: z.string().nullable(),
  createdAt: z.iso.datetime(),
};

export const ProjectSnapshot = z
  .object({
    ...projectFields,
    visibility: TeamVisibility.optional().openapi({
      description:
        "Absent from an event that was stored before teams had a visibility.",
    }),
  })
  .openapi("ProjectSnapshot", {
    description: "A project as events carry it, without a caller's role.",
  });
export type ProjectSnapshot = z.infer<typeof ProjectSnapshot>;

export const Project = z
  .object({
    ...projectFields,
    visibility: TeamVisibility,
    myRole: z.nullable(ProjectRole).openapi({
      description:
        "The caller's role in the project. Null when the caller has not joined it.",
    }),
    pullRequestStatuses: PullRequestStatuses.optional(),
  })
  .openapi("Project");
export type Project = z.infer<typeof Project>;

export const Team = Project;
export type Team = Project;
export const TeamId = ProjectId;
export type TeamId = ProjectId;
export const TeamKey = ProjectKey;
export type TeamKey = ProjectKey;

export const JoinableTeam = z
  .object({
    id: ProjectId,
    key: ProjectKey,
    name: z.string(),
    description: TeamDescription,
    visibility: TeamVisibility,
  })
  .openapi("JoinableTeam");
export type JoinableTeam = z.infer<typeof JoinableTeam>;

export const CreateProject = z
  .object({
    key: ProjectKey,
    name: ProjectName,
    description: teamDescriptionInput.optional(),
    agentGuidance: AgentGuidance.nullable().default(null),
    visibility: TeamVisibility.default("private").openapi({
      description: "The project is private when this is absent.",
    }),
  })
  .openapi("CreateProject");
export type CreateProject = z.infer<typeof CreateProject>;

export const UpdateProject = z
  .strictObject({
    key: ProjectKey.openapi({
      description:
        "A new key. Every task identifier of the project changes to it, such as NEW-12, and every earlier identifier keeps resolving to the same task. A key stays reserved for the project that used it, so the project can switch back to one of its earlier keys, and no other project can take it.",
    }),
    name: ProjectName,
    description: teamDescriptionInput,
    agentGuidance: AgentGuidance.nullable(),
    pullRequestStatuses: PullRequestStatuses.partial(),
    mergedDefaultOnly,
    visibility: TeamVisibility.openapi({
      description:
        "Send it without any other field. `public` shows every task, comment and history entry of the project, older ones included, to everyone in the workspace. `private` ends the access of everyone who has not joined, except workspace owners, and returns the tasks delegated to people who have not joined to their assignees.",
    }),
  })
  .partial()
  .refine(
    ({ visibility, ...others }) =>
      visibility === undefined || Object.keys(others).length === 0,
    {
      error: "Send the visibility without any other field.",
      path: ["visibility"],
    },
  )
  .openapi("UpdateProject");
export type UpdateProject = z.infer<typeof UpdateProject>;

export const ProjectMember = z
  .object({ actor: ActorSummary, role: ProjectRole })
  .openapi("ProjectMember");
export type ProjectMember = z.infer<typeof ProjectMember>;

export const ListedProjectMember = ProjectMember.extend({
  workspaceRole: z.union([WorkspaceRoleWithOwner, z.null()]).openapi({
    description: "Null for an agent.",
  }),
}).openapi("ListedProjectMember");
export type ListedProjectMember = z.infer<typeof ListedProjectMember>;

export const SetProjectMember = z
  .object({ role: ProjectRole })
  .openapi("SetProjectMember");
export type SetProjectMember = z.infer<typeof SetProjectMember>;

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

export const projectParams = z.object({
  key: ProjectKey.openapi({
    description:
      "The project's key, or any key it used before. Responses carry the current key.",
  }),
});
const memberParams = projectParams.extend({ actorId: ActorId });

export const projectNotFoundResponse = problemResponse(
  "No such project is visible to the caller.",
);

export const settingsForbiddenResponse = problemResponse(
  "The caller is a member but not an admin of the project, is not a workspace admin with the `admin` scope, lacks the `tasks:write` scope, or the origin does not match.",
);

const keyTaken = problemResponse(
  "`project-key-taken`: another project uses this key now or used it before.",
);

export const listProjectsRoute = createRoute({
  method: "get",
  path: "/api/v1/projects",
  operationId: "listProjects",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description:
        "The projects the caller reads: the ones it has joined, and the public ones in a browser session or with a key that has the `admin` scope. A person who has not joined a public project works on its tasks but does not manage the project. Only a workspace owner sees every project, with a key only when it has the `admin` scope.",
      ...json(page(Project)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
  },
});

export const createProjectRoute = createRoute({
  method: "post",
  path: "/api/v1/projects",
  operationId: "createProject",
  security: authenticated,
  request: { body: { required: true, ...json(CreateProject) } },
  responses: {
    201: {
      description:
        "The project, with the default statuses. The caller is its first project admin.",
      ...json(Project),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller is an agent, the credentials lack the `tasks:write` scope, or the origin does not match. `team-creation-restricted`: the workspace setting `teamCreation` is `admins`, and the caller is not a workspace admin or uses a token without the `admin` scope.",
    ),
    409: keyTaken,
  },
});

export const getProjectRoute = createRoute({
  method: "get",
  path: "/api/v1/projects/{key}",
  operationId: "getProject",
  security: authenticated,
  request: { params: projectParams },
  responses: {
    200: { description: "The project.", ...json(Project) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: projectNotFoundResponse,
  },
});

export const updateProjectRoute = createRoute({
  method: "patch",
  path: "/api/v1/projects/{key}",
  operationId: "updateProject",
  security: authenticated,
  request: {
    params: projectParams,
    body: { required: true, ...json(UpdateProject) },
  },
  responses: {
    200: { description: "The updated project.", ...json(Project) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      `${settingsForbiddenResponse.description} An agent and an MCP client cannot change the visibility.`,
    ),
    404: projectNotFoundResponse,
    409: keyTaken,
    422: problemResponse(
      "`status-not-in-project`: `pullRequestStatuses` names a status of another project.",
    ),
  },
});

export const listProjectMembersRoute = createRoute({
  method: "get",
  path: "/api/v1/projects/{key}/members",
  operationId: "listProjectMembers",
  security: authenticated,
  request: { params: projectParams, query: PageQuery },
  responses: {
    200: {
      description: "The project's members, humans and agents alike.",
      ...json(page(ListedProjectMember)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: projectNotFoundResponse,
  },
});

export const setProjectMemberRoute = createRoute({
  method: "put",
  path: "/api/v1/projects/{key}/members/{actorId}",
  operationId: "setProjectMember",
  security: authenticated,
  request: {
    params: memberParams,
    body: { required: true, ...json(SetProjectMember) },
  },
  responses: {
    200: {
      description: "The member, whose role is now the requested one.",
      ...json(ProjectMember),
    },
    201: {
      description: "The actor joined the project.",
      ...json(ProjectMember),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: settingsForbiddenResponse,
    404: projectNotFoundResponse,
    422: problemResponse(
      "The actor does not exist, is deactivated, or is the system actor.",
    ),
  },
});

export const removeProjectMemberRoute = createRoute({
  method: "delete",
  path: "/api/v1/projects/{key}/members/{actorId}",
  operationId: "removeProjectMember",
  security: authenticated,
  request: { params: memberParams },
  responses: {
    204: {
      description: "The actor left the team. Any member may remove themself.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: settingsForbiddenResponse,
    404: problemResponse(
      "No such project is visible to the caller, or the actor is not a member.",
    ),
  },
});

export const listJoinableTeamsRoute = createRoute({
  method: "get",
  path: "/api/v1/joinable-teams",
  operationId: "listJoinableTeams",
  security: sessionOnly,
  request: { query: PageQuery },
  responses: {
    200: {
      description:
        "The teams the caller has not joined and may join: a public team for everyone, a private team for a workspace admin.",
      ...json(page(JoinableTeam)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
  },
});

export const joinProjectRoute = createRoute({
  method: "post",
  path: "/api/v1/projects/{key}/join",
  operationId: "joinProject",
  security: sessionOnly,
  request: { params: projectParams },
  responses: {
    204: {
      description:
        "The caller is a member of the project. A caller who joins gets the role `member`, and one who had joined keeps their role.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
    404: problemResponse(
      "No such project exists, or the caller has not joined it and may not join it.",
    ),
  },
});
