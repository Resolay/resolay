import {
  getInitiativeTaskRoute,
  saveInitiativeTaskRoute,
} from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  idAndTask,
  savedOnce,
  text,
} from "./command-input.ts";

export const initiativeTaskUsage = `  resolay initiative task ID TASK_ID
  resolay initiative include|exclude ID TASK_ID --idempotency-key KEY
                            --if-match ETAG`;

const target = (positionals: string[]) =>
  checked(
    getInitiativeTaskRoute.request.params,
    idAndTask("an initiative", positionals),
  );

function getTask(args: string[]): Call {
  const { positionals } = argumentsOf({ args, allowPositionals: true });
  const params = target(positionals);
  return (client) => client.request(getInitiativeTaskRoute, { params });
}

const saveTask =
  (included: boolean) =>
  (args: string[]): Call => {
    const { values, positionals } = argumentsOf({
      args,
      options: { "idempotency-key": text, "if-match": text },
      allowPositionals: true,
    });
    const params = target(positionals);
    const headers = checked(saveInitiativeTaskRoute.request.headers, values);
    const options = { params, headers, body: { included } };
    return (client) => savedOnce(client, saveInitiativeTaskRoute, options);
  };

export const initiativeTaskCommands = [
  ["initiative task", getTask],
  ["initiative include", saveTask(true)],
  ["initiative exclude", saveTask(false)],
] as const;
