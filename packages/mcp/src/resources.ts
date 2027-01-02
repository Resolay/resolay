import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  getViewRoute,
  getWorkspaceViewRoute,
  listOutcomesRoute,
  listTeamsRoute,
  listViewsRoute,
  listWorkspaceViewsRoute,
  requiredWorkPagesNotice,
  ViewId,
  visibleWorkNotice,
} from "@resolay/schema";
import { type Client, isProblem, ProblemError } from "@resolay/sdk";
import { z } from "zod";

const mimeType = "application/json";
const resourceNotFound = -32002;
const formerTeamArgument = "project";
const variable = /\{(\w+)(?:=(\w+))?\}/g;
const requiredWork = `The first 200 required tasks. ${visibleWorkNotice} ${requiredWorkPagesNotice}`;

export type Reads = Map<
  string,
  {
    input?: z.ZodObject | undefined;
    run: (args: never, signal: AbortSignal) => Promise<object | undefined>;
  }
>;

type ListOptions = {
  query: { cursor?: string };
  signal: AbortSignal;
  onUnreadable: () => void;
};

type Source = {
  kind: string;
  label: string;
  list: (options: ListOptions) => Promise<{
    data: { id: string; name: string }[];
    nextCursor: string | null;
  }>;
};

export const resourceTemplates: [
  path: string,
  read: string,
  name: string,
  description?: string,
][] = [
  ["views/{id}", "view", "Team view"],
  ["workspace-views/{id}", "workspace_view", "Workspace view"],
  ["outcomes/{id}", "get_outcome", "Project"],
  ["teams/{key=query}", "get_team", "Team"],
  [
    "outcomes/{id=outcomeId}/initiatives",
    "list_initiatives",
    "Initiatives of a Project",
    "The first 200 initiatives of a home project, newest first. Withdrawn ones are left out.",
  ],
  [
    "initiatives/{id}",
    "get_initiative",
    "Initiative",
    "The name, goal, owner and target date of an initiative.",
  ],
  [
    "initiatives/{id=initiativeId}/tasks",
    "list_initiative_tasks",
    "Tasks of an initiative",
    requiredWork,
  ],
  [
    "initiatives/{id=initiativeId}/outcomes",
    "list_initiative_outcomes",
    "Projects of an initiative",
    "The first 200 projects linked to an initiative that you can open, newest first.",
  ],
  [
    "outcomes/{id=outcomeId}/milestones",
    "list_milestones",
    "Milestones of a Project",
    "The first 200 milestones of a project, newest first.",
  ],
  [
    "milestones/{id}",
    "get_milestone",
    "Milestone",
    "The name and target date of a milestone.",
  ],
  [
    "milestones/{id=milestoneId}/tasks",
    "list_milestone_tasks",
    "Tasks of a milestone",
    requiredWork,
  ],
  [
    "outcomes/{id=outcomeId}/commitments",
    "list_commitments",
    "Commitments of a Project",
    "The first 200 commitments of a project, newest first, open and settled.",
  ],
  ["tasks", "list_tasks", "Tasks"],
  ["tasks/{id}", "get_task", "Task"],
  ["tasks/{id=taskId}/comments", "list_comments", "Comments of a task"],
  ["teams", "list_teams", "Teams"],
  ["teams/{key=team}/templates", "list_templates", "Task templates of a team"],
  [
    "teams/{key=team}/statuses",
    "list_task_statuses",
    "Task statuses of a team",
  ],
  ["teams/{key=team}/statuses/{statusId}", "get_task_status", "Task status"],
  ["outcomes", "list_outcomes", "Projects"],
  [
    "outcomes/{id=outcomeId}/updates",
    "list_outcome_updates",
    "Updates of a Project",
  ],
  [
    "outcomes/{id=outcomeId}/commitments/{commitmentId}",
    "get_commitment",
    "Commitment of a Project",
  ],
  [
    "initiatives/{id=initiativeId}/tasks/{taskId}",
    "get_initiative_task",
    "Task of an initiative",
  ],
  [
    "initiatives/{id=initiativeId}/outcomes/{outcomeId}",
    "get_initiative_outcome",
    "Project of an initiative",
  ],
  [
    "milestones/{id=milestoneId}/tasks/{taskId}",
    "get_milestone_task",
    "Task of a milestone",
  ],
  ["views", "list_views", "Views"],
  ["labels", "list_task_labels", "Task labels"],
  ["users", "list_users", "People and agents"],
  ["users/{id=query}", "get_user", "Person or agent"],
  ["workspace", "get_workspace", "Workspace"],
];

function sourcesOf(client: Client): Source[] {
  return [
    {
      kind: "views",
      label: "Team view",
      list: (options) => client.request(listViewsRoute, options),
    },
    {
      kind: "workspace-views",
      label: "Workspace view",
      list: (options) => client.request(listWorkspaceViewsRoute, options),
    },
    {
      kind: "outcomes",
      label: "Project",
      list: (options) => client.request(listOutcomesRoute, options),
    },
    {
      kind: "teams",
      label: "Team",
      list: async (options) => {
        const page = await client.request(listTeamsRoute, options);
        const data = page.data.map(({ key, name }) => ({ id: key, name }));
        return { ...page, data };
      },
    },
  ];
}

function viewReads(client: Client): Reads {
  const input = z.object({ id: ViewId });
  type Args = z.output<typeof input>;
  return new Map([
    [
      "view",
      {
        input,
        run: ({ id }: Args, signal) =>
          client.request(getViewRoute, { params: { id }, signal }),
      },
    ],
    [
      "workspace_view",
      {
        input,
        run: ({ id }: Args, signal) =>
          client.request(getWorkspaceViewRoute, { params: { id }, signal }),
      },
    ],
  ]);
}

function templatesOf(reads: Reads) {
  return resourceTemplates.map(([path, read, name, about]) => {
    const found = reads.get(read);
    if (!found) throw new Error(`Nothing reads resolay://${path}.`);
    const args = Array.from(
      path.matchAll(variable),
      ([, shown, argument = shown]) => argument as string,
    );
    const filters = Object.keys(found.input?.shape ?? {}).filter(
      (key) => key !== formerTeamArgument && !args.includes(key),
    );
    const description = [
      about,
      filters.length && `Optional query: ${filters.join(", ")}.`,
      filters.includes("cursor") && "Go on with the nextCursor of the answer.",
    ]
      .filter(Boolean)
      .join(" ");
    return {
      ...found,
      name,
      description,
      args,
      filters,
      uriTemplate: `resolay://${path.replace(/=\w+/g, "")}`,
      pattern: new RegExp(`^resolay://${path.replace(variable, "([^/#]+)")}$`),
    };
  });
}

const refused = (message: string) =>
  new McpError(ErrorCode.InvalidParams, message);
const unknownCursor = () => refused("Unknown cursor.");
const notFound = () => new McpError(resourceNotFound, "Resource not found");

function refusalOf(error: unknown): unknown {
  if (!(error instanceof ProblemError)) return error;
  const code =
    error.slug === "validation"
      ? ErrorCode.InvalidParams
      : ErrorCode.InternalError;
  return new McpError(code, error.message, error.problem);
}

function typedValue(field: z.ZodType, text: string): unknown {
  if (field.safeParse(text).success) return text;
  const flag = text === "true";
  if ((flag || text === "false") && field.safeParse(flag).data === flag)
    return flag;
  const several = text.split(",");
  return field.safeParse(several).success ? several : text;
}

function argumentsOf(
  { input, args, filters }: ReturnType<typeof templatesOf>[number],
  values: string[],
  search: string,
): unknown {
  const query = new URLSearchParams(search.replaceAll("+", "%2B"));
  const given: Record<string, unknown> = {
    ...(input?.shape.limit && { limit: 200 }),
  };
  for (const [name, text] of query) {
    if (!input || !filters.includes(name)) {
      const accepted = filters.length
        ? `Accepted: ${filters.join(", ")}.`
        : "This resource takes no query.";
      throw refused(`Unknown query name ${name}. ${accepted}`);
    }
    if (query.getAll(name).length > 1) throw refused(`Give ${name} once.`);
    given[name] = typedValue(input.shape[name], text);
  }
  args.forEach((name, at) => {
    given[name] = values[at];
  });
  const parsed = input?.safeParse(given);
  if (!parsed) return given;
  if (parsed.success) return parsed.data;
  if (parsed.error.issues.some(({ path }) => args.includes(String(path[0]))))
    throw notFound();
  throw refused(z.prettifyError(parsed.error));
}

export function registerResources(
  { server }: McpServer,
  client: Client,
  signal: AbortSignal,
  reads: Reads,
): void {
  const sources = sourcesOf(client);
  const readable = templatesOf(new Map([...reads, ...viewReads(client)]));
  server.registerCapabilities({ resources: {} });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, (request) => {
    if (request.params?.cursor !== undefined) throw unknownCursor();
    return {
      resourceTemplates: readable.map(({ name, description, uriTemplate }) => ({
        name,
        ...(description && { description }),
        uriTemplate,
        mimeType,
      })),
    };
  });

  server.setRequestHandler(
    ListResourcesRequestSchema,
    async ({ params: { cursor = "views." } = {} }, call) => {
      const [, kind, after] = /^([a-z-]+)\.(.*)$/.exec(cursor) ?? [];
      const index = sources.findIndex((source) => source.kind === kind);
      const source = sources[index];
      if (!source) throw unknownCursor();
      let unreadableCount = 0;
      const page = await source
        .list({
          query: after ? { cursor: after } : {},
          signal: AbortSignal.any([signal, call.signal]),
          onUnreadable: () => {
            unreadableCount += 1;
          },
        })
        .catch((error) => {
          throw isProblem(error, "validation")
            ? unknownCursor()
            : refusalOf(error);
        });
      const next = page.nextCursor === null ? sources[index + 1] : source;
      return {
        resources: page.data.map(({ id, name }) => ({
          uri: `resolay://${source.kind}/${id}`,
          name,
          description: source.label,
          mimeType,
        })),
        ...(next && { nextCursor: `${next.kind}.${page.nextCursor ?? ""}` }),
        ...(unreadableCount && {
          _meta: { "resolay/unreadableCount": unreadableCount },
        }),
      };
    },
  );

  server.setRequestHandler(
    ReadResourceRequestSchema,
    async ({ params: { uri } }, call) => {
      const [, path = "", search = ""] = /^([^?]*)\??(.*)$/s.exec(uri) ?? [];
      const template = readable.find(({ pattern }) => pattern.test(path));
      if (!template) throw notFound();
      const values = template.pattern.exec(path)?.slice(1) ?? [];
      const args = argumentsOf(template, values, search) as never;
      const body = await template
        .run(args, AbortSignal.any([signal, call.signal]))
        .catch((error) => {
          throw isProblem(error, "not-found") ? notFound() : refusalOf(error);
        });
      if (body === undefined) throw notFound();
      return { contents: [{ uri, mimeType, text: JSON.stringify(body) }] };
    },
  );
}
