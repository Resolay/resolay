import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [node = "", program = "", ...args] = process.argv;

if (
  /(\/vitest\.mjs|playwright.*\/cli\.js)$/.test(program) &&
  !/\/resolay-\d+-\w{6}$/.test(tmpdir())
) {
  const cleanRun = join(import.meta.dirname, "clean-run.ts");
  const command = [cleanRun, node, ...process.execArgv, program, ...args];
  process.exit(spawnSync(node, command, { stdio: "inherit" }).status ?? 1);
}
