import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const interruptedRunMs = 4000;
const leftoverMs = 3000;

let interruption: NodeJS.Signals | undefined;
let escalation: NodeJS.Timeout | undefined;
let groupEnded = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (interruption !== undefined) {
      signalGroup("SIGKILL");
      return;
    }
    interruption = signal;
    signalGroup(signal);
    escalation = setTimeout(signalGroup, interruptedRunMs, "SIGKILL").unref();
  });
}

const [command = "", ...args] = process.argv.slice(2);
const folder = mkdtempSync(join(tmpdir(), "resolay-run-"));
const runner = spawn(command, args, {
  detached: true,
  env: { ...process.env, TMPDIR: folder },
  stdio: "inherit",
});

function signalGroup(signal: NodeJS.Signals | 0): boolean {
  if (groupEnded) return false;
  try {
    return process.kill(-Number(runner.pid), signal);
  } catch {
    groupEnded = true;
    return false;
  }
}

async function groupEnds(withinMs: number): Promise<boolean> {
  const deadline = performance.now() + withinMs;
  while (signalGroup(0)) {
    if (performance.now() > deadline) return false;
    await delay(20);
  }
  return true;
}

const problems: string[] = [];
const [code, signal] = await once(runner, "exit").catch((error: Error) => {
  problems.push(`${command} could not start: ${error.message}`);
  return [127, null];
});

if (!(await groupEnds(leftoverMs))) {
  signalGroup("SIGKILL");
  problems.push(
    (await groupEnds(leftoverMs))
      ? "the run left a live process, which was killed"
      : "the run left a live process that SIGKILL did not end",
  );
}
clearTimeout(escalation);
await rm(folder, { recursive: true, force: true, maxRetries: 10 }).catch(
  (error: Error) => problems.push(`${folder} is left: ${error.message}`),
);

for (const problem of problems) console.error(`clean-run: ${problem}`);
const stoppedBy: NodeJS.Signals | null = interruption ?? signal;
process.exitCode =
  stoppedBy === null
    ? code || Number(problems.length > 0)
    : 128 + constants.signals[stoppedBy];
