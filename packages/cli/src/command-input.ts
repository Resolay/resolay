import { buffer } from "node:stream/consumers";
import { type ParseArgsConfig, parseArgs } from "node:util";
import { replayNotice } from "@resolay/schema";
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

export async function inputAs<Schema extends z.ZodType>(schema: {
  content: { "application/json": { schema: Schema } };
}) {
  let input: unknown;
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    input = JSON.parse(utf8.decode(await buffer(process.stdin)));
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
