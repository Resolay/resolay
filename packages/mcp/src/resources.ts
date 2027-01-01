import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  getOutcomeRoute,
  getTeamRoute,
  getViewRoute,
  getWorkspaceViewRoute,
  listOutcomesRoute,
  listTeamsRoute,
  listViewsRoute,
  listWorkspaceViewsRoute,
  OutcomeId,
  TeamKey,
  ViewId,
} from "@resolay/schema";
import { type Client, isProblem, ProblemError } from "@resolay/sdk";

const mimeType = "application/json";
const resourceNotFound = -32002;

type ListOptions = {
  query: { cursor?: string };
  signal: AbortSignal;
  onUnreadable: () => void;
};

type Source = {
  kind: string;
  label: string;
  variable?: "key";
  id: typeof ViewId | typeof OutcomeId | typeof TeamKey;
  list: (options: ListOptions) => Promise<{
    data: { id: string; name: string }[];
    nextCursor: string | null;
  }>;
  read: (id: string, signal: AbortSignal) => Promise<object>;
};

function sourcesOf(client: Client): Source[] {
  return [
    {
      kind: "views",
      label: "Team view",
      id: ViewId,
      list: (options) => client.request(listViewsRoute, options),
      read: (id, signal) =>
        client.request(getViewRoute, { params: { id }, signal }),
    },
    {
      kind: "workspace-views",
      label: "Workspace view",
      id: ViewId,
      list: (options) => client.request(listWorkspaceViewsRoute, options),
      read: (id, signal) =>
        client.request(getWorkspaceViewRoute, { params: { id }, signal }),
    },
    {
      kind: "outcomes",
      label: "Project",
      id: OutcomeId,
      list: (options) => client.request(listOutcomesRoute, options),
      read: (id, signal) =>
        client.request(getOutcomeRoute, { params: { id }, query: {}, signal }),
    },
    {
      kind: "teams",
      label: "Team",
      variable: "key",
      id: TeamKey,
      list: async (options) => {
        const page = await client.request(listTeamsRoute, options);
        const data = page.data.map(({ key, name }) => ({ id: key, name }));
        return { ...page, data };
      },
      read: (key, signal) =>
        client.request(getTeamRoute, { params: { key }, signal }),
    },
  ];
}

const unknownCursor = () =>
  new McpError(ErrorCode.InvalidParams, "Unknown cursor.");
const notFound = () => new McpError(resourceNotFound, "Resource not found");

function refusalOf(error: unknown): unknown {
  return error instanceof ProblemError
    ? new McpError(ErrorCode.InternalError, error.message, error.problem)
    : error;
}

export function registerResources(
  { server }: McpServer,
  client: Client,
  signal: AbortSignal,
): void {
  const sources = sourcesOf(client);
  server.registerCapabilities({ resources: {} });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, (request) => {
    if (request.params?.cursor !== undefined) throw unknownCursor();
    return {
      resourceTemplates: sources.map(({ kind, label, variable = "id" }) => ({
        name: label,
        uriTemplate: `resolay://${kind}/{${variable}}`,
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
      const [, kind, name] = /^resolay:\/\/([a-z-]+)\/([^/]+)$/.exec(uri) ?? [];
      const source = sources.find((candidate) => candidate.kind === kind);
      const id = source?.id.safeParse(name).data;
      if (!source || !id) throw notFound();
      const body = await source
        .read(id, AbortSignal.any([signal, call.signal]))
        .catch((error) => {
          throw isProblem(error, "not-found") ? notFound() : refusalOf(error);
        });
      return { contents: [{ uri, mimeType, text: JSON.stringify(body) }] };
    },
  );
}
