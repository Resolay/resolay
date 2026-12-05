#!/usr/bin/env node
import { parseConfig } from "../config.ts";
import { serve } from "../serve.ts";
import { adminCommands, runAdmin, UsageError } from "./admin.ts";

const commands = ["resolay-server serve", ...adminCommands];

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  switch (command) {
    case "serve":
      return serve(parseConfig(process.env));
    case "admin":
      return runAdmin(parseConfig(process.env), rest);
    default:
      throw new UsageError(`Usage:\n  ${commands.join("\n  ")}`);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 2;
}
