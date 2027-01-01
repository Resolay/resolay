import {
  createInitiativeRoute,
  getInitiativeRoute,
  listInitiativesRoute,
  planningNotice,
  replayNotice,
  updateInitiativeRoute,
} from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  flag,
  inputAs,
  onlyId,
  paging,
  text,
} from "./command-input.ts";

export const initiativeUsage = `
  ${planningNotice}
  Everyone who can open the home project, now or later, sees an initiative's
  name, goal, owner and target date.
  resolay initiative list --project ID [--withdrawn] [--limit N]
                            [--cursor CURSOR]
  resolay initiative get ID
  resolay initiative create --project ID --idempotency-key KEY --if-match ETAG
                            < initiative.json
  resolay initiative update ID --idempotency-key KEY --if-match ETAG
                            < changes.json
  To withdraw an initiative, update it with {"withdrawn": true}, and with
  {"withdrawn": false} to reinstate it.`;

function listInitiatives(args: string[]): Call {
  const { values } = argumentsOf({
    args,
    options: { project: text, withdrawn: flag, ...paging },
  });
  const { project: id, withdrawn = false, ...given } = values;
  const params = checked(listInitiativesRoute.request.params, { id });
  const query = checked(listInitiativesRoute.request.query, given);
  return (client) =>
    client.request(listInitiativesRoute, {
      params,
      query: { ...query, withdrawn: withdrawn ? "true" : "false" },
    });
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
  return async (client) => {
    const replayed = {};
    const onReplayed = () => Object.assign(replayed, { notice: replayNotice });
    const options = { params, headers, body, onReplayed };
    const saved = await client.request(createInitiativeRoute, options);
    return { ...saved, ...replayed };
  };
}

async function updateInitiative(args: string[]): Promise<Call> {
  const { values, positionals } = argumentsOf({
    args,
    options: { "idempotency-key": text, "if-match": text },
    allowPositionals: true,
  });
  const { request } = updateInitiativeRoute;
  const params = checked(request.params, onlyId(positionals));
  const headers = checked(request.headers, values);
  const body = await inputAs(request.body);
  return async (client) => {
    const replayed = {};
    const onReplayed = () => Object.assign(replayed, { notice: replayNotice });
    const options = { params, headers, body, onReplayed };
    const saved = await client.request(updateInitiativeRoute, options);
    return { ...saved, ...replayed };
  };
}

export const initiativeCommands = [
  ["initiative list", listInitiatives],
  ["initiative get", getInitiative],
  ["initiative create", createInitiative],
  ["initiative update", updateInitiative],
] as const;
