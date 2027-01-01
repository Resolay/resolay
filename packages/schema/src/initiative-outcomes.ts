import { createRoute, z } from "@hono/zod-openapi";
import { getInitiativeRoute } from "./initiatives.ts";
import { OutcomeId } from "./outcome-id.ts";
import { PageQuery, page } from "./pagination.ts";
import {
  answer,
  json,
  planning,
  refusals,
  writeHeaders,
  writeRefusals,
} from "./planning.ts";

export const InitiativeOutcome = z
  .object({
    id: OutcomeId.openapi({ description: "The ID of the project." }),
    name: z.string().openapi({ description: "The name of the project." }),
    linked: z.boolean().openapi({
      description: "Whether the initiative can require tasks of the project.",
    }),
    etag: z.string().openapi({
      description:
        "Send it unchanged, with its quotes, as `If-Match`. It changes when the project is linked or unlinked, and when `admin mark-restored` runs after a database restore.",
    }),
  })
  .openapi("InitiativeOutcome");
export type InitiativeOutcome = z.infer<typeof InitiativeOutcome>;

export const InitiativeOutcomeList = page(InitiativeOutcome).openapi(
  "InitiativeOutcomeList",
);
export type InitiativeOutcomeList = z.infer<typeof InitiativeOutcomeList>;

export const SaveInitiativeOutcome = z
  .strictObject({
    linked: z.boolean().openapi({
      description: "`true` links the project and `false` unlinks it.",
    }),
  })
  .openapi("SaveInitiativeOutcome");

const { params } = getInitiativeRoute.request;

export const listInitiativeOutcomesRoute = createRoute({
  ...planning,
  method: "get",
  path: "/api/v1/initiatives/{id}/outcomes",
  operationId: "listInitiativeOutcomes",
  description:
    "Lists the projects linked to an initiative that you can open, its home project included, newest first.",
  request: { params, query: PageQuery },
  responses: {
    200: {
      description: "A page of linked projects.",
      ...json(InitiativeOutcomeList),
    },
    ...refusals("The initiative is unknown or hidden."),
  },
});

const shared = {
  ...planning,
  path: "/api/v1/initiatives/{id}/outcomes/{outcomeId}",
} as const;
const target = params.extend({ outcomeId: OutcomeId });
const responses = {
  ...refusals("The initiative or project is unknown or hidden."),
  200: answer("The project and its link.", InitiativeOutcome),
};

export const getInitiativeOutcomeRoute = createRoute({
  ...shared,
  method: "get",
  operationId: "getInitiativeOutcome",
  description:
    "Gets one project and whether it is linked to the initiative, also before it is linked.",
  request: { params: target },
  responses,
});

export const saveInitiativeOutcomeRoute = createRoute({
  ...shared,
  method: "put",
  operationId: "saveInitiativeOutcome",
  description:
    "Links a project to the initiative, so that its tasks can be required, or unlinks it. Linking gives nobody access to anything. Unlinking keeps the required tasks of the project, which need review until they are in a linked project again or are excluded. Needs the `read` and `tasks:write` scopes.",
  request: {
    params: target,
    headers: writeHeaders("project", "The `etag` of this project's link."),
    body: { required: true, ...json(SaveInitiativeOutcome) },
  },
  responses: {
    ...responses,
    ...writeRefusals(
      "Get the project's link",
      "outcome-archived, initiative-withdrawn, home-outcome-linked",
    ),
  },
});
