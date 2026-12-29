import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  Comment,
  createCommentRoute,
  deleteCommentRoute,
  listCommentsRoute,
  reopenCommentRoute,
  resolveCommentRoute,
  setCommentReactionRoute,
  updateCommentRoute,
} from "@resolay/schema";
import {
  addComment,
  changeCommentResolution,
  commentsAfter,
  retractComment,
  reviseComment,
  setCommentReaction,
  shownRow,
} from "../../db/comments.ts";
import { reactionsForComments } from "../../db/reactions.ts";
import { locateCurrentTask } from "../../db/tasks.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeVisit, authorizeWrite } from "../caller.ts";
import {
  expectedTag,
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
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const query = c.req.valid("query");
    const start = decodeCursor(query.cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await commentsAfter(
      db,
      auth.caller,
      c.req.valid("param").ref,
      query,
      start.after,
    );
    if (!rows) return problem(c, "not-found");
    const liveIds = rows
      .slice(0, query.limit)
      .filter((row) => row.deletedAt === null)
      .map((row) => row.id);
    const reactions = await reactionsForComments(
      db,
      liveIds,
      auth.caller.actor.id,
    );
    return c.json(
      pageOf(rows, query.limit, (row) =>
        shownRow(row, reactions.get(row.id) ?? []),
      ),
      200,
    );
  });

  app.openapi(createCommentRoute, async (c) => {
    const auth = authorizeWrite(c, "comments:write");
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
      (tx) => addComment(tx, auth.caller, ref, request),
      ({ comment }) => ({
        status: 201,
        body: { ...comment, reactions: [] },
      }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const body = Comment.parse(run.response.body);
    if (
      run.replayed &&
      !(await locateCurrentTask(db, auth.caller, body.taskId))
    )
      return problem(c, "not-found");
    return c.json(body, 201, replayHeaders(run.replayed));
  });

  app.openapi(updateCommentRoute, async (c) => {
    const auth = authorizeWrite(c, "comments:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const { body } = c.req.valid("json");
    const expected = expectedTag(c.req.valid("header")["if-match"]);
    const done = await transactRefusable(db, (tx) =>
      reviseComment(tx, auth.caller, id, body, expected),
    );
    if ("result" in done) return c.json(done.result.comment, 200);
    const { refusal } = done;
    if (refusal.problem === "precondition-failed")
      return problem(c, refusal.problem, {
        title: "The comment changed since the edit in If-Match",
        comment: refusal.comment,
      });
    return problem(c, refusal.problem);
  });

  app.openapi(deleteCommentRoute, async (c) => {
    const auth = authorizeWrite(c, "comments:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const done = await transactRefusable(db, (tx) =>
      retractComment(tx, auth.caller, id),
    );
    if ("refusal" in done) return problem(c, done.refusal.problem);
    return c.body(null, 204);
  });

  for (const [route, resolved] of [
    [resolveCommentRoute, true],
    [reopenCommentRoute, false],
  ] as const)
    app.openapi(route, async (c) => {
      const auth = authorizeWrite(c, "comments:write");
      if ("denied" in auth) return auth.denied;
      const { id } = c.req.valid("param");
      const done = await transactRefusable(db, (tx) =>
        changeCommentResolution(tx, auth.caller, id, resolved),
      );
      if ("refusal" in done) return problem(c, done.refusal.problem);
      const { resolvedById, resolvedAt } = done.result.comment;
      return c.json(
        { id: done.result.comment.id, resolvedById, resolvedAt },
        200,
      );
    });

  app.openapi(setCommentReactionRoute, async (c) => {
    const auth = authorizeWrite(c, "comments:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const done = await transactRefusable(db, (tx) =>
      setCommentReaction(tx, auth.caller, id, c.req.valid("json")),
    );
    if ("refusal" in done) return problem(c, done.refusal.problem);
    return c.json(done.result, 200);
  });
}
