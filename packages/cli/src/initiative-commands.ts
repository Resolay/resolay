import {
  createInitiativeRoute,
  getInitiativeRoute,
  listInitiativesRoute,
  planningNotice,
} from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  inputAs,
  onlyId,
  text,
} from "./command-input.ts";

export const initiativeUsage = `
  ${planningNotice}
  Everyone who can open the home project, now or later, sees an initiative's
  name, goal, owner and target date.
  resolay initiative list --project ID
  resolay initiative get ID
  resolay initiative create --project ID --idempotency-key KEY --if-match ETAG
                            < initiative.json`;

function listInitiatives(args: string[]): Call {
  const { values } = argumentsOf({ args, options: { project: text } });
  const params = checked(listInitiativesRoute.request.params, {
    id: values.project,
  });
  return (client) => client.request(listInitiativesRoute, { params });
}

function getInitiative(args: string[]): Call {
  const { positionals } = argumentsOf({ args, allowPositionals: true });
  const params = checked(
    getInitiativeRoute.request.params,
    onlyId(positionals),
  );
  return (client) => client.request(getInitiativeRoute, { params });
}

async function createInitiative(args: string[]): Promise<Call> {
  const { values } = argumentsOf({
    args,
    options: { project: text, "idempotency-key": text, "if-match": text },
  });
  const { request } = createInitiativeRoute;
  const params = checked(request.params, { id: values.project });
  const headers = checked(request.headers, values);
  const body = await inputAs(request.body);
  return (client) =>
    client.request(createInitiativeRoute, { params, headers, body });
}

export const initiativeCommands = [
  ["initiative list", listInitiatives],
  ["initiative get", getInitiative],
  ["initiative create", createInitiative],
] as const;
