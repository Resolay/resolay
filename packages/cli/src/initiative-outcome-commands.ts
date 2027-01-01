import {
  getInitiativeOutcomeRoute,
  listInitiativeOutcomesRoute,
  saveInitiativeOutcomeRoute,
} from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  onlyId,
  paging,
  savedOnce,
  text,
  UsageError,
} from "./command-input.ts";

export const initiativeOutcomeUsage = `  resolay initiative projects ID [--limit N] [--cursor CURSOR]
  resolay initiative project ID PROJECT_ID
  resolay initiative link|unlink ID PROJECT_ID --idempotency-key KEY
                            --if-match ETAG`;

function target([id, outcomeId, ...rest]: string[]) {
  if (!outcomeId || rest.length)
    throw new UsageError("Pass an initiative ID and a project ID.");
  return checked(getInitiativeOutcomeRoute.request.params, { id, outcomeId });
}

function listLinked(args: string[]): Call {
  const { values, positionals } = argumentsOf({
    args,
    options: paging,
    allowPositionals: true,
  });
  const { request } = listInitiativeOutcomesRoute;
  const params = checked(request.params, onlyId(positionals));
  const query = checked(request.query, values);
  return (client) =>
    client.request(listInitiativeOutcomesRoute, { params, query });
}

function getLink(args: string[]): Call {
  const { positionals } = argumentsOf({ args, allowPositionals: true });
  const params = target(positionals);
  return (client) => client.request(getInitiativeOutcomeRoute, { params });
}

const saveLink =
  (linked: boolean) =>
  (args: string[]): Call => {
    const { values, positionals } = argumentsOf({
      args,
      options: { "idempotency-key": text, "if-match": text },
      allowPositionals: true,
    });
    const params = target(positionals);
    const headers = checked(saveInitiativeOutcomeRoute.request.headers, values);
    const options = { params, headers, body: { linked } };
    return (client) => savedOnce(client, saveInitiativeOutcomeRoute, options);
  };

export const initiativeOutcomeCommands = [
  ["initiative projects", listLinked],
  ["initiative project", getLink],
  ["initiative link", saveLink(true)],
  ["initiative unlink", saveLink(false)],
] as const;
