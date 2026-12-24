#!/usr/bin/env node
import { parseConfig } from "../config.ts";
import { queryFailure } from "../db/query-failure.ts";
import { serve } from "../serve.ts";
import { serverVersion } from "../version.ts";
import { adminCommands, runAdmin, UsageError } from "./admin.ts";

const commands = [
  "resolay-server serve",
  "resolay-server version",
  ...adminCommands,
];

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  switch (command) {
    case "serve":
      process.stdout.write(`Resolay ${serverVersion()}\n`);
      return serve(parseConfig(process.env));
    case "version":
      process.stdout.write(`${serverVersion()}\n`);
      return;
    case "admin":
      return runAdmin(parseConfig(process.env), rest);
    default:
      throw new UsageError(`Usage:\n  ${commands.join("\n  ")}`);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.on("error", () => {});
  const failure = queryFailure(error);
  if (failure) {
    process.stderr.write(`${failure}\n`, () => process.exit(1));
  } else {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
