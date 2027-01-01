import { readFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { type ParseArgsConfig, parseArgs } from "node:util";
import { IdempotencyKey, replayNotice, SetReaction } from "@resolay/schema";
import type { Client, ContractRoute, RequestOptions } from "@resolay/sdk";
import { z } from "zod";

export class UsageError extends Error {}

export type Call = (client: Client) => Promise<unknown>;

export const text = { type: "string" } as const;
export const paging = { limit: text, cursor: text };
export const flag = { type: "boolean" } as const;

export function argumentsOf<const Config extends ParseArgsConfig>(
  config: Config,
) {
  try {
    const given = new Set<string>();
    const { tokens = [] } = parseArgs({ ...config, tokens: true });
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      const { name } = token;
      if (given.has(name) && !config.options?.[name]?.multiple)
        throw new UsageError(`Pass --${name} once.`);
      given.add(name);
    }
    return parseArgs(config);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new UsageError(error.message);
  }
}

export function checked<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UsageError(z.prettifyError(parsed.error));
  return parsed.data;
}

export function only(name: string, positionals: string[]) {
  if (positionals.length !== 1) throw new UsageError(`Pass one ${name}.`);
  return positionals[0];
}

export const onlyId = (positionals: string[]) => ({
  id: only("ID", positionals),
});

export const optionOf = (field: string) =>
  field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

export function queryOptions(shape: Record<string, z.ZodType>) {
  return Object.fromEntries(
    Object.entries(shape).map(([field, filter]) => {
      const isFlag = filter.safeParse("true").data === true;
      const type = isFlag ? ("boolean" as const) : ("string" as const);
      const input = z.toJSONSchema(filter, { io: "input" });
      const accepted = [input, ...(input.anyOf ?? [])];
      const multiple = accepted.some(({ type }) => type === "array");
      return [optionOf(field), { type, multiple }];
    }),
  );
}

export function queryIn<Schema extends z.ZodObject>(
  schema: Schema,
  args: string[],
  allowPositionals = false,
) {
  const options = queryOptions(schema.shape);
  const config = { args, options, allowNegative: true, allowPositionals };
  const { values, positionals } = argumentsOf(config);
  const given = Object.fromEntries(
    Object.keys(schema.shape).map((field) => {
      const value = values[optionOf(field)];
      return [field, typeof value === "boolean" ? String(value) : value];
    }),
  );
  checked(schema, given);
  return { query: given as z.input<Schema>, positionals };
}

export const reaction = SetReaction.extend({
  active: z.boolean().default(true),
});

export function idAndTask(parent: string, positionals: string[]) {
  const [id, taskId, ...rest] = positionals;
  if (!taskId || rest.length)
    throw new UsageError(`Pass ${parent} ID and a task ID.`);
  return { id, taskId };
}

export const printableKey = IdempotencyKey.refine(
  (key) => !/[^\x20-\x7e]/.test(key),
  "Use printable ASCII characters in the idempotency key.",
);

export async function textIn(path: string) {
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    const bytes = path === "-" ? buffer(process.stdin) : readFileSync(path);
    const content = utf8.decode(await bytes);
    if (content.trim()) return content;
  } catch {}
  throw new UsageError(`There is no UTF-8 text to read in ${path}.`);
}

export async function inputAs<Schema extends z.ZodType>(schema: {
  content: { "application/json": { schema: Schema } };
}) {
  let input: unknown;
  try {
    input = JSON.parse(await textIn("-"));
  } catch {
    throw new UsageError("Pass one JSON value on standard input.");
  }
  return checked(schema.content["application/json"].schema, input);
}

export async function pageOf<R extends ContractRoute>(
  client: Client,
  route: R,
  options: RequestOptions<R>,
) {
  let unreadableCount = 0;
  const onUnreadable = () => unreadableCount++;
  const page = await client.request(route, { ...options, onUnreadable });
  return unreadableCount ? Object.assign({}, page, { unreadableCount }) : page;
}

export async function savedOnce<R extends ContractRoute>(
  client: Client,
  route: R,
  options: RequestOptions<R>,
) {
  let replayed = {};
  const onReplayed = () => {
    replayed = { notice: replayNotice };
  };
  const saved = await client.request(route, { ...options, onReplayed });
  return Object.assign({}, saved, replayed);
}
