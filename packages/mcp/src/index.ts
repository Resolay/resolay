import { readFileSync } from "node:fs";
import {
  McpServer,
  type ToolCallback,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  ActivityTasksQuery,
  ActorId,
  BooleanQuery,
  CreateComment,
  CreateLabel,
  CreateLabelRequest,
  CreateOutcome,
  CreateOutcomeUpdate,
  CreateTask,
  CreateTaskRequest,
  createCommentRoute,
  createLabelRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createTaskRoute,
  deleteCommentRoute,
  EditOutcomeUpdate,
  type Event,
  editOutcomeUpdateRoute,
  getActorRoute,
  getOutcomeRoute,
  getProjectRoute,
  getTaskRoute,
  getTeamRoute,
  getWorkspaceRoute,
  IdempotencyKey,
  LabelScopeInput,
  type ListedTask,
  listActivityTasksRoute,
  listActorsRoute,
  listCommentsRoute,
  listEventsRoute,
  listLabelsRoute,
  listNotificationsRoute,
  listOutcomesRoute,
  listOutcomeUpdatesRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTasksRoute,
  listTeamsRoute,
  listTemplatesRoute,
  listViewsRoute,
  meRoute,
  OutcomeListQuery,
  OutcomeState,
  problemType,
  reopenCommentRoute,
  resolveCommentRoute,
  type Scope,
  StatusId,
  TaskListInput,
  teamAlias,
  UpdateComment,
  UpdateLabel,
  UpdateNotification,
  UpdateOutcome,
  UpdateTask,
  UpdateTaskRequest,
  updateCommentRoute,
  updateLabelRoute,
  updateNotificationRoute,
  updateOutcomeRoute,
  updateTaskRoute,
  withGraphTeamIds,
  withTeamId,
} from "@resolay/schema";
import type { ContractRoute, RequestOptions } from "@resolay/sdk";
import { type Client, ProblemError } from "@resolay/sdk";
import { z } from "zod";
import {
  scopesOfTaskUpdates,
  TaskUpdates,
  updateTasks,
} from "./update-tasks.ts";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

type Answer = Record<string, unknown> | undefined;

function resultOf(body: Answer): CallToolResult {
  const count = body?.unreadableCount;
  const text = `Could not read ${count} ${count === 1 ? "item" : "items"}.`;
  return body === undefined
    ? { content: [] }
    : {
        content: [
          { type: "text", text: JSON.stringify(body) },
          ...(count ? [{ type: "text" as const, text }] : []),
        ],
        structuredContent: body,
      };
}

function refused(error: unknown): CallToolResult {
  if (!(error instanceof ProblemError)) throw error;
  return { ...resultOf(error.problem), isError: true };
}

async function answer(call: () => Promise<Answer>): Promise<CallToolResult> {
  try {
    return resultOf(await call());
  } catch (error) {
    return refused(error);
  }
}

const strictReadTools = new Set<ToolName>([
  "get_task_report",
  "list_events",
  "list_outcomes",
  "get_outcome",
  "list_outcome_updates",
  "list_templates",
  "list_views",
]);

const humanOnlyTools = new Set<ToolName>([
  "get_notifications",
  "mark_notification",
]);

const eventTypesForMe = "comment.created,task.assigned,task.delegated";
const eventTextLimit = 500;

function boundText(body: string): { text: string; truncated?: true } {
  const chars = [...body];
  if (chars.length <= eventTextLimit) return { text: body };
  return {
    text: `${chars.slice(0, eventTextLimit - 1).join("")}…`,
    truncated: true,
  };
}

function handedTo(
  event: Extract<Event, { type: "task.assigned" | "task.delegated" }>,
  me: ActorId,
): boolean {
  if (event.actor.id === me) return false;
  const { object, change } = event.data;
  const { assigneeId, delegateId } = change.changes;
  if (event.type === "task.assigned" && delegateId?.to) return false;
  const holderBefore =
    (delegateId ? delegateId.from : object.delegateId) ??
    (assigneeId ? assigneeId.from : object.assigneeId);
  return object.holderId === me && holderBefore !== me;
}

function summarizeEvents(events: readonly Event[], me: ActorId) {
  const handoffChanges = new Set<string>();
  const items: Record<string, unknown>[] = [];
  for (const event of events) {
    if (event.type === "task.assigned" || event.type === "task.delegated") {
      if (!handedTo(event, me)) continue;
      handoffChanges.add(event.data.change.id);
      const note = event.data.handoff;
      const text = note ? boundText(note.body) : { text: null };
      items.push({
        seq: event.seq,
        at: event.occurredAt,
        kind: "handoff",
        task: event.taskIdentifier ?? event.data.object.identifier,
        actor: event.actor,
        commentId: note?.id ?? null,
        ...text,
      });
      continue;
    }
    if (event.type !== "comment.created" || event.actor.id === me) continue;
    const mentioned = event.data.mentions.includes(me);
    const comment = event.data.object;
    if (
      comment.type === "handoff" &&
      (!mentioned || handoffChanges.has(comment.changeId))
    ) {
      continue;
    }
    items.push({
      seq: event.seq,
      at: event.occurredAt,
      kind: mentioned ? "mention" : "comment",
      task:
        event.taskIdentifier ??
        event.data.context?.task.identifier ??
        event.taskId,
      actor: event.actor,
      commentId: comment.id,
      ...boundText(comment.body),
    });
  }
  return items;
}

const fieldNotes = new Map(
  Object.entries({
    "A comment ID from list_comments.":
      "save_comment:parentId save_comment:id delete_comment:id",
    "A status ID from list_task_statuses, or pass name.": "get_task_status:id",
    "A status ID from list_task_statuses.": "status statusId",
    "A person or agent ID from list_users.":
      "assigneeId delegateId get_user:query",
    "A person or agent ID from list_users, or me.":
      "assignee delegate holder subscriber creator",
    "A label ID from list_task_labels.": "label",
    "A view ID from list_views.": "view",
    "Label IDs from list_task_labels.": "labelIds",
    "A team ID from list_teams.": "projectId teamId leadTeamId",
    "Team IDs from list_teams.": "teamIds",
    "A task ID, or an identifier such as ENG-42.":
      "get_task:id save_task:id taskId parent parentId ancestor",
    "Task IDs, or identifiers such as ENG-42.":
      "blocks blockedBy removeBlocks removeBlockedBy",
  }).flatMap(([note, keys]) =>
    keys.split(" ").map((key) => [key, note] as const),
  ),
);

const trimName = (name: string) =>
  name.length > 50 ? `${name.slice(0, 50)}…` : name;

type ToolHandler = (
  ...args: unknown[]
) => CallToolResult | Promise<CallToolResult>;

function describeFields(tool: ToolName, schema?: z.ZodObject) {
  if (!schema) return undefined;
  const entries = Object.entries(schema.shape).flatMap(([field, item]) => {
    const typed = item as z.ZodType;
    const note = fieldNotes.get(`${tool}:${field}`) ?? fieldNotes.get(field);
    const existing =
      typed.description ??
      (typed instanceof z.ZodOptional
        ? (typed.unwrap() as z.ZodType).description
        : undefined);
    if (!note || existing?.includes(note)) return [];
    const text = existing ? `${existing} ${note}` : note;
    return [[field, typed.describe(text)] as const];
  });
  return entries.length ? schema.extend(Object.fromEntries(entries)) : schema;
}

function withReadWarning(
  schema: z.ZodObject | undefined,
  handler: ToolHandler,
): ToolCallback<z.ZodObject> {
  const known = schema ? Object.keys(schema.shape) : [];
  return async (args, extra) => {
    const raw = args as Record<string, unknown>;
    const ignored = Object.keys(raw).filter((name) => !known.includes(name));
    const clean = Object.fromEntries(
      known.filter((name) => name in raw).map((name) => [name, raw[name]]),
    );
    const result = await (schema ? handler(clean, extra) : handler(extra));
    if (!ignored.length || result.structuredContent?.status === 404)
      return result;
    const more = ignored.length > 5 ? ` (+${ignored.length - 5} more)` : "";
    const accepted = known.length
      ? `Accepted: ${known.join(", ")}.`
      : "Takes no arguments.";
    const text = `Ignored unknown ${ignored.length === 1 ? "argument" : "arguments"}: ${ignored.slice(0, 5).map(trimName).join(", ")}${more}. ${accepted}`;
    return { ...result, content: [...result.content, { type: "text", text }] };
  };
}

const McpBoolean = z.union([z.boolean(), BooleanQuery]);

const handOverExample = JSON.stringify({
  id: "ENG-41",
  ifMatch: 7,
  statusId: "<ID of In Progress>",
  delegateId: "<ID of the reviewer>",
  handoffNote: "Round 1. The export is built at a12. Check empty files.",
  idempotencyKey: "<new key>",
});

const noMatchingStatus: CallToolResult = {
  content: [{ type: "text", text: "No status of the team matches." }],
  isError: true,
};

function invalid(error: z.ZodError | string): CallToolResult {
  const text = typeof error === "string" ? error : z.prettifyError(error);
  return { content: [{ type: "text", text }], isError: true };
}

function flag(value: boolean | undefined): "true" | "false" | undefined {
  if (value === undefined) return undefined;
  return value ? "true" : "false";
}

const NewComment = CreateComment.extend({
  taskId: createCommentRoute.request.params.shape.ref,
});

const toolScopes = {
  get_task: "read",
  get_task_report: "read",
  list_tasks: "read",
  save_task: "tasks:write",
  update_tasks: "tasks:write",
  list_comments: "read",
  save_comment: "comments:write",
  delete_comment: "comments:write",
  list_events: "read",
  list_projects: "read",
  get_project: "read",
  list_teams: "read",
  get_team: "read",
  list_outcomes: "read",
  get_outcome: "read",
  save_outcome: "tasks:write",
  list_outcome_updates: "read",
  save_outcome_update: "tasks:write",
  list_templates: "read",
  list_views: "read",
  list_task_statuses: "read",
  get_task_status: "read",
  list_task_labels: "read",
  save_task_label: "tasks:write",
  list_users: "read",
  get_user: "read",
  whoami: "read",
  get_workspace: "read",
  get_notifications: "read",
  mark_notification: "tasks:write",
} as const satisfies Record<
  string,
  Extract<Scope, "read" | "tasks:write" | "comments:write">
>;

type ToolName = keyof typeof toolScopes;

const writeToolScopes: ReadonlyMap<string, Scope> = new Map(
  Object.entries(toolScopes).filter(([, scope]) => scope !== "read"),
);

export function writeScopesOf(
  tool: string,
  input: unknown,
  { agent = false }: { agent?: boolean } = {},
): Scope[] {
  if (agent && humanOnlyTools.has(tool as ToolName)) return [];
  if (tool === "update_tasks") return scopesOfTaskUpdates(input);
  const scope = writeToolScopes.get(tool);
  return scope ? [scope] : [];
}

type ToolDefinition<Input extends z.ZodObject | undefined> = {
  description: string;
  inputSchema?: Input;
};

export function createMcpServer(
  client: Client,
  {
    readOnly = false,
    agent = false,
    actor,
    signal = AbortSignal.any([]),
  }: {
    readOnly?: boolean;
    agent?: boolean;
    actor?: { id: ActorId; kind: "human" | "agent" };
    signal?: AbortSignal;
  } = {},
): McpServer {
  const server = new McpServer({ name: "resolay", version });
  const isAgent = agent || actor?.kind === "agent";
  let resolvedActorId: Promise<ActorId> | undefined = actor
    ? Promise.resolve(actor.id)
    : undefined;

  function callerId(): Promise<ActorId> {
    resolvedActorId ??= client.request(meRoute, { signal }).then(
      (me) => me.id,
      (error) => {
        resolvedActorId = undefined;
        throw error;
      },
    );
    return resolvedActorId;
  }

  async function list<R extends ContractRoute>(r: R, opts: RequestOptions<R>) {
    let count = 0;
    const onUnreadable = () => count++;
    const page = await client.request(r, { ...opts, onUnreadable });
    return count ? Object.assign({}, page, { unreadableCount: count }) : page;
  }

  function register<Input extends z.ZodObject | undefined = undefined>(
    name: ToolName,
    definition: ToolDefinition<Input>,
    callback: ToolCallback<Input>,
  ): void {
    if (readOnly && writeToolScopes.has(name)) return;
    if (isAgent && humanOnlyTools.has(name)) return;
    const described = describeFields(name, definition.inputSchema);
    const loose = !writeToolScopes.has(name) && !strictReadTools.has(name);
    const inputSchema = loose
      ? (described?.loose() ?? z.looseObject({}))
      : described;
    const handler = loose
      ? withReadWarning(described, callback as ToolHandler)
      : (callback as ToolCallback<z.ZodObject>);
    server.registerTool(
      name,
      { ...definition, ...(inputSchema && { inputSchema }) },
      handler,
    );
  }

  register(
    "get_task",
    {
      description:
        "Get a task by ID or identifier, including the note of the current hand-over to you when one is active. Pass `include` with any of `relay`, `graph`, `comments`, or `pullRequests` when you need full hand-off history, linked neighbors, discussion comments, or pull requests.",
      inputSchema: z.object({
        id: getTaskRoute.request.params.shape.ref,
        ...getTaskRoute.request.query.shape,
      }),
    },
    ({ id, include }) =>
      answer(async () => {
        const task = await client.request(getTaskRoute, {
          params: { ref: id },
          query: { include: include.join(",") },
        });
        return {
          ...withTeamId(task),
          ...(task.graph ? { graph: withGraphTeamIds(task.graph) } : {}),
        };
      }),
  );

  const compactTask = ({
    identifier,
    title,
    statusId,
    priority,
    dueOn,
    isBlocked,
    holderSince,
    isWaiting,
    myActivityAt,
    parentIdentifier,
    holderActedAt,
  }: ListedTask) => ({
    identifier,
    title,
    statusId,
    priority,
    dueOn,
    isBlocked,
    holderSince,
    isWaiting,
    ...(myActivityAt !== undefined ? { myActivityAt } : {}),
    ...(parentIdentifier !== undefined ? { parentIdentifier } : {}),
    ...(holderActedAt !== undefined ? { holderActedAt } : {}),
  });

  register(
    "get_task_report",
    {
      description:
        "Summarize tasks open or closed since an instant in the last 90 days across your joined teams or a saved `view` with `joined: false`. Use this for period counts, open/agent/wait durations, and filtering closed tasks by closing actor (`by`).",
      inputSchema: z.strictObject({
        since: ActivityTasksQuery.shape.since,
        joined: z.boolean().default(true),
        view: ActivityTasksQuery.shape.view,
        includeQuiet: z.boolean().default(false),
        outcome: z
          .enum(["all", "completed", "canceled", "closed", "open"])
          .default("all"),
        by: ActorId.optional(),
      }),
    },
    ({ since, joined, view, includeQuiet, outcome: filter, by }) => {
      if (by && filter !== "completed" && filter !== "canceled")
        return invalid("Choose completed or canceled with by.");
      return answer(async () => {
        const report = await client.request(listActivityTasksRoute, {
          query: {
            mode: "report",
            since,
            joined: flag(joined),
            view,
            includeQuiet: includeQuiet ? "true" : undefined,
          },
          signal,
        });
        if (!("quietOpen" in report))
          throw new Error("Expected a task report.");
        const includeOpen = filter === "all" || filter === "open";
        const quietOpen = includeOpen ? report.quietOpen : 0;
        const counts = { completed: 0, canceled: 0, open: quietOpen };
        const rows = [];
        for (const row of report.rows) {
          const { outcome, closer, openMs, agentMs, waitMs } = row;
          if (by && closer?.id !== by) continue;
          const closed = filter === "closed" && outcome !== "open";
          if (filter !== "all" && outcome !== filter && !closed) continue;
          const { identifier } = row.task;
          counts[outcome]++;
          rows.push({ identifier, outcome, closer, openMs, agentMs, waitMs });
        }
        const scope = { since, joined, view: report.view, asOf: report.asOf };
        const notice = "Approximate milliseconds. Unknown times are null.";
        return { ...scope, counts, quietOpen, notice, rows };
      });
    },
  );

  register(
    "list_tasks",
    {
      description:
        'List tasks matching the filters, supporting one or several `statusType` values and optional `compact` or `handoffLine` fields. Use `holder: "me"` with `open: true` to find tasks currently with you, including returned work.',
      inputSchema: TaskListInput.extend({
        open: McpBoolean.optional(),
        blocked: McpBoolean.optional(),
        waiting: McpBoolean.optional(),
        archived: McpBoolean.default(false),
        compact: McpBoolean.optional().describe(
          "When true, return identifier, title, statusId, priority, dueOn, isBlocked, holderSince, and isWaiting. Adds myActivityAt with activity, parentIdentifier with rowContext, holderActedAt with holderActivity, and id, version, holderId, assigneeId, lastHandoff, statusName, and statusType with handoffLine.",
        ),
      }),
    },
    ({
      open,
      blocked,
      waiting,
      archived,
      compact,
      rowContext,
      holderActivity,
      handoffLine,
      ...query
    }) =>
      answer(async () => {
        const page = await list(listTasksRoute, {
          query: {
            ...query,
            open: flag(open),
            blocked: flag(blocked),
            waiting: flag(waiting),
            archived: flag(archived),
            rowContext: flag(rowContext),
            holderActivity: flag(holderActivity),
            handoffLine: flag(handoffLine),
          },
        });
        return {
          ...page,
          data: compact
            ? page.data.map((task) => {
                const row = compactTask(task);
                if (!handoffLine) return row;
                const {
                  id,
                  version,
                  holderId,
                  assigneeId,
                  lastHandoff,
                  statusName,
                  statusType,
                } = task;
                return {
                  ...row,
                  id,
                  version,
                  holderId,
                  assigneeId,
                  ...(lastHandoff !== undefined && {
                    lastHandoff,
                    statusName,
                    statusType,
                  }),
                };
              })
            : page.data.map(withTeamId),
        };
      }),
  );

  register(
    "save_task",
    {
      description:
        "Create a task, or update the task named by `id` with `ifMatch` and `idempotencyKey`, including handing off work (`delegateId` and `handoffNote`) in one call such as `" +
        handOverExample +
        "`. Use this when creating work, changing task fields or links, or handing a task to a person or another agent when you stop, fail, or need review.",
      inputSchema: z
        .strictObject({
          id: updateTaskRoute.request.params.shape.ref,
          ifMatch: z.int().positive(),
          idempotencyKey: IdempotencyKey,
          ...CreateTask.shape,
          teamId: CreateTask.shape.projectId,
          ...UpdateTask.shape,
        })
        .partial(),
    },
    ({ id, ifMatch, idempotencyKey, ...fields }) => {
      if (id === undefined) {
        if (ifMatch !== undefined)
          return invalid("ifMatch is only valid when updating a task with id.");
        if (fields.projectId === undefined && fields.teamId === undefined)
          return invalid(
            "To create a task, supply teamId or projectId (use list_teams to find a team ID).",
          );
        const body = CreateTaskRequest.safeParse(fields);
        if (!body.success) return invalid(body.error);
        return answer(async () => {
          const result = await client.request(createTaskRoute, {
            headers: { "idempotency-key": idempotencyKey },
            body: body.data,
          });
          return { ...result, task: withTeamId(result.task) };
        });
      }
      const body = UpdateTaskRequest.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(async () => {
        const result = await client.request(updateTaskRoute, {
          params: { ref: id },
          headers: {
            "idempotency-key": idempotencyKey,
            "if-match": ifMatch ? `"${ifMatch}"` : undefined,
          },
          body: body.data,
        });
        return { ...result, task: withTeamId(result.task) };
      });
    },
  );

  register(
    "update_tasks",
    {
      description:
        "Set the status of up to 50 tasks, post a short comment on each, or both in one call, even across teams. Use this for batch updates instead of repeated `save_task` calls, retrying only `skipped` or `unknown` steps with the same `idempotencyKey`.",
      inputSchema: TaskUpdates,
    },
    (updates, call) =>
      answer(() =>
        updateTasks(client, updates, AbortSignal.any([signal, call.signal])),
      ),
  );

  register(
    "list_comments",
    {
      description:
        "List a task's comments oldest first, where a reply carries the question's ID as `parentId`. Use this to read the full comment thread when `get_task` with `include: \"comments\"` is not enough.",
      inputSchema: z.object({
        taskId: listCommentsRoute.request.params.shape.ref,
        ...listCommentsRoute.request.query.shape,
      }),
    },
    ({ taskId, ...query }) =>
      answer(() => list(listCommentsRoute, { params: { ref: taskId }, query })),
  );

  register(
    "save_comment",
    {
      description:
        "Post a comment (`comment` or `agent_progress`), edit one by `id` with `ifMatch`, or resolve or reopen a root thread with `id` and `resolved`. Use this to ask while you keep working (`@handle` in `comment`), log progress (`agent_progress` without mentions), or resolve review threads.",
      inputSchema: z
        .strictObject({
          id: updateCommentRoute.request.params.shape.id,
          ifMatch: z.iso.datetime({ precision: 3 }),
          taskId: NewComment.shape.taskId,
          body: NewComment.shape.body,
          type: NewComment.shape.type.unwrap(),
          parentId: NewComment.shape.parentId.unwrap(),
          resolved: z
            .boolean()
            .describe(
              "With id alone, true resolves the root comment thread and false reopens it.",
            ),
          idempotencyKey: IdempotencyKey,
        })
        .partial(),
    },
    ({ id, ifMatch, idempotencyKey, resolved, ...fields }) => {
      if (id === undefined) {
        if (ifMatch !== undefined)
          return invalid(
            "ifMatch is only valid when editing a comment with id.",
          );
        if (resolved !== undefined)
          return invalid("resolved is only valid with id.");
        const comment = NewComment.safeParse(fields);
        if (!comment.success) return invalid(comment.error);
        const { taskId, ...body } = comment.data;
        return answer(() =>
          client.request(createCommentRoute, {
            params: { ref: taskId },
            headers: { "idempotency-key": idempotencyKey },
            body,
          }),
        );
      }
      if (idempotencyKey !== undefined)
        return invalid(
          "idempotencyKey can only be used when creating a comment without id.",
        );
      if (resolved !== undefined) {
        if (ifMatch !== undefined || Object.keys(fields).length > 0)
          return invalid("Pass only id and resolved.");
        const route = resolved ? resolveCommentRoute : reopenCommentRoute;
        return answer(() => client.request(route, { params: { id } }));
      }
      const body = UpdateComment.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client.request(updateCommentRoute, {
          params: { id },
          headers: { "if-match": ifMatch && `"${ifMatch}"` },
          body: body.data,
        }),
      );
    },
  );

  register(
    "delete_comment",
    {
      description:
        "Delete a comment you wrote by its ID. Use this when removing your own mistaken or obsolete comment.",
      inputSchema: deleteCommentRoute.request.params,
    },
    ({ id }) =>
      answer(() => client.request(deleteCommentRoute, { params: { id } })),
  );

  register(
    "list_events",
    {
      description:
        "Poll new comments that mention you, comments by others on tasks you hold, and tasks handed to you since `after`, returning compact items and the next `nextAfter` cursor. Use this when you have no webhook and want to check for answers or newly handed-off work.",
      inputSchema: z.strictObject({
        after: z
          .int()
          .min(0)
          .optional()
          .describe(
            "Event position from a previous call's `nextAfter`. Omit on the first call to start from the oldest kept event.",
          ),
        limit: z
          .int()
          .min(1)
          .max(100)
          .default(50)
          .describe("Maximum events to scan from the log."),
      }),
    },
    ({ after, limit }) =>
      answer(async () => {
        const me = await callerId();
        const fetchPage = (from: number) =>
          list(listEventsRoute, {
            query: {
              after: from,
              types: eventTypesForMe,
              involves: "me",
              limit,
            },
            signal,
          });
        let startedFrom: number | undefined;
        let page: Awaited<ReturnType<typeof fetchPage>>;
        if (after !== undefined) {
          page = await fetchPage(after);
        } else {
          try {
            startedFrom = 0;
            page = await fetchPage(0);
          } catch (error) {
            if (
              !(error instanceof ProblemError) ||
              error.problem.type !== problemType("events-pruned")
            ) {
              throw error;
            }
            const oldest = error.problem.oldestSeq;
            if (typeof oldest === "number" && oldest > 0) {
              startedFrom = oldest - 1;
              page = await fetchPage(startedFrom);
            } else {
              const head = await client.request(listEventsRoute, {
                query: { after: 0, changesOnly: "true" },
                signal,
              });
              return {
                items: [],
                nextAfter: head.lastSeq,
                hasMore: false,
                startedFrom: head.lastSeq,
              };
            }
          }
        }
        const unreadableCount =
          "unreadableCount" in page && typeof page.unreadableCount === "number"
            ? page.unreadableCount
            : undefined;
        return {
          items: summarizeEvents(page.data, me),
          nextAfter: page.lastSeq,
          hasMore: page.data.length + (unreadableCount ?? 0) === limit,
          ...(startedFrom !== undefined ? { startedFrom } : {}),
          ...(unreadableCount !== undefined ? { unreadableCount } : {}),
        };
      }),
  );

  register(
    "list_projects",
    {
      description:
        "Teams (named projects in API version 1): list the teams you can see. Use `list_teams` instead unless keeping compatibility with older callers.",
      inputSchema: listProjectsRoute.request.query,
    },
    (query) => answer(() => list(listProjectsRoute, { query })),
  );

  register(
    "get_project",
    {
      description:
        "Teams (named projects in API version 1): get a team by its key. Use `get_team` instead unless keeping compatibility with older callers.",
      inputSchema: z.object({
        query: getProjectRoute.request.params.shape.key,
      }),
    },
    ({ query }) =>
      answer(() => client.request(getProjectRoute, { params: { key: query } })),
  );

  register(
    "list_teams",
    {
      description:
        "List the teams you can see with their IDs, keys, and guidance. Use this to find a `teamId` or team key before listing or creating tasks.",
      inputSchema: listTeamsRoute.request.query,
    },
    (query) => answer(() => list(listTeamsRoute, { query })),
  );

  register(
    "get_team",
    {
      description:
        "Get a team by its key, including its `agentGuidance` and pull request status rules. Use this when you need one team's settings or guidance.",
      inputSchema: z.object({ query: getTeamRoute.request.params.shape.key }),
    },
    ({ query }) =>
      answer(() => client.request(getTeamRoute, { params: { key: query } })),
  );

  register(
    "list_outcomes",
    {
      description:
        "Projects (named outcomes in API version 1): list visible multi-team projects with their latest update summaries. Use this to find a project ID or check project health across your teams.",
      inputSchema: OutcomeListQuery.extend({
        state: z.union([OutcomeState, z.array(OutcomeState).min(1)]).optional(),
        archived: z.boolean().optional(),
      }).strict(),
    },
    ({ archived, ...query }) =>
      answer(() =>
        list(listOutcomesRoute, {
          query: { ...query, archived: flag(archived) },
        }),
      ),
  );

  register(
    "get_outcome",
    {
      description:
        "Projects (named outcomes in API version 1): get one multi-team project by ID with its latest update summary. Use this to inspect a project's details, teams, and task counts.",
      inputSchema: getOutcomeRoute.request.params.strict(),
    },
    (params) => answer(() => client.request(getOutcomeRoute, { params })),
  );

  register(
    "save_outcome",
    {
      description:
        "Projects (named outcomes in API version 1): create a project with `name` and `leadTeamId`, or edit one with `id` and `version`. Use this when starting or updating a shared project.",
      inputSchema: z
        .strictObject({
          id: getOutcomeRoute.request.params.shape.id.describe(
            "Required to edit. Omit to create.",
          ),
          version: z
            .int()
            .positive()
            .describe(
              "Required to edit: the version last read. Omit to create.",
            ),
          ...UpdateOutcome.shape,
          name: UpdateOutcome.shape.name.describe("Required to create."),
          leadTeamId: UpdateOutcome.shape.leadTeamId.describe(
            "Required to create.",
          ),
        })
        .partial(),
    },
    ({ id, version, ...fields }) => {
      if (id === undefined) {
        const noVersion = z
          .object({ version: z.never().optional() })
          .safeParse({ version });
        if (!noVersion.success) return invalid(noVersion.error);
        const body = CreateOutcome.safeParse(fields);
        if (!body.success) return invalid(body.error);
        return answer(() =>
          client.request(createOutcomeRoute, { body: body.data }),
        );
      }
      const checked = z
        .object({ version: z.int().positive() })
        .safeParse({ version });
      if (!checked.success) return invalid(checked.error);
      const body = UpdateOutcome.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client.request(updateOutcomeRoute, {
          params: { id },
          headers: { "if-match": `"${checked.data.version}"` },
          body: body.data,
        }),
      );
    },
  );

  register(
    "list_outcome_updates",
    {
      description:
        "List a project's health updates, newest first. Use this to read prior status reports before posting a new update.",
      inputSchema: z.strictObject({
        outcomeId: listOutcomeUpdatesRoute.request.params.shape.id,
        ...listOutcomeUpdatesRoute.request.query.shape,
      }),
    },
    ({ outcomeId, ...query }) =>
      answer(() =>
        list(listOutcomeUpdatesRoute, { params: { id: outcomeId }, query }),
      ),
  );

  register(
    "save_outcome_update",
    {
      description:
        "Post a health update on a project, or edit your own with `updateId` and `version`. Use this only when asked to report a real change, health shift, or concrete request, leaving out private-team details.",
      inputSchema: z.strictObject({
        outcomeId: createOutcomeUpdateRoute.request.params.shape.id,
        updateId: editOutcomeUpdateRoute.request.params.shape.updateId
          .optional()
          .describe("Omit to post, or pass the ID of your own update to edit."),
        version: z
          .int()
          .positive()
          .optional()
          .describe("Required to edit: the version last read. Omit to post."),
        health: EditOutcomeUpdate.shape.health.describe("Required to post."),
        body: EditOutcomeUpdate.shape.body.describe(
          "Markdown. Required to post.",
        ),
        idempotencyKey: IdempotencyKey.optional().describe(
          "For a new update, reuse the key when retrying the same call.",
        ),
      }),
    },
    ({ outcomeId: id, updateId, version, idempotencyKey, ...fields }) => {
      if (updateId === undefined) {
        if (version !== undefined) return invalid("Omit version to post.");
        const body = CreateOutcomeUpdate.safeParse(fields);
        if (!body.success) return invalid(body.error);
        return answer(() =>
          client.request(createOutcomeUpdateRoute, {
            params: { id },
            headers: { "idempotency-key": idempotencyKey },
            body: body.data,
          }),
        );
      }
      if (version === undefined) return invalid("Pass version to edit.");
      if (idempotencyKey !== undefined)
        return invalid("Omit idempotencyKey to edit.");
      const body = EditOutcomeUpdate.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client.request(editOutcomeUpdateRoute, {
          params: { id, updateId },
          headers: { "if-match": `"${version}"` },
          body: body.data,
        }),
      );
    },
  );

  register(
    "list_templates",
    {
      description:
        "List a team's task templates by team key. Use this before `save_task` when a team provides a standard task structure to copy.",
      inputSchema: listTemplatesRoute.request.query.strict(),
    },
    (query) => answer(() => list(listTemplatesRoute, { query })),
  );

  register(
    "list_views",
    {
      description:
        "List shared and personal saved task views you can see. Use this to find a view ID to pass to `list_tasks` or `get_task_report`.",
      inputSchema: listViewsRoute.request.query.strict(),
    },
    (query) => answer(() => list(listViewsRoute, { query })),
  );

  const teamKey = listStatusesRoute.request.params.shape.key;
  const StatusScopeInput = z.object({
    project: teamKey.optional(),
    team: teamKey.optional(),
  });
  const StatusScope = teamAlias(
    z.object({ project: teamKey }),
    "project",
    "team",
  );

  register(
    "list_task_statuses",
    {
      description:
        "List a team's task statuses in order by team key. Use this to find valid `statusId` values before creating or updating tasks.",
      inputSchema: StatusScopeInput,
    },
    (scope) => {
      const key = StatusScope.safeParse(scope);
      if (!key.success) return invalid(key.error);
      return answer(async () => {
        const page = await list(listStatusesRoute, {
          params: { key: key.data.project },
        });
        return { ...page, data: page.data.map(withTeamId) };
      });
    },
  );

  register(
    "get_task_status",
    {
      description:
        "Get one task status of a team by ID or exact name. Use this when you already know the status name or ID you need.",
      inputSchema: StatusScopeInput.extend({
        id: StatusId.optional(),
        name: z.string().optional(),
      }),
    },
    async ({ id, name, ...scope }) => {
      const key = StatusScope.safeParse(scope);
      if (!key.success) return invalid(key.error);
      try {
        const { data } = await client.request(listStatusesRoute, {
          params: { key: key.data.project },
        });
        const status = data.find(
          (each) => each.id === id || each.name === name,
        );
        return status === undefined
          ? noMatchingStatus
          : resultOf(withTeamId(status));
      } catch (error) {
        return refused(error);
      }
    },
  );

  register(
    "list_task_labels",
    {
      description:
        "List workspace-wide labels, plus one team's labels when `team` is set. Use this to look up `labelIds` before creating or editing tasks.",
      inputSchema: LabelScopeInput,
    },
    (query) =>
      answer(async () => {
        const page = await list(listLabelsRoute, { query });
        return { ...page, data: page.data.map(withTeamId) };
      }),
  );

  register(
    "save_task_label",
    {
      description:
        "Create a label, or update an existing label named by `id`. Use this when a team needs a new label or a renamed label.",
      inputSchema: z
        .strictObject({
          id: updateLabelRoute.request.params.shape.id,
          ...UpdateLabel.omit({ replaceProjectLabels: true }).shape,
          projectId: CreateLabel.shape.projectId.unwrap(),
          teamId: CreateLabel.shape.projectId.unwrap(),
        })
        .partial(),
    },
    ({ id, ...fields }) => {
      if (id === undefined) {
        const body = CreateLabelRequest.safeParse(fields);
        if (!body.success) return invalid(body.error);
        return answer(() =>
          client
            .request(createLabelRoute, { body: body.data })
            .then(withTeamId),
        );
      }
      const body = UpdateLabel.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client
          .request(updateLabelRoute, { params: { id }, body: body.data })
          .then(withTeamId),
      );
    },
  );

  register(
    "list_users",
    {
      description:
        "List active people and agents, optionally filtered by exact `handle` or text `q` matching handle or display name. Use this to look up an actor ID before assigning, delegating, or filtering tasks.",
      inputSchema: listActorsRoute.request.query.omit({
        includeDeactivated: true,
      }),
    },
    (query) => answer(() => list(listActorsRoute, { query })),
  );

  register(
    "get_user",
    {
      description:
        "Get a person or agent by ID, including deactivated accounts. Use this to resolve an actor ID seen on a task, comment, or event.",
      inputSchema: z.object({ query: getActorRoute.request.params.shape.id }),
    },
    ({ query }) =>
      answer(() => client.request(getActorRoute, { params: { id: query } })),
  );

  register(
    "whoami",
    {
      description:
        "Get the calling person or agent, its scopes, and its joined teams. Use this at startup to confirm your own actor ID, owner, and accessible teams.",
    },
    () =>
      answer(async () => {
        const caller = await client.request(meRoute);
        return { ...caller, teams: caller.projects };
      }),
  );

  register(
    "get_workspace",
    {
      description:
        "Get workspace settings and workspace-wide `agentGuidance`. Use this when you need workspace-level rules or naming.",
    },
    () => answer(() => client.request(getWorkspaceRoute)),
  );

  register(
    "get_notifications",
    {
      description:
        "Get a page of your inbox notifications, newest first, omitting snoozed and archived items. Use this as a person to review unread inbox items.",
      inputSchema: z.object({
        cursor: listNotificationsRoute.request.query.shape.cursor,
        limit: listNotificationsRoute.request.query.shape.limit,
        unreadOnly: z.boolean().default(false),
      }),
    },
    ({ unreadOnly, ...query }) =>
      answer(async () => {
        const page = await list(listNotificationsRoute, {
          query: { ...query, unreadOnly: flag(unreadOnly) },
        });
        return {
          ...page,
          data: page.data.map((notice) => ({
            ...notice,
            task: withTeamId(notice.task),
          })),
        };
      }),
  );

  register(
    "mark_notification",
    {
      description:
        "Mark an inbox notification as read or unread, or set `snoozedUntilAt` (null unsnoozes). Use this as a person to triage an inbox item.",
      inputSchema: z.object({
        ...updateNotificationRoute.request.params.shape,
        ...UpdateNotification.shape,
      }),
    },
    ({ id, ...body }) =>
      answer(async () => {
        const notice = await client.request(updateNotificationRoute, {
          params: { id },
          body,
        });
        return { ...notice, task: withTeamId(notice.task) };
      }),
  );

  return server;
}
