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
  createViewRoute,
  createWorkspaceViewRoute,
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
  listInitiativeTasksRoute,
  listLabelsRoute,
  listMilestoneTasksRoute,
  listNotificationsRoute,
  listOutcomesRoute,
  listOutcomeUpdatesRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTasksRoute,
  listTeamsRoute,
  listTemplatesRoute,
  listViewsRoute,
  listWorkspaceViewsRoute,
  meRoute,
  OutcomeListQuery,
  OutcomeState,
  ReactionEmoji,
  ReorderTask,
  reopenCommentRoute,
  reorderTaskRoute,
  resolveCommentRoute,
  type Scope,
  StatusId,
  setCommentReactionRoute,
  setOutcomeUpdateReactionRoute,
  TaskId,
  TaskListInput,
  type TeamKey,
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
  updateViewRoute,
  updateWorkspaceViewRoute,
  type ViewId,
  withGraphTeamIds,
  withTeamId,
} from "@resolay/schema";
import type { ContractRoute, RequestOptions } from "@resolay/sdk";
import { type Client, ProblemError } from "@resolay/sdk";
import { z } from "zod";
import {
  commitmentToolScopes,
  registerCommitmentTools,
} from "./commitments.ts";
import {
  initiativeOutcomeToolScopes,
  registerInitiativeOutcomeTools,
} from "./initiative-outcomes.ts";
import {
  initiativeTaskToolScopes,
  registerInitiativeTaskTools,
} from "./initiative-tasks.ts";
import {
  initiativeToolScopes,
  registerInitiativeTools,
} from "./initiatives.ts";
import {
  milestoneTaskToolScopes,
  registerMilestoneTaskTools,
} from "./milestone-tasks.ts";
import { milestoneToolScopes, registerMilestoneTools } from "./milestones.ts";
import { registerRequiredWorkTool } from "./required-work.ts";
import { type Reads, registerResources } from "./resources.ts";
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
  "list_initiatives",
  "get_initiative",
  "list_initiative_tasks",
  "get_initiative_task",
  "list_initiative_outcomes",
  "get_initiative_outcome",
  "list_milestones",
  "get_milestone",
  "list_milestone_tasks",
  "get_milestone_task",
  "list_commitments",
  "get_commitment",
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
        task: event.data.object.identifier,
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
      task: event.data.context?.task.identifier ?? event.taskId,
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
    "A view ID from list_views.": "view save_view:id save_workspace_view:id",
    "Label IDs from list_task_labels.": "labelIds",
    "A team ID from list_teams.": "projectId teamId leadTeamId",
    "Team IDs from list_teams.": "teamIds",
    "A task UUID from a full list_tasks row (compact: false).":
      "reorder_task:taskId reorder_task:before reorder_task:after",
    "A task UUID from list_initiative_tasks or a full list_tasks row (compact: false).":
      "get_initiative_task:taskId save_initiative_task:taskId",
    "A task UUID from list_milestone_tasks or a full list_tasks row (compact: false).":
      "get_milestone_task:taskId save_milestone_task:taskId",
    "A task ID, or an identifier such as ENG-42.":
      "get_task:id save_task:id taskId parent parentId ancestor",
    "Send the original task ID or identifier alone to cancel a copy, or null to undo.":
      "duplicateOf",
    "Task IDs, or identifiers such as ENG-42.":
      "blocks blockedBy removeBlocks removeBlockedBy related removeRelated",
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

const CreateView =
  createViewRoute.request.body.content["application/json"].schema;
const UpdateView =
  updateViewRoute.request.body.content["application/json"].schema;
const CreateWorkspaceView =
  createWorkspaceViewRoute.request.body.content["application/json"].schema;
const UpdateWorkspaceView =
  updateWorkspaceViewRoute.request.body.content["application/json"].schema;

const savedViewFields = {
  id: updateViewRoute.request.params.shape.id.describe(
    "Required to edit. Omit to create.",
  ),
  version: z
    .int()
    .positive()
    .describe("Required to edit: the version last read. Omit to create."),
  idempotencyKey: IdempotencyKey.describe(
    "For a new view, reuse the key when retrying the same call.",
  ),
};

type SavedViewInput = {
  id?: ViewId | undefined;
  version?: number | undefined;
  idempotencyKey?: string | undefined;
};

function saveView<Create extends z.ZodType, Update extends z.ZodType>(
  { id, version, idempotencyKey, ...fields }: SavedViewInput,
  createSchema: Create,
  updateSchema: Update,
  create: (
    body: z.output<Create>,
    headers: { "idempotency-key": string | undefined },
  ) => Promise<Answer>,
  update: (
    body: z.output<Update>,
    params: { id: ViewId },
    headers: { "if-match": string },
  ) => Promise<Answer>,
): CallToolResult | Promise<CallToolResult> {
  if (id === undefined) {
    if (version !== undefined) return invalid("Omit version to create.");
    const body = createSchema.safeParse(fields);
    if (!body.success) return invalid(body.error);
    return answer(() =>
      create(body.data, { "idempotency-key": idempotencyKey }),
    );
  }
  if (version === undefined) return invalid("Pass version to edit.");
  if (idempotencyKey !== undefined)
    return invalid("Omit idempotencyKey to edit.");
  const body = updateSchema.safeParse(fields);
  if (!body.success) return invalid(body.error);
  return answer(() =>
    update(body.data, { id }, { "if-match": `"${version}"` }),
  );
}

const toolScopes = {
  get_task: "read",
  get_task_report: "read",
  list_tasks: "read",
  reorder_task: "tasks:write",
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
  ...initiativeToolScopes,
  list_initiative_tasks: "read",
  ...initiativeTaskToolScopes,
  ...initiativeOutcomeToolScopes,
  ...milestoneToolScopes,
  ...milestoneTaskToolScopes,
  ...commitmentToolScopes,
  list_templates: "read",
  list_views: "read",
  save_view: "tasks:write",
  save_workspace_view: "tasks:write",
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
  const reads: Reads = new Map();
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

  function read<Input extends z.ZodObject | undefined = undefined>(
    name: ToolName,
    definition: ToolDefinition<Input>,
    run: (
      args: z.output<NonNullable<Input>>,
      signal: AbortSignal,
    ) => Promise<Record<string, unknown>>,
  ): void {
    reads.set(name, { input: definition.inputSchema, run });
    register(name, definition, ((args: Parameters<typeof run>[0]) =>
      answer(() => run(args, signal))) as ToolCallback<Input>);
  }

  read(
    "get_task",
    {
      description:
        "Get a task by its identifier or ID, including the note of the current hand-over to you in `currentHandoff`, with `include` naming any of relay, graph, comments, and pullRequests.",
      inputSchema: z.object({
        id: getTaskRoute.request.params.shape.ref,
        ...getTaskRoute.request.query.shape,
      }),
    },
    async ({ id, include }, signal) => {
      const task = await client.request(getTaskRoute, {
        params: { ref: id },
        query: { include: include.join(",") },
        signal,
      });
      return {
        ...withTeamId(task),
        ...(task.related ? { related: task.related.map(withTeamId) } : {}),
        ...(task.graph ? { graph: withGraphTeamIds(task.graph) } : {}),
      };
    },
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
    matchedComment,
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
    ...(matchedComment !== undefined ? { matchedComment } : {}),
  });

  register(
    "get_task_report",
    {
      description:
        "Report tasks still open or closed since an instant in the last 90 days. Only teams you joined are included, even with joined=false. Use joined=false with a view. quietOpen counts open tasks without a row unless includeQuiet includes them as rows. rows[].closer names who closed each task when known. Filter by closing actor ID with completed or canceled.",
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

  read(
    "list_tasks",
    {
      description:
        "List tasks that match the filters; `statusType` accepts one or several types. Your own work, including tasks given back to you, is `holder` me with `open` true. Before you ask a person, pass `q` with `comments` true to search earlier tasks and comments.",
      inputSchema: TaskListInput.extend({
        open: McpBoolean.optional(),
        blocked: McpBoolean.optional(),
        waiting: McpBoolean.optional(),
        archived: McpBoolean.default(false),
        compact: McpBoolean.optional().describe(
          "When true, return identifier, title, statusId, priority, dueOn, isBlocked, holderSince, and isWaiting. Adds myActivityAt with activity, parentIdentifier with rowContext, holderActedAt with holderActivity, matchedComment on comment matches with comments, and id, version, holderId, assigneeId, lastHandoff, statusName, and statusType with handoffLine.",
        ),
      }),
    },
    async (
      {
        open,
        blocked,
        waiting,
        archived,
        compact,
        rowContext,
        holderActivity,
        handoffLine,
        comments,
        ...query
      },
      signal,
    ) => {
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
          comments: flag(comments),
        },
        signal,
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
    },
  );

  register(
    "reorder_task",
    {
      description:
        "Move a task in the team's shared manual order. Supply either before or after. Use before: null to move it last. If the answer is lost, read the order again before retrying.",
      inputSchema: z.strictObject({
        team: reorderTaskRoute.request.params.shape.key,
        taskId: TaskId,
        before: TaskId.nullable().optional(),
        after: TaskId.optional(),
      }),
    },
    ({ team, ...fields }) => {
      const body = ReorderTask.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client.request(reorderTaskRoute, {
          params: { key: team },
          body: body.data,
        }),
      );
    },
  );

  register(
    "save_task",
    {
      description:
        "Create a task, or update the task named by `id`. Pass `ifMatch` with `id` to require the task `version` you last read. Pass `idempotencyKey` when retrying a write whose answer may have been lost. `pullRequests` adds links and `removePullRequests` removes them, while `labelIds` replaces the task's labels. When you stop to ask, have failed, or want your work checked, hand the task to a person: set `delegateId` to null if they are the assignee, otherwise to them, and start `handoffNote` with the reason and what you need. To pass work on, for example to a reviewer, set the status and the next holder in one call: `" +
        handOverExample +
        "`.",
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
        'Set the status of up to 50 tasks, post a short comment on them, or both, also across teams: `{"idempotencyKey":"<new key>","items":[{"identifier":"ENG-41","statusId":"<ID of Done>","ifMatch":7,"comment":"Export checked in web 42."}]}`. Each item is saved on its own, so one refusal stops no other. The answer gives a `result` for each `status` and `comment`, in the order of the items: done, unchanged, refused, skipped or unknown. A comment is sent only once the status of its item is saved. Send only the steps that are skipped or unknown again, with the same `idempotencyKey` and `identifier`: nothing is written twice within 24 hours. A comment may go alone once its status is done or unchanged. For a refused status, read the task, decide again, and send it with the new version as `ifMatch`. `ifMatch` is optional.',
      inputSchema: TaskUpdates,
    },
    (updates, call) =>
      answer(() =>
        updateTasks(client, updates, AbortSignal.any([signal, call.signal])),
      ),
  );

  read(
    "list_comments",
    {
      description:
        "List a task's comments, oldest first. A reply to your question has its ID as `parentId`. No reply is not a yes.",
      inputSchema: z.object({
        taskId: listCommentsRoute.request.params.shape.ref,
        ...listCommentsRoute.request.query.shape,
      }),
    },
    ({ taskId, ...query }, signal) =>
      list(listCommentsRoute, { params: { ref: taskId }, query, signal }),
  );

  register(
    "save_comment",
    {
      description:
        "Post a comment on a task, edit the comment named by `id`, set `resolved` with `id` to resolve or reopen a root comment thread, or pass `id` with only `addReaction` or `removeReaction` to toggle your reaction. Pass `ifMatch` with `id` and `body` to require the comment you last read: its `editedAt`, or its `createdAt` if it was never edited. Pass `idempotencyKey` on a new comment when retrying a call whose answer may have been lost. To ask while you keep working, mention the person in a `comment`, which may stay unanswered. Report progress as `agent_progress` without a mention.",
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
          addReaction: ReactionEmoji.describe(
            "With id alone, add this reaction to the comment.",
          ),
          removeReaction: ReactionEmoji.describe(
            "With id alone, remove this reaction from the comment.",
          ),
          idempotencyKey: IdempotencyKey,
        })
        .partial(),
    },
    ({
      id,
      ifMatch,
      idempotencyKey,
      resolved,
      addReaction,
      removeReaction,
      ...fields
    }) => {
      if (addReaction !== undefined || removeReaction !== undefined) {
        const emoji = addReaction ?? removeReaction;
        if (
          id === undefined ||
          emoji === undefined ||
          (addReaction !== undefined && removeReaction !== undefined) ||
          ifMatch !== undefined ||
          idempotencyKey !== undefined ||
          resolved !== undefined ||
          Object.keys(fields).length > 0
        )
          return invalid(
            "Pass only id and either addReaction or removeReaction.",
          );
        return answer(() =>
          client.request(setCommentReactionRoute, {
            params: { id },
            body: { emoji, active: addReaction !== undefined },
          }),
        );
      }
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
      description: "Delete a comment you wrote.",
      inputSchema: deleteCommentRoute.request.params,
    },
    ({ id }) =>
      answer(() => client.request(deleteCommentRoute, { params: { id } })),
  );

  register(
    "list_events",
    {
      description:
        "Poll new comments that mention you, comments by others on tasks you hold, and tasks handed to you, returning compact items and `nextAfter`. Omit `after` on the first call to cover the last 24 hours (or pass `since`); pass `after` on later calls, never both.",
      inputSchema: z.strictObject({
        after: z
          .int()
          .min(0)
          .optional()
          .describe(
            "Event position from a previous call's `nextAfter`. Cannot be combined with `since`.",
          ),
        since: listEventsRoute.request.query.shape.since.describe(
          "Start from events at or after this time with offset (defaults to 24 hours ago when `after` is omitted). Cannot be combined with `after`.",
        ),
        limit: z
          .int()
          .min(1)
          .max(100)
          .default(50)
          .describe("Maximum events to scan from the log."),
      }),
    },
    ({ after, since, limit }) => {
      if (after !== undefined && since !== undefined)
        return invalid("Pass either after or since, not both.");
      return answer(async () => {
        const me = await callerId();
        const from =
          after === undefined
            ? (since ?? new Date(Date.now() - 86_400_000).toISOString())
            : undefined;
        const page = await list(listEventsRoute, {
          query: {
            ...(after !== undefined ? { after } : { since: from }),
            types: eventTypesForMe,
            involves: "me",
            limit,
          },
          signal,
        });
        const unreadableCount =
          "unreadableCount" in page && typeof page.unreadableCount === "number"
            ? page.unreadableCount
            : undefined;
        return {
          items: summarizeEvents(page.data, me),
          nextAfter: page.lastSeq,
          hasMore: page.data.length + (unreadableCount ?? 0) === limit,
          ...(from !== undefined ? { since: from } : {}),
          ...(unreadableCount !== undefined ? { unreadableCount } : {}),
        };
      });
    },
  );

  register(
    "list_projects",
    {
      description:
        "Teams (named projects in API version 1). List the teams you can see.",
      inputSchema: listProjectsRoute.request.query,
    },
    (query) => answer(() => list(listProjectsRoute, { query })),
  );

  register(
    "get_project",
    {
      description:
        "Teams (named projects in API version 1). Get a team by its key.",
      inputSchema: z.object({
        query: getProjectRoute.request.params.shape.key,
      }),
    },
    ({ query }) =>
      answer(() => client.request(getProjectRoute, { params: { key: query } })),
  );

  read(
    "list_teams",
    {
      description: "List the teams you can see, with their descriptions.",
      inputSchema: listTeamsRoute.request.query,
    },
    (query, signal) => list(listTeamsRoute, { query, signal }),
  );

  read(
    "get_team",
    {
      description: "Get a team by its key, with its description.",
      inputSchema: z.object({ query: getTeamRoute.request.params.shape.key }),
    },
    ({ query }, signal) =>
      client.request(getTeamRoute, { params: { key: query }, signal }),
  );

  read(
    "list_outcomes",
    {
      description:
        "Projects (named outcomes in API version 1): an outcome that several teams share. List the projects you can see, with their latest update summaries in `latestUpdate`.",
      inputSchema: OutcomeListQuery.extend({
        state: z.union([OutcomeState, z.array(OutcomeState).min(1)]).optional(),
        archived: z.boolean().optional(),
      }).strict(),
    },
    ({ archived, ...query }, signal) =>
      list(listOutcomesRoute, {
        query: { ...query, archived: flag(archived) },
        signal,
      }),
  );

  read(
    "get_outcome",
    {
      description:
        "Projects (named outcomes in API version 1): an outcome that several teams share. Get a project by its ID, with its latest update summary in `latestUpdate`.",
      inputSchema: getOutcomeRoute.request.params
        .extend(getOutcomeRoute.request.query.shape)
        .strict(),
    },
    ({ id, timeZone }, signal) =>
      client.request(getOutcomeRoute, {
        params: { id },
        query: timeZone ? { timeZone } : {},
        signal,
      }),
  );

  register(
    "save_outcome",
    {
      description:
        "Projects (named outcomes in API version 1): an outcome that several teams share. To create, omit `id` and `version` and supply `name` and `leadTeamId`. To edit, supply `id` and its previously read `version` along with the fields to update.",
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

  read(
    "list_outcome_updates",
    {
      description: "List a project's updates, newest first.",
      inputSchema: z.strictObject({
        outcomeId: listOutcomeUpdatesRoute.request.params.shape.id,
        ...listOutcomeUpdatesRoute.request.query.shape,
      }),
    },
    ({ outcomeId, ...query }, signal) =>
      list(listOutcomeUpdatesRoute, {
        params: { id: outcomeId },
        query,
        signal,
      }),
  );

  register(
    "save_outcome_update",
    {
      description:
        "Post an update on a project, edit your own with `updateId` and `version`, or pass `outcomeId`, `updateId`, and only `addReaction` or `removeReaction` to toggle your reaction. Everyone who can open the project can read its updates, including people from other teams and people who join later. Post only when asked and to report a real change, a change in health, or a concrete request. Leave out names, counts, and facts from private teams.",
      inputSchema: z.strictObject({
        outcomeId: createOutcomeUpdateRoute.request.params.shape.id,
        updateId: editOutcomeUpdateRoute.request.params.shape.updateId
          .optional()
          .describe(
            "Omit to post, or pass the ID of an update to edit or react.",
          ),
        version: z
          .int()
          .positive()
          .optional()
          .describe(
            "Required to edit: the version last read. Omit to post or react.",
          ),
        health: EditOutcomeUpdate.shape.health.describe("Required to post."),
        body: EditOutcomeUpdate.shape.body.describe(
          "Markdown. Required to post.",
        ),
        addReaction: ReactionEmoji.optional().describe(
          "With outcomeId and updateId alone, add this reaction to the update.",
        ),
        removeReaction: ReactionEmoji.optional().describe(
          "With outcomeId and updateId alone, remove this reaction from the update.",
        ),
        idempotencyKey: IdempotencyKey.optional().describe(
          "For a new update, reuse the key when retrying the same call.",
        ),
      }),
    },
    ({
      outcomeId: id,
      updateId,
      version,
      idempotencyKey,
      addReaction,
      removeReaction,
      ...fields
    }) => {
      if (addReaction !== undefined || removeReaction !== undefined) {
        const emoji = addReaction ?? removeReaction;
        if (
          updateId === undefined ||
          emoji === undefined ||
          (addReaction !== undefined && removeReaction !== undefined) ||
          version !== undefined ||
          idempotencyKey !== undefined ||
          Object.keys(fields).length > 0
        )
          return invalid(
            "Pass only outcomeId, updateId, and either addReaction or removeReaction.",
          );
        return answer(() =>
          client.request(setOutcomeUpdateReactionRoute, {
            params: { id, updateId },
            body: { emoji, active: addReaction !== undefined },
          }),
        );
      }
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

  registerInitiativeTools(register, read, answer, invalid, client, signal);
  registerRequiredWorkTool(read, (options) =>
    list(listInitiativeTasksRoute, options),
  );
  registerInitiativeTaskTools(register, read, answer, client, signal);
  registerInitiativeOutcomeTools(register, read, answer, client, signal);
  registerMilestoneTools(
    register,
    read,
    answer,
    invalid,
    client,
    signal,
    (options) => list(listMilestoneTasksRoute, options),
  );
  registerMilestoneTaskTools(register, read, answer, client, signal);
  registerCommitmentTools(register, read, answer, client, signal);

  read(
    "list_templates",
    {
      description:
        "List a team's task templates by team key. Copy the title and description into save_task and fill in any missing title.",
      inputSchema: listTemplatesRoute.request.query.strict(),
    },
    (query, signal) => list(listTemplatesRoute, { query, signal }),
  );

  read(
    "list_views",
    {
      description:
        "List team views by default. Set scope to workspace without a team for workspace views. Returns the shared ones you can see and your own. Names need not be unique, and `nextCursor` leads to more views. Pass a view's ID to list_tasks as `view` to get its tasks.",
      inputSchema: listViewsRoute.request.query
        .extend({ scope: z.literal("workspace").optional() })
        .strict(),
    },
    ({ scope, ...query }, signal) =>
      scope
        ? list(listWorkspaceViewsRoute, { query, signal })
        : list(listViewsRoute, { query, signal }),
  );

  register(
    "save_view",
    {
      description:
        "Create a view of a team's tasks, or update the one named by `id` with the `version` you last read. To create, supply `teamId` and `name`. A new view is yours alone unless `shared` is true. An update changes only the fields you pass, and replaces `filter` and `display` whole. `teamId`, `viewType` and `timeZone` are only for a new view. For people only, pass `personalDisplay` alone to change your own display.",
      inputSchema: z
        .strictObject({
          ...savedViewFields,
          ...UpdateView.shape,
          teamId: CreateView.shape.teamId,
          viewType: CreateView.shape.viewType.unwrap(),
          timeZone: CreateView.shape.timeZone.unwrap(),
        })
        .partial(),
    },
    (input) =>
      saveView(
        input,
        CreateView,
        UpdateView,
        (body, headers) => client.request(createViewRoute, { headers, body }),
        (body, params, headers) =>
          client.request(updateViewRoute, { params, headers, body }),
      ),
  );

  register(
    "save_workspace_view",
    {
      description:
        "Create a personal view across your teams, or update the one named by `id` with the `version` you last read. To create, supply `name`. An update changes only the fields you pass: `filter` adds or replaces the conditions it names, `removeFields` removes conditions, and `display` is replaced whole. `viewType` and `timeZone` are only for a new view. Sharing a view, or changing a shared one, is refused here. For people only, pass `personalDisplay` alone to change your own display.",
      inputSchema: z
        .strictObject({
          ...savedViewFields,
          ...UpdateWorkspaceView.shape,
          viewType: CreateWorkspaceView.shape.viewType.unwrap(),
          timeZone: CreateWorkspaceView.shape.timeZone.unwrap(),
        })
        .partial(),
    },
    (input) =>
      saveView(
        input,
        CreateWorkspaceView,
        UpdateWorkspaceView,
        (body, headers) =>
          client.request(createWorkspaceViewRoute, { headers, body }),
        (body, params, headers) =>
          client.request(updateWorkspaceViewRoute, { params, headers, body }),
      ),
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

  const statusesOf = async (key: TeamKey, signal: AbortSignal) => {
    const page = await list(listStatusesRoute, { params: { key }, signal });
    return { ...page, data: page.data.map(withTeamId) };
  };

  async function statusOf(
    key: TeamKey,
    matches: (status: { id: string; name: string }) => boolean,
    signal: AbortSignal,
  ) {
    const { data } = await client.request(listStatusesRoute, {
      params: { key },
      signal,
    });
    const status = data.find(matches);
    return status && withTeamId(status);
  }

  reads.set("list_task_statuses", {
    input: z.object({ team: teamKey }),
    run: ({ team }: { team: TeamKey }, signal) => statusesOf(team, signal),
  });
  reads.set("get_task_status", {
    input: z.object({ team: teamKey, statusId: StatusId }),
    run: ({ team, statusId }: { team: TeamKey; statusId: StatusId }, signal) =>
      statusOf(team, (status) => status.id === statusId, signal),
  });

  register(
    "list_task_statuses",
    {
      description: "List a team's task statuses in order.",
      inputSchema: StatusScopeInput,
    },
    (scope) => {
      const key = StatusScope.safeParse(scope);
      if (!key.success) return invalid(key.error);
      return answer(() => statusesOf(key.data.project, signal));
    },
  );

  register(
    "get_task_status",
    {
      description: "Get a team's task status by its ID or name.",
      inputSchema: StatusScopeInput.extend({
        id: StatusId.optional(),
        name: z.string().optional(),
      }),
    },
    async ({ id, name, ...scope }) => {
      const key = StatusScope.safeParse(scope);
      if (!key.success) return invalid(key.error);
      try {
        const status = await statusOf(
          key.data.project,
          (each) => each.id === id || each.name === name,
          signal,
        );
        return status === undefined ? noMatchingStatus : resultOf(status);
      } catch (error) {
        return refused(error);
      }
    },
  );

  read(
    "list_task_labels",
    {
      description:
        "List workspace-wide labels, and a team's labels when `team` or `project` is set.",
      inputSchema: LabelScopeInput,
    },
    async (query, signal) => {
      const page = await list(listLabelsRoute, { query, signal });
      return { ...page, data: page.data.map(withTeamId) };
    },
  );

  register(
    "save_task_label",
    {
      description: "Create a label, or update the label named by `id`.",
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

  read(
    "list_users",
    {
      description:
        "List active people and agents, optionally filtered by exact `handle` or text `q` matching handle or display name.",
      inputSchema: listActorsRoute.request.query.omit({
        includeDeactivated: true,
      }),
    },
    (query, signal) => list(listActorsRoute, { query, signal }),
  );

  read(
    "get_user",
    {
      description: "Get a person or agent by ID.",
      inputSchema: z.object({ query: getActorRoute.request.params.shape.id }),
    },
    ({ query }, signal) =>
      client.request(getActorRoute, { params: { id: query }, signal }),
  );

  register("whoami", { description: "Get the calling person or agent." }, () =>
    answer(async () => {
      const caller = await client.request(meRoute);
      return { ...caller, teams: caller.projects };
    }),
  );

  read("get_workspace", { description: "Get the workspace." }, (_, signal) =>
    client.request(getWorkspaceRoute, { signal }),
  );

  register(
    "get_notifications",
    {
      description:
        "Get a page of your inbox notifications, one per task, newest first. Snoozed and archived notifications are left out.",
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
        "Mark an inbox notification as read or unread, or snooze or unsnooze it. A `snoozedUntilAt` of null unsnoozes it.",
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

  registerResources(server, client, signal, reads);
  return server;
}
