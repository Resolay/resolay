import {
  getInitiativeTaskRoute,
  replayNotice,
  saveInitiativeTaskRoute,
} from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  text,
  UsageError,
} from "./command-input.ts";

export const initiativeTaskUsage = `  resolay initiative task ID TASK_ID
  resolay initiative include|exclude ID TASK_ID --idempotency-key KEY
                            --if-match ETAG`;

function target(positionals: string[]) {
  const [id, taskId, ...rest] = positionals;
  if (!taskId || rest.length)
    throw new UsageError("Pass an initiative ID and a task ID.");
  return checked(getInitiativeTaskRoute.request.params, { id, taskId });
}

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
    return async (client) => {
      const replayed = {};
      const saved = await client.request(saveInitiativeTaskRoute, {
        params,
        headers,
        body: { included },
        onReplayed: () => Object.assign(replayed, { notice: replayNotice }),
      });
      return { ...saved, ...replayed };
    };
  };

export const initiativeTaskCommands = [
  ["initiative task", getTask],
  ["initiative include", saveTask(true)],
  ["initiative exclude", saveTask(false)],
] as const;
