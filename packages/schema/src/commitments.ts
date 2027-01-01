import { createRoute, z } from "@hono/zod-openapi";
import { brandedId } from "./branded-id.ts";
import {
  CreateInitiative,
  Initiative,
  listInitiativesRoute,
} from "./initiatives.ts";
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

export const CommitmentId = brandedId("CommitmentId");
export type CommitmentId = z.infer<typeof CommitmentId>;

const { goal } = CreateInitiative.shape;
const { etag } = Initiative.shape;
export const commitmentAudience =
  "Everyone who can open the project, now or later, reads it. It can never be edited or deleted.";

export const Commitment = z
  .object({
    id: CommitmentId,
    outcomeId: OutcomeId,
    text: z.string().openapi({ description: "Markdown." }),
    settlement: z.string().nullable().openapi({
      description: "How it was settled, in Markdown. `null` while it is open.",
    }),
    etag,
  })
  .openapi("Commitment");
export type Commitment = z.infer<typeof Commitment>;

export const CommitmentList = page(Commitment)
  .extend({ etag })
  .openapi("CommitmentList");
export type CommitmentList = z.infer<typeof CommitmentList>;

export const CreateCommitment = z
  .strictObject({
    text: goal.describe(
      `What the project itself commits to, in Markdown and in its own words. ${commitmentAudience}`,
    ),
  })
  .openapi("CreateCommitment");

export const SettleCommitment = z
  .strictObject({
    settlement: goal.describe(
      `How the commitment ended and why, in Markdown. ${commitmentAudience}`,
    ),
  })
  .openapi("SettleCommitment");

const errors = refusals("The project or commitment is unknown or hidden.");
const ofProject = {
  path: "/api/v1/outcomes/{id}/commitments",
  ...planning,
} as const;
const { params } = listInitiativesRoute.request;

export const listCommitmentsRoute = createRoute({
  ...ofProject,
  method: "get",
  operationId: "listCommitments",
  description:
    "Lists the commitments of a project, newest first, open and settled ones.",
  request: {
    params,
    query: PageQuery.extend({
      state: z
        .enum(["open", "settled"])
        .optional()
        .describe("Keeps only the open or only the settled commitments."),
    }),
  },
  responses: {
    ...errors,
    200: answer(
      "A page of commitments. The `etag` covers all commitments of the project and stays when one is settled.",
      CommitmentList,
    ),
  },
});

export const createCommitmentRoute = createRoute({
  ...ofProject,
  method: "post",
  operationId: "createCommitment",
  description: `Writes down what a project itself commits to. ${commitmentAudience} The commitment stays when other teams, projects, initiatives or tasks are deleted, and changes no task and no count. Needs the \`read\` and \`tasks:write\` scopes.`,
  request: {
    params,
    headers: writeHeaders(
      "commitment",
      "The `etag` of the project's list of commitments.",
    ),
    body: { required: true, ...json(CreateCommitment) },
  },
  responses: {
    201: answer("The commitment.", Commitment),
    ...errors,
    ...writeRefusals("List the commitments", "outcome-archived"),
  },
});

export const getCommitmentRoute = createRoute({
  ...planning,
  method: "get",
  path: "/api/v1/outcomes/{id}/commitments/{commitmentId}",
  operationId: "getCommitment",
  description: "Gets one commitment of a project.",
  request: { params: params.extend({ commitmentId: CommitmentId }) },
  responses: { ...errors, 200: answer("The commitment.", Commitment) },
});

export const settleCommitmentRoute = createRoute({
  ...planning,
  method: "post",
  path: "/api/v1/outcomes/{id}/commitments/{commitmentId}/settle",
  operationId: "settleCommitment",
  description: `Settles an open commitment, once, with a settlement. ${commitmentAudience} The text of the commitment stays. Needs the \`read\` and \`tasks:write\` scopes.`,
  request: {
    params: getCommitmentRoute.request.params,
    headers: writeHeaders("commitment", "The `etag` of the commitment."),
    body: { required: true, ...json(SettleCommitment) },
  },
  responses: {
    ...errors,
    200: answer("The commitment.", Commitment),
    ...writeRefusals(
      "Get the commitment",
      "outcome-archived, commitment-settled",
    ),
  },
});
