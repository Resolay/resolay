#!/usr/bin/env node
import { parseConfig } from "../config.ts";
import { serve } from "../serve.ts";

const usage = "Usage: resolay-server serve";

async function main(argv: readonly string[]): Promise<void> {
  const [command] = argv;
  switch (command) {
    case "serve":
      return serve(parseConfig(process.env));
    default:
      process.stderr.write(`${usage}\n`);
      process.exitCode = 2;
  }
}

await main(process.argv.slice(2));
