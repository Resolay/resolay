import {
  createCommitmentRoute,
  getCommitmentRoute,
  listCommitmentsRoute,
  settleCommitmentRoute,
} from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  inputAs,
  only,
  paging,
  savedOnce,
  text,
} from "./command-input.ts";

export const commitmentUsage = `
  A commitment is what a project itself promises. Everyone who can open the
  project, now or later, reads its text and its settlement, and nobody can edit
  or delete them.
  resolay commitment list --project ID [--state open|settled] [--limit N]
                          [--cursor CURSOR]
  resolay commitment get ID --project ID
  resolay commitment create --project ID --idempotency-key KEY --if-match ETAG
                            < commitment.json
  resolay commitment settle ID --project ID --idempotency-key KEY
                            --if-match ETAG < settlement.json`;

const project = { project: text };
const write = { ...project, "idempotency-key": text, "if-match": text };

function listCommitments(args: string[]): Call {
  const { values } = argumentsOf({
    args,
    options: { ...project, state: text, ...paging },
  });
  const { project: id, ...given } = values;
  const params = checked(listCommitmentsRoute.request.params, { id });
  const query = checked(listCommitmentsRoute.request.query, given);
  return (client) => client.request(listCommitmentsRoute, { params, query });
}

const oneOf = (id: string | undefined, positionals: string[]) =>
  checked(getCommitmentRoute.request.params, {
    id,
    commitmentId: only("ID", positionals),
  });

function getCommitment(args: string[]): Call {
  const { values, positionals } = argumentsOf({
    args,
    options: project,
    allowPositionals: true,
  });
  const params = oneOf(values.project, positionals);
  return (client) => client.request(getCommitmentRoute, { params });
}

async function createCommitment(args: string[]): Promise<Call> {
  const { values } = argumentsOf({ args, options: write });
  const { request } = createCommitmentRoute;
  const params = checked(request.params, { id: values.project });
  const headers = checked(request.headers, values);
  const body = await inputAs(request.body);
  return (client) =>
    savedOnce(client, createCommitmentRoute, { params, headers, body });
}

async function settleCommitment(args: string[]): Promise<Call> {
  const { values, positionals } = argumentsOf({
    args,
    options: write,
    allowPositionals: true,
  });
  const params = oneOf(values.project, positionals);
  const { request } = settleCommitmentRoute;
  const headers = checked(request.headers, values);
  const body = await inputAs(request.body);
  return (client) =>
    savedOnce(client, settleCommitmentRoute, { params, headers, body });
}

export const commitmentCommands = [
  ["commitment list", listCommitments],
  ["commitment get", getCommitment],
  ["commitment create", createCommitment],
  ["commitment settle", settleCommitment],
] as const;
