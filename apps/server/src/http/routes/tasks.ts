import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  archiveTaskRoute,
  createDependencyRoute,
  createTaskRoute,
  Dependency,
  deleteDependencyRoute,
  GraphEdgeKind,
  getTaskGraphRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listTasksRoute,
  restoreTaskRoute,
  Task,
  type TaskDetail,
  type TaskRef,
  TaskWriteResult,
  updateTaskRoute,
  withGraphTeamIds,
  withTeamId,
} from "@resolay/schema";
import { type Database, readSnapshot } from "../../db/client.ts";
import { holdPair, linkTasks, unlinkTasks } from "../../db/dependencies.ts";
import { graphAround } from "../../db/graph.ts";
import {
  outcomeVisibility,
  showChangeOutcome,
  showTaskOutcome,
} from "../../db/outcome-visibility.ts";
import { linksOf } from "../../db/pull-requests.ts";
import {
  createTask,
  findTask,
  listTasks,
  locateCurrentTask,
  locateTask,
  setTaskArchived,
  updateTask,
} from "../../db/tasks.ts";
import {
  changeItemsOf,
  latestDiscussion,
  timelineOf,
} from "../../db/timeline.ts";
import { linksInOrder } from "../../domain/pull-requests.ts";
import type { TaskWrite } from "../../domain/tasks.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorizeVisit,
  authorizeWrite,
  type Caller,
} from "../caller.ts";
import {
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  unanswered,
} from "../idempotency.ts";
import { problem } from "../problem.ts";
import { withTeamBody, withTeamQuery } from "../team-input.ts";

const etag = (version: number) => `"${version}"`;

function expectedVersion(ifMatch: string | undefined): number | null {
  if (ifMatch === undefined || ifMatch === "*") return null;
  return Number(ifMatch.slice(1, -1));
}

function writeResult({ task, change, handoff }: TaskWrite): TaskWriteResult {
  return { task, change: change && { kind: "change", change, handoff } };
}

function answerHeaders(version: number, replayed: boolean) {
  return { ETag: etag(version), ...replayHeaders(replayed) };
}

async function showWriteResult(
  db: Database,
  caller: Caller,
  stored: TaskWriteResult,
  replayed: boolean,
): Promise<TaskWriteResult | null> {
  const body = { ...stored, task: withTeamId(stored.task) };
  const projectReferences =
    body.task.outcomeId || body.change?.change.changes.outcomeId;
  if (!replayed && !projectReferences) return body;
  return db.transaction(async (tx) => {
    if (replayed && !(await locateCurrentTask(tx, caller, body.task.id)))
      return null;
    if (!projectReferences) return body;
    const visible = await outcomeVisibility(tx, caller);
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
  { db }: AppDependencies,
): void {
  app.openapi(withTeamQuery(listTasksRoute), async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const page = await listTasks(db, auth.caller, c.req.valid("query"));
    if ("problem" in page) {
      return page.problem === "validation"
        ? problem(c, "validation", { errors: page.errors })
        : problem(c, page.problem);
    }
    return c.json({ ...page, data: page.data.map(withTeamId) }, 200);
  });

  app.openapi(getTaskRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const found = await findTask(db, auth.caller, c.req.valid("param").ref);
    if (!found) return problem(c, "not-found");
    const include = new Set(c.req.valid("query").include);
    const detail: TaskDetail = {
      ...withTeamId(found),
      ...(include.has("relay")
        ? { relay: await changeItemsOf(db, found.id, true, auth.caller) }
        : {}),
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
      ...(include.has("comments")
        ? { comments: await latestDiscussion(db, found.id) }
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
    const data = c.req.valid("query").relay
      ? await changeItemsOf(db, located.id, true, auth.caller)
      : await timelineOf(db, located.id, auth.caller);
    return c.json({ data }, 200);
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
    const headers = c.req.valid("header");
    const patch = c.req.valid("json");
    const run = await transactIdempotently(
      db,
      idempotencyRequest(c, actor.id, headers["idempotency-key"], patch),
      (tx) =>
        updateTask(
          tx,
          auth.caller,
          ref,
          patch,
          expectedVersion(headers["if-match"]),
        ),
      (write) => ({ status: 200, body: writeResult(write) }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const body = await showWriteResult(
      db,
      auth.caller,
      TaskWriteResult.parse(run.response.body),
      run.replayed,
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
      async (tx) => {
        const { blockerId } = request;
        const caller = await holdPair(tx, auth.caller, ref, blockerId);
        return caller
          ? linkTasks(tx, caller, ref, blockerId)
          : { refusal: { problem: "not-found" as const } };
      },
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
      async (tx) => {
        const caller = await holdPair(tx, auth.caller, ref, blockerRef);
        return caller
          ? unlinkTasks(tx, caller, ref, blockerRef)
          : { refusal: { problem: "not-found" as const } };
      },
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
