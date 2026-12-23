import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import type { Own } from "./owned.ts";

export const readyVariable = "RESOLAY_TEARDOWN_CASE_READY";

export const endings: {
  ending: string;
  caseName: string;
  succeeds?: true;
  shows?: string[];
  signal?: NodeJS.Signals;
  env?: NodeJS.ProcessEnv;
}[] = [
  { ending: "passes", caseName: "passes", succeeds: true },
  { ending: "gets SIGINT", caseName: "waits", signal: "SIGINT" },
  { ending: "gets SIGTERM", caseName: "waits", signal: "SIGTERM" },
  {
    ending: "fails in global setup",
    caseName: "passes",
    env: { PGSSLMODE: "require" },
  },
  {
    ending: "reports a failed test and the file that it left",
    caseName: "leaves a file",
    shows: ["the case fails", "tests left left-behind in it"],
  },
];

function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-group, signal);
  } catch {
    return false;
  }
}

export async function endedRun(
  own: Own,
  scratch: string,
  command: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; signal?: NodeJS.Signals },
) {
  const temporary = join(scratch, "tmp");
  const ready = join(scratch, "ready");
  mkdirSync(temporary);
  const run = spawn(process.execPath, command, {
    cwd: options.cwd,
    env: {
      ...process.env,
      ...options.env,
      TMPDIR: temporary,
      [readyVariable]: ready,
    },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const group = run.pid as number;
  own("the process group of the run", () => signalGroup(group, "SIGKILL"));
  let output = "";
  for (const stream of [run.stdout, run.stderr])
    stream.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
  const closed = once(run, "close");
  if (options.signal !== undefined) {
    while (!existsSync(ready) && run.exitCode === null) await pause(50);
    run.kill(options.signal);
  }
  const [exitCode] = await closed;
  const left = readdirSync(temporary);
  for (let waited = 0; signalGroup(group, 0) && waited < 10_000; waited += 50)
    await pause(50);
  return { exitCode, output, left, processesLeft: signalGroup(group, 0) };
}
