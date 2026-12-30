import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  humansOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { Status } from "./statuses.ts";

export const maxFavorites = 50;

export const FavoriteId = brandedId("FavoriteId");
export type FavoriteId = z.infer<typeof FavoriteId>;

const type = z.enum(["team", "view", "outcome", "task"]).openapi({
  description: "`outcome` is a project, as in `/api/v1/outcomes`.",
});

export const Favorite = z
  .object({
    id: FavoriteId,
    type,
    targetId: z.uuid(),
    name: z.string().openapi({ description: "The name it has now." }),
    path: z.string().openapi({
      description: "Its page in the web app, such as `/tasks/ENG-42`.",
    }),
    status: Status.pick({ type: true, color: true }).nullable().openapi({
      description: "The status of a task, and null for the other types.",
    }),
    archivedAt: z.iso.datetime().nullable(),
  })
  .openapi("Favorite");
export type Favorite = z.infer<typeof Favorite>;

export const CreateFavorite = z
  .strictObject({ type, id: z.uuid().toLowerCase() })
  .openapi("CreateFavorite");
export type CreateFavorite = z.infer<typeof CreateFavorite>;

export const MoveFavorite = z
  .union([
    z.strictObject({ before: FavoriteId }),
    z.strictObject({ after: FavoriteId }),
  ])
  .openapi("MoveFavorite");
export type MoveFavorite = z.infer<typeof MoveFavorite>;

const path = "/api/v1/favorites";
const request = { params: z.object({ id: FavoriteId }) };
const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});
const errors = {
  400: validationResponse,
  401: unauthenticatedResponse,
  403: humansOnlyResponse,
};

export const listFavoritesRoute = createRoute({
  method: "get",
  path,
  operationId: "listFavorites",
  request: {
    query: z.object({ workspaceViews: z.enum(["true", "false"]).optional() }),
  },
  security: authenticated,
  responses: {
    200: {
      description: "The caller's own favorites that they can read, in order.",
      ...json(z.object({ data: z.array(Favorite) })),
    },
    ...errors,
  },
});

export const createFavoriteRoute = createRoute({
  method: "post",
  path,
  operationId: "createFavorite",
  security: authenticated,
  request: { body: { required: true, ...json(CreateFavorite) } },
  responses: {
    200: { description: "It was a favorite already.", ...json(Favorite) },
    201: { description: "The new last favorite.", ...json(Favorite) },
    ...errors,
    404: problemResponse("Nothing with this ID is visible to the caller."),
    409: problemResponse("too-many-favorites"),
  },
});

export const moveFavoriteRoute = createRoute({
  method: "patch",
  path: `${path}/{id}`,
  operationId: "moveFavorite",
  security: authenticated,
  request: { ...request, body: { required: true, ...json(MoveFavorite) } },
  responses: {
    200: { description: "The moved favorite.", ...json(Favorite) },
    ...errors,
    404: problemResponse("One of the two is not in the caller's list."),
  },
});

export const deleteFavoriteRoute = createRoute({
  method: "delete",
  path: `${path}/{id}`,
  operationId: "deleteFavorite",
  security: authenticated,
  request,
  responses: {
    204: { description: "The caller has no such favorite any more." },
    404: problemResponse("The team of this favorite is unavailable."),
    ...errors,
  },
});
