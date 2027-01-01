import { getMilestoneTaskRoute, saveMilestoneTaskRoute } from "@resolay/schema";
import {
  argumentsOf,
  type Call,
  checked,
  idAndTask,
  savedOnce,
  text,
} from "./command-input.ts";

export const milestoneTaskUsage = `  resolay milestone task ID TASK_ID
  resolay milestone include ID TASK_ID --idempotency-key KEY --if-match ETAG
                            [--from MILESTONE_ID --from-if-match ETAG]
  resolay milestone exclude ID TASK_ID --idempotency-key KEY --if-match ETAG`;

function getTask(args: string[]): Call {
  const { positionals } = argumentsOf({ args, allowPositionals: true });
  const params = checked(
    getMilestoneTaskRoute.request.params,
    idAndTask("a milestone", positionals),
  );
  return (client) => client.request(getMilestoneTaskRoute, { params });
}

const saveTask =
  (included: boolean) =>
  (args: string[]): Call => {
    const write = { "idempotency-key": text, "if-match": text };
    const { values, positionals } = argumentsOf({
      args,
      options: { ...write, from: text, "from-if-match": text },
      allowPositionals: true,
    });
    const { from: milestoneId, "from-if-match": etag } = values;
    const from = (milestoneId ?? etag) && { milestoneId, etag };
    const { params, headers, body } = saveMilestoneTaskRoute.request;
    const options = {
      params: checked(params, idAndTask("a milestone", positionals)),
      headers: checked(headers, values),
      body: checked(body.content["application/json"].schema, {
        included,
        from,
      }),
    };
    return (client) => savedOnce(client, saveMilestoneTaskRoute, options);
  };

export const milestoneTaskCommands = [
  ["milestone task", getTask],
  ["milestone include", saveTask(true)],
  ["milestone exclude", saveTask(false)],
] as const;
