import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  Comment,
  createCommentRoute,
  deleteCommentRoute,
  listCommentsRoute,
  updateCommentRoute,
} from "@resolay/schema";
import {
  addComment,
  commentsAfter,
  retractComment,
  reviseComment,
  shownRow,
} from "../../db/comments.ts";
import { locateCurrentTask } from "../../db/tasks.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize } from "../caller.ts";
import {
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  transactRefusable,
  unanswered,
} from "../idempotency.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

export function registerCommentRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listCommentsRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const query = c.req.valid("query");
    const start = decodeCursor(query.cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await commentsAfter(
      db,
      auth.caller.actor,
      c.req.valid("param").ref,
      query,
      start.after,
    );
    if (!rows) return problem(c, "not-found");
    return c.json(pageOf(rows, query.limit, shownRow), 200);
  });

  app.openapi(createCommentRoute, async (c) => {
    const auth = authorize(c, "comments:write");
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
      (tx) => addComment(tx, actor, ref, request),
      ({ comment }) => ({ status: 201, body: comment }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const body = Comment.parse(run.response.body);
    if (run.replayed && !(await locateCurrentTask(db, actor, body.taskId)))
      return problem(c, "not-found");
    return c.json(body, 201, replayHeaders(run.replayed));
  });

  app.openapi(updateCommentRoute, async (c) => {
    const auth = authorize(c, "comments:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const { id } = c.req.valid("param");
    const { body } = c.req.valid("json");
    const done = await transactRefusable(db, (tx) =>
      reviseComment(tx, actor, id, body),
    );
    if ("refusal" in done) return problem(c, done.refusal.problem);
    return c.json(done.result.comment, 200);
  });

  app.openapi(deleteCommentRoute, async (c) => {
    const auth = authorize(c, "comments:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const { id } = c.req.valid("param");
    const done = await transactRefusable(db, (tx) =>
      retractComment(tx, actor, id),
    );
    if ("refusal" in done) return problem(c, done.refusal.problem);
    return c.body(null, 204);
  });
}
