import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  archiveTaskRoute,
  createDependencyRoute,
  createTaskRoute,
  Dependency,
  deleteDependencyRoute,
  GraphEdgeKind,
  getAgentTaskCountsRoute,
  getTaskGraphRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listAgentTasksRoute,
  listTaskSpansRoute,
  listTasksRoute,
  previewWorkspaceViewRoute,
  reorderTaskRoute,
  restoreTaskRoute,
  setTaskArchiveStateRoute,
  Task,
  TaskArchiveState,
  type TaskDetail,
  type TaskRef,
  TaskWriteResult,
  updateTaskRoute,
  withGraphTeamIds,
  withTeamId,
} from "@resolay/schema";
import { type Database, one, readSnapshot } from "../../db/client.ts";
import { editPair, linkTasks, unlinkTasks } from "../../db/dependencies.ts";
import { graphAround, relatedTasksOf } from "../../db/graph.ts";
import {
  outcomeVisibility,
  showChangeOutcome,
  showTaskOutcome,
} from "../../db/outcome-visibility.ts";
import { callerInSnapshot } from "../../db/outcomes.ts";
import { linksOf } from "../../db/pull-requests.ts";
import { reorderTask } from "../../db/task-order.ts";
import { listTaskSpans } from "../../db/task-spans.ts";
import {
  agentTaskCounts,
  createTask,
  findTask,
  listAgentTasks,
  listTasks,
  locateCurrentTask,
  locateTask,
  setTaskArchived,
  setTaskArchiveState,
  taskDetail,
  updateTask,
} from "../../db/tasks.ts";
import {
  changeItemsOf,
  currentHandoffOf,
  latestDiscussion,
  timelineOf,
} from "../../db/timeline.ts";
import { linksInOrder } from "../../domain/pull-requests.ts";
import { withTimes } from "../../domain/task-since.ts";
import type { TaskWrite } from "../../domain/tasks.ts";
import { newestTaskEventSeq } from "../../events/inbox.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorize,
  authorizeVisit,
  authorizeWrite,
  type Caller,
  visiting,
} from "../caller.ts";
import {
  expectedVersion,
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  unanswered,
} from "../idempotency.ts";
import { problem, validationProblem } from "../problem.ts";
import { withTeamBody, withTeamQuery } from "../team-input.ts";

const etag = (version: number) => `"${version}"`;

function writeResult(write: TaskWrite): TaskWriteResult {
  const { task, standing, change, handoff } = write;
  return {
    task: withTimes(task, standing),
    change: change && {
      kind: "change",
      change,
      handoff: handoff && { ...handoff, reactions: [] },
    },
  };
}

function answerHeaders(version: number, replayed: boolean) {
  return { ETag: etag(version), ...replayHeaders(replayed) };
}

function showWriteResult(
  db: Database,
  caller: Caller,
  stored: TaskWriteResult,
  replayed: boolean,
  refs: readonly TaskRef[] = [],
): Promise<TaskWriteResult | null> {
  return db.transaction(async (tx) => {
    const reader = replayed ? await callerInSnapshot(tx, caller) : caller;
    if (!reader) return null;
    if (replayed) {
      for (const ref of new Set(refs)) {
        if (!(await locateTask(tx, reader, ref))) return null;
      }
    }
    const { id, projectId } = stored.task;
    const current = await findTask(
      tx,
      reader,
      id,
      replayed ? projectId : undefined,
    );
    if (!current) return null;
    const { childCounts, pullRequestState, pullRequestDraft } = current;
    const body = {
      ...stored,
      task: {
        ...withTeamId(stored.task),
        childCounts,
        pullRequestState,
        pullRequestDraft,
      },
    };
    if (!body.task.outcomeId && !body.change?.change.changes.outcomeId)
      return body;
    const visible = await outcomeVisibility(tx, reader);
    return {
      task: showTaskOutcome(body.task, visible),
      change: body.change && {
        ...body.change,
        change: showChangeOutcome(body.change.change, visible),
      },
    };
  }, readSnapshot);
}

function canReadDependency(
  db: Database,
  caller: Caller,
  task: TaskRef,
  blocker: TaskRef,
) {
  return db.transaction(
    async (tx) =>
      (await locateCurrentTask(tx, caller, task)) !== null &&
      (await locateCurrentTask(tx, caller, blocker)) !== null,
    readSnapshot,
  );
}

export function registerTaskRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, now }: AppDependencies,
): void {
  app.openapi(reorderTaskRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { key } = c.req.valid("param");
    const result = await db.transaction((tx) =>
      reorderTask(tx, auth.caller, key, c.req.valid("json")),
    );
    return "problem" in result
      ? problem(c, result.problem)
      : c.json(result, 200);
  });

  app.openapi(listAgentTasksRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const query = c.req.valid("query");
    const page = await listAgentTasks(db, auth.caller, query, now());
    if ("problem" in page) return problem(c, page.problem);
    return c.json(page, 200);
  });

  app.openapi(
    previewWorkspaceViewRoute,
    async (c) => {
      const auth = visiting(authorize(c, "read"));
      if ("denied" in auth) return auth.denied;
      const { filter, timeZone, statusType, ...options } = c.req.valid("json");
      const preview = { filter, timeZone, statusType };
      const query = { ...options, statusType, archived: false, preview };
      const page = await listTasks(db, auth.caller, query, now());
      if ("problem" in page) {
        if (page.problem !== "validation") return problem(c, page.problem);
        const errors = page.errors.map((e) => ({ ...e, in: "body" as const }));
        return problem(c, "validation", { errors });
      }
      return c.json({ ...page, data: page.data.map(withTeamId) }, 200);
    },
    (result, c) => {
      if (result.success) return;
      const error = validationProblem(result.target, result.error);
      return error.errors.some((e) => e.pointer.startsWith("/filter/"))
        ? problem(c, "view-filter-unsupported", {
            detail: "Reload to use this view.",
          })
        : problem(c, "validation", error);
    },
  );

  app.openapi(withTeamQuery(listTasksRoute), async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const page = await listTasks(db, auth.caller, c.req.valid("query"), now());
    if ("problem" in page) {
      return page.problem === "validation"
        ? problem(c, "validation", { errors: page.errors })
        : problem(c, page.problem);
    }
    return c.json({ ...page, data: page.data.map(withTeamId) }, 200);
  });

  app.openapi(withTeamQuery(listTaskSpansRoute), async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const query = c.req.valid("query");
    const others = query.ids
      ? Object.keys(c.req.query()).filter((name) => !/^(ids|since)$/.test(name))
      : [];
    if (others.length > 0) {
      const detail = "Leave this out when `ids` is given.";
      const errors = others.map((name) => {
        return { in: "query" as const, pointer: `/${name}`, detail };
      });
      return problem(c, "validation", { errors });
    }
    const page = await listTaskSpans(db, auth.caller, query, now());
    if (!("problem" in page)) return c.json(page, 200);
    return page.problem === "validation"
      ? problem(c, "validation", { errors: page.errors })
      : problem(c, page.problem);
  });

  app.openapi(getAgentTaskCountsRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    return c.json(one(await agentTaskCounts(db, auth.caller)), 200, {
      "Cache-Control": "no-store",
    });
  });

  app.openapi(getTaskRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const found = await taskDetail(db, auth.caller, c.req.valid("param").ref);
    if (!found) return problem(c, "not-found");
    const include = new Set(c.req.valid("query").include);
    const relay = include.has("relay")
      ? await changeItemsOf(db, found.id, true, auth.caller)
      : undefined;
    if (relay === null) return problem(c, "not-found");
    const discussion = include.has("comments")
      ? await latestDiscussion(db, found.id, auth.caller)
      : undefined;
    if (discussion === null) return problem(c, "not-found");
    const readsHandoff =
      discussion !== undefined ||
      (found.holderId === auth.caller.actor.id &&
        found.archivedAt === null &&
        found.completedAt === null &&
        found.canceledAt === null);
    const handoff = readsHandoff
      ? await currentHandoffOf(db, found.id, auth.caller)
      : {};
    const detail: TaskDetail = {
      ...withTeamId(found),
      related: (await relatedTasksOf(db, auth.caller, found.id)).map(
        withTeamId,
      ),
      ...(handoff.currentHandoff
        ? { currentHandoff: handoff.currentHandoff }
        : {}),
      ...(relay !== undefined ? { relay } : {}),
      ...(include.has("graph")
        ? {
            graph: withGraphTeamIds(
              await graphAround(db, auth.caller, found.id, {
                direction: "both",
                depth: 1,
                edges: GraphEdgeKind.options,
              }),
            ),
          }
        : {}),
      ...(discussion !== undefined
        ? {
            ...discussion,
            ...(handoff.sentHandoffId
              ? { sentHandoffId: handoff.sentHandoffId }
              : {}),
          }
        : {}),
      ...(include.has("pullRequests")
        ? { pullRequests: linksInOrder(await linksOf(db, found.id)) }
        : {}),
    };
    return c.json(detail, 200, { ETag: etag(found.version) });
  });

  app.openapi(getTaskTimelineRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const located = await locateTask(db, auth.caller, c.req.valid("param").ref);
    if (!located) return problem(c, "not-found");
    const lastSeq = await newestTaskEventSeq(db, located.id);
    const data = c.req.valid("query").relay
      ? await changeItemsOf(db, located.id, true, auth.caller)
      : await timelineOf(db, located.id, auth.caller);
    if (!data) return problem(c, "not-found");
    return c.json({ data, lastSeq }, 200);
  });

  const createWithTeam = withTeamBody(createTaskRoute, "projectId", "teamId");
  app.openapi(createWithTeam, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const request = c.req.valid("json");
    const run = await transactIdempotently(
      db,
      idempotencyRequest(
        c,
        actor.id,
        c.req.valid("header")["idempotency-key"],
        request,
      ),
      (tx) => createTask(tx, auth.caller, request),
      (write) => ({ status: 201, body: writeResult(write) }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const body = await showWriteResult(
      db,
      auth.caller,
      TaskWriteResult.parse(run.response.body),
      run.replayed,
    );
    if (!body) return problem(c, "not-found");
    return c.json(body, 201, answerHeaders(body.task.version, run.replayed));
  });

  const updateWithTeam = withTeamBody(updateTaskRoute, "projectId", "teamId");
  app.openapi(updateWithTeam, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const { ref } = c.req.valid("param");
    const { "idempotency-key": key, "if-match": ifMatch } =
      c.req.valid("header");
    const patch = c.req.valid("json");
    const run = await transactIdempotently(
      db,
      idempotencyRequest(c, actor.id, key, patch, ifMatch),
      (tx) => updateTask(tx, auth.caller, ref, patch, expectedVersion(ifMatch)),
      (write) => ({ status: 200, body: writeResult(write) }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const body = await showWriteResult(
      db,
      auth.caller,
      TaskWriteResult.parse(run.response.body),
      run.replayed,
      [
        ...(patch.duplicateOf ? [patch.duplicateOf] : []),
        ...(patch.related ?? []),
        ...(patch.removeRelated ?? []),
      ],
    );
    if (!body) return problem(c, "not-found");
    return c.json(body, 200, answerHeaders(body.task.version, run.replayed));
  });

  for (const [route, archived] of [
    [archiveTaskRoute, true],
    [restoreTaskRoute, false],
  ] as const) {
    app.openapi(route, async (c) => {
      const auth = authorizeWrite(c, "tasks:write");
      if ("denied" in auth) return auth.denied;
      const { actor } = auth.caller;
      const { ref } = c.req.valid("param");
      const run = await transactIdempotently(
        db,
        idempotencyRequest(
          c,
          actor.id,
          c.req.valid("header")["idempotency-key"],
          null,
        ),
        (tx) => setTaskArchived(tx, auth.caller, ref, archived),
        (task) => ({ status: 200, body: task }),
      );
      if (run.outcome !== "answered") return unanswered(c, run);
      const shown = await showWriteResult(
        db,
        auth.caller,
        { task: Task.parse(run.response.body), change: null },
        run.replayed,
      );
      if (!shown) return problem(c, "not-found");
      const { task: body } = shown;
      return c.json(body, 200, answerHeaders(body.version, run.replayed));
    });
  }

  app.openapi(setTaskArchiveStateRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { caller } = auth;
    const { ref } = c.req.valid("param");
    const { "idempotency-key": key, "if-match": ifMatch } =
      c.req.valid("header");
    const request = c.req.valid("json");
    const version = expectedVersion(ifMatch);
    const run = await transactIdempotently(
      db,
      idempotencyRequest(c, caller.actor.id, key, request, ifMatch),
      (tx) => setTaskArchiveState(tx, caller, ref, request.archived, version),
      (body) => ({ status: 200, body }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const { task, changed } = TaskArchiveState.parse(run.response.body);
    const stored = { task, change: null };
    const shown = await showWriteResult(db, caller, stored, run.replayed);
    if (!shown) return problem(c, "not-found");
    const headers = answerHeaders(shown.task.version, run.replayed);
    return c.json({ task: shown.task, changed }, 200, headers);
  });

  app.openapi(getTaskGraphRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const root = await locateTask(db, auth.caller, c.req.valid("param").ref);
    if (!root) return problem(c, "not-found");
    return c.json(
      withGraphTeamIds(
        await graphAround(db, auth.caller, root.id, c.req.valid("query")),
      ),
      200,
    );
  });

  app.openapi(createDependencyRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const { ref } = c.req.valid("param");
    const request = c.req.valid("json");
    const run = await transactIdempotently(
      db,
      idempotencyRequest(
        c,
        actor.id,
        c.req.valid("header")["idempotency-key"],
        request,
      ),
      (tx) => editPair(tx, auth.caller, ref, request.blockerId, linkTasks),
      ({ dependency, created }) => ({
        status: created ? 201 : 200,
        body: dependency,
      }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const body = Dependency.parse(run.response.body);
    if (
      run.replayed &&
      !(await canReadDependency(
        db,
        auth.caller,
        body.blockedId,
        body.blockerId,
      ))
    )
      return problem(c, "not-found");
    return c.json(
      body,
      run.response.status === 201 ? 201 : 200,
      replayHeaders(run.replayed),
    );
  });

  app.openapi(deleteDependencyRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const { ref, blockerRef } = c.req.valid("param");
    const run = await transactIdempotently(
      db,
      idempotencyRequest(
        c,
        actor.id,
        c.req.valid("header")["idempotency-key"],
        null,
      ),
      (tx) => editPair(tx, auth.caller, ref, blockerRef, unlinkTasks),
      () => ({ status: 204, body: null }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    if (
      run.replayed &&
      !(await canReadDependency(db, auth.caller, ref, blockerRef))
    )
      return problem(c, "not-found");
    return c.body(null, 204, replayHeaders(run.replayed));
  });
}
