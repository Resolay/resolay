import { createRoute, z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { SetReaction } from "./reactions.ts";
import {
  Comment,
  CommentId,
  CommentType,
  IdempotencyKey,
  TaskRef,
} from "./tasks.ts";

export const CommentBody = z.string().trim().min(1).max(20_000).openapi({
  description: "Markdown. `@handle` outside code mentions an actor.",
});

export const CreateComment = z
  .strictObject({
    body: CommentBody,
    type: CommentType.default("comment").openapi({
      description:
        "`comment`, or `agent_progress` for an agent's progress report. A `handoff` note is written only with its hand-off, as the `handoffNote` of a task write.",
    }),
    parentId: z.nullable(CommentId).default(null).openapi({
      description: "The comment this one answers, on the same task.",
    }),
  })
  .openapi("CreateComment");
export type CreateComment = z.infer<typeof CreateComment>;

export const UpdateComment = z
  .strictObject({ body: CommentBody })
  .openapi("UpdateComment", {
    description: "A comment keeps its type and its change.",
  });
export type UpdateComment = z.infer<typeof UpdateComment>;

export const CommentIfMatch = z
  .string()
  .regex(/^(\*|"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z")$/, {
    error: "Use the comment's editedAt, or its createdAt, in quotes, or *.",
  })
  .openapi({
    description:
      "The `editedAt` of the comment the client last saw, or its `createdAt` when `editedAt` is null, in double quotes. A comment edited since answers 412.",
  });

export const CommentListQuery = PageQuery.extend({
  type: CommentType.optional().openapi({
    description: "Keeps the comments of this type.",
  }),
});
export type CommentListQuery = z.infer<typeof CommentListQuery>;

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

const taskParams = z.object({ ref: TaskRef });
const commentParams = z.object({ id: CommentId });
const taskNotFound = problemResponse("No such task is visible to the caller.");
const commentNotFound = problemResponse(
  "No such comment is on a task visible to the caller.",
);
const notTheAuthor = problemResponse(
  "Only the author changes a comment. Or the credentials lack the `comments:write` scope, or the origin does not match.",
);

export const listCommentsRoute = createRoute({
  method: "get",
  path: "/api/v1/tasks/{ref}/comments",
  operationId: "listComments",
  security: authenticated,
  request: { params: taskParams, query: CommentListQuery },
  responses: {
    200: {
      description:
        "The task's comments, oldest first. Deleted comments stay with an empty body.",
      ...json(page(Comment)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: taskNotFound,
  },
});

export const createCommentRoute = createRoute({
  method: "post",
  path: "/api/v1/tasks/{ref}/comments",
  operationId: "createComment",
  security: authenticated,
  request: {
    params: taskParams,
    headers: z.object({ "idempotency-key": IdempotencyKey.optional() }),
    body: { required: true, ...json(CreateComment) },
  },
  responses: {
    201: {
      description:
        "The comment. `comment.created` lists the actors it mentions.",
      ...json(Comment),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "`agent-progress-agents-only`: only agents post `agent_progress`. Or the credentials lack the `comments:write` scope, or the origin does not match.",
    ),
    404: taskNotFound,
    409: problemResponse(
      "A request with the same `Idempotency-Key` is still running.",
    ),
    422: problemResponse(
      "`handoff-needs-change`: a handoff note is written with its hand-off. `comment-parent-not-on-task`: `parentId` is not a comment of this task. `idempotency-key-reused`: the key came with a different request.",
    ),
  },
});

export const updateCommentRoute = createRoute({
  method: "patch",
  path: "/api/v1/comments/{id}",
  operationId: "updateComment",
  security: authenticated,
  request: {
    params: commentParams,
    headers: z.object({ "if-match": CommentIfMatch.optional() }),
    body: { required: true, ...json(UpdateComment) },
  },
  responses: {
    200: {
      description:
        "The edited comment, with a later `editedAt`. The same body again changes nothing, whatever `If-Match` names.",
      ...json(Comment),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: notTheAuthor,
    404: commentNotFound,
    409: problemResponse("The comment was deleted."),
    412: problemResponse(
      "`If-Match` named an earlier text. The problem carries the current `comment`.",
    ),
  },
});

export const deleteCommentRoute = createRoute({
  method: "delete",
  path: "/api/v1/comments/{id}",
  operationId: "deleteComment",
  security: authenticated,
  request: { params: commentParams },
  responses: {
    204: {
      description:
        "The comment is deleted. It stays in lists and in the timeline with an empty body and `deletedAt` set.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: notTheAuthor,
    404: commentNotFound,
  },
});

export const CommentResolution = z
  .object({
    id: CommentId,
    resolvedById: z.union([ActorId, z.null()]),
    resolvedAt: z.iso.datetime().nullable(),
  })
  .openapi("CommentResolution");
export type CommentResolution = z.infer<typeof CommentResolution>;

const resolutionRoute = (action: "resolve" | "reopen", description: string) =>
  createRoute({
    method: "post",
    path: `/api/v1/comments/{id}/${action}`,
    operationId: `${action}Comment`,
    security: authenticated,
    request: { params: commentParams },
    responses: {
      200: { description, ...json(CommentResolution) },
      400: validationResponse,
      401: unauthenticatedResponse,
      403: missingScopeResponse,
      404: commentNotFound,
      409: problemResponse("The comment was deleted."),
      422: problemResponse("`comment-not-thread`: a reply or a hand-off note."),
    },
  });

export const resolveCommentRoute = resolutionRoute(
  "resolve",
  "The comment's ID with `resolvedById` and `resolvedAt` set. Idempotent.",
);
export const reopenCommentRoute = resolutionRoute(
  "reopen",
  "The comment's ID with `resolvedById` and `resolvedAt` cleared. Idempotent.",
);

export const setCommentReactionRoute = createRoute({
  method: "put",
  path: "/api/v1/comments/{id}/reactions",
  operationId: "setCommentReaction",
  security: authenticated,
  request: {
    params: commentParams,
    body: { required: true, ...json(SetReaction) },
  },
  responses: {
    200: {
      description:
        "The comment with its current reactions. Repeating the same request changes nothing.",
      ...json(Comment),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: commentNotFound,
    409: problemResponse("The comment was deleted."),
  },
});
