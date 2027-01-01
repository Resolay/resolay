import {
  CommitmentId,
  CreateCommitment,
  commitmentAudience,
  createCommitmentRoute,
  getCommitmentRoute,
  listCommitmentsRoute,
  OutcomeId,
  SettleCommitment,
  settleCommitmentRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { z } from "zod";
import { outcomeId } from "./milestones.ts";
import {
  type Answer,
  plannedWrite,
  type Register,
  writeInput,
} from "./planned-writes.ts";

export const commitmentToolScopes = {
  list_commitments: "read",
  get_commitment: "read",
  create_commitment: "tasks:write",
  settle_commitment: "tasks:write",
} as const;

const one = {
  outcomeId,
  commitmentId: CommitmentId.describe("A commitment ID from list_commitments."),
};
const again =
  "After a lost answer or a 5xx other than planning-suspended, repeat the same call with the same idempotencyKey. A 404 on a repeat means that you can no longer open it, although it may be saved.";

export function registerCommitmentTools(
  register: Register<keyof typeof commitmentToolScopes>,
  answer: Answer,
  client: Client,
  signal: AbortSignal,
): void {
  register(
    "list_commitments",
    {
      description:
        "List what a project itself has committed to, newest first. `settlement` is null while a commitment is open. Pass `state` for only the open or only the settled ones, and the `etag` of the answer to create_commitment.",
      inputSchema: z.strictObject({
        outcomeId,
        ...listCommitmentsRoute.request.query.shape,
      }),
    },
    ({ outcomeId: id, ...query }) => {
      const options = { params: { id }, query, signal };
      return answer(() => client.request(listCommitmentsRoute, options));
    },
  );

  register(
    "get_commitment",
    {
      description: "Get a commitment of a project by its ID.",
      inputSchema: z.strictObject(one),
    },
    ({ outcomeId: id, commitmentId }) => {
      const options = { params: { id, commitmentId }, signal };
      return answer(() => client.request(getCommitmentRoute, options));
    },
  );

  register(
    "create_commitment",
    {
      description: `Write down what a project itself commits to, so that it stays when other teams, projects or tasks are deleted. ${commitmentAudience} Do this only when you were asked to. Leave out facts from private teams and IDs of other work. ${again} After a 412, call list_commitments again before you decide.`,
      inputSchema: z.strictObject({
        outcomeId,
        ...CreateCommitment.shape,
        ...writeInput(
          "The etag of the whole list_commitments answer, unchanged, with its quotes.",
        ),
      }),
    },
    ({ outcomeId: id, text, ...sent }) => {
      const { options, save } = plannedWrite(answer, sent, signal);
      const creation = { ...options, params: { id }, body: { text } };
      return save(() => client.request(createCommitmentRoute, creation));
    },
  );

  register(
    "settle_commitment",
    {
      description: `Settle an open commitment of a project, once, with a settlement. ${commitmentAudience} Do this only when you were asked to, and leave out facts from private teams. ${again} After a 412, call get_commitment again before you decide.`,
      inputSchema: z.strictObject({
        ...one,
        ...SettleCommitment.shape,
        ...writeInput(
          "The etag of the commitment, unchanged, with its quotes.",
        ),
      }),
    },
    ({ outcomeId: id, commitmentId, settlement, ...sent }) => {
      const { options, save } = plannedWrite(answer, sent, signal);
      const params = { id, commitmentId };
      const step = { ...options, params, body: { settlement } };
      return save(() => client.request(settleCommitmentRoute, step));
    },
  );
}

export const commitmentTemplate = (client: Client) => ({
  kind: "outcomes",
  suffix: "/commitments",
  label: "Commitments of a Project",
  description:
    "The first 200 commitments of a project, newest first, open and settled.",
  id: OutcomeId,
  read: (id: string, signal: AbortSignal) =>
    client.request(listCommitmentsRoute, {
      params: { id },
      query: { limit: 200 },
      signal,
    }),
});
