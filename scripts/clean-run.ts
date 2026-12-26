import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { rm } from "node:fs/promises";
import { constants, homedir, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const interruptedRunMs = 4000;
const leftoverMs = 3000;
const letFinish = process.argv[2] === "--let-finish";
const cache = join(homedir(), ".cache", "resolay");
const { CI, RESOLAY_RUN_PLACES } = process.env;
const placesInMemory = Math.max(1, Math.floor(totalmem() / 8e9));
const places = Number(RESOLAY_RUN_PLACES || placesInMemory);
if (!Number.isInteger(places) || places < 0) {
  console.error("clean-run: RESOLAY_RUN_PLACES must be a whole number from 0");
  process.exit(2);
}

let place: DatabaseSync | undefined;
for (let turn = 1; !CI && places > 0 && !place?.isTransaction; turn += 1) {
  place?.close();
  fs.mkdirSync(cache, { recursive: true });
  place = new DatabaseSync(join(cache, `place-${turn % places}`));
  try {
    place.exec("PRAGMA busy_timeout = 200; BEGIN EXCLUSIVE");
  } catch (error) {
    if (!String(error).includes("locked")) throw error;
    if (turn === places)
      console.error(`clean-run: waiting for one of ${places} places`);
  }
}

const { runFolder } = await import("./clean-run-direct.ts");

let interruption: NodeJS.Signals | undefined;
let escalation: NodeJS.Timeout | undefined;
let groupEnded = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (interruption !== undefined && !letFinish) {
      signalGroup("SIGKILL");
      return;
    }
    interruption = signal;
    signalGroup(signal);
    if (letFinish) return;
    escalation = setTimeout(signalGroup, interruptedRunMs, "SIGKILL").unref();
  });
}

const [command = "", ...args] = process.argv.slice(letFinish ? 3 : 2);
const folder = runFolder ?? fs.mkdtempSync(join(tmpdir(), "resolay-run-"));
const runner = spawn(command, args, {
  detached: true,
  env: { ...process.env, TMPDIR: folder, RESOLAY_RUN_PLACES: "0" },
  stdio: "inherit",
});
fs.writeFile(join(folder, `runner-${runner.pid}`), "", () => {});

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

place?.close();
for (const problem of problems) console.error(`clean-run: ${problem}`);
const stoppedBy: NodeJS.Signals | null = interruption ?? signal;
process.exitCode =
  stoppedBy === null
    ? code || Number(problems.length > 0)
    : 128 + constants.signals[stoppedBy];
