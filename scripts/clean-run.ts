import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { rm } from "node:fs/promises";
import { constants, homedir, totalmem } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const interruptedRunMs = 4000;
const leftoverMs = 3000;
const letFinish = process.argv[2] === "--let-finish";

const cache = join(homedir(), ".cache", "resolay");
const memoryFileSystems = [0x01021994, 0x858458f6];
const runFolderName = /^resolay-(\d+)-\w{6}$/;
const { CI, RESOLAY_RUN_PLACES, TMPDIR } = process.env;
const placesInMemory = Math.max(1, Math.floor(totalmem() / 8e9));
const places = CI ? 0 : Number(RESOLAY_RUN_PLACES ?? placesInMemory);

fs.mkdirSync(cache, { recursive: true });
let place: DatabaseSync | undefined;
for (let attempt = 1; places > 0 && !place?.isTransaction; attempt += 1) {
  place?.close();
  const file = join(cache, `place-${attempt % places}`);
  place = new DatabaseSync(file, { timeout: 200 });
  try {
    place.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    if (!String(error).includes("locked")) throw error;
    if (attempt === places)
      console.error(
        `clean-run: waiting for one of ${places} places (RESOLAY_RUN_PLACES)`,
      );
  }
}

function belongsToLiveProcess(name: string): boolean {
  const pid = runFolderName.exec(name)?.[1];
  try {
    return pid !== undefined && process.kill(Number(pid), 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const onDisk =
  TMPDIR && !memoryFileSystems.includes(fs.statfsSync(TMPDIR).type);
const parent = onDisk ? TMPDIR : cache;
for (const name of fs.globSync("resolay-*-??????", { cwd: parent })) {
  if (!runFolderName.test(name)) continue;
  const left = join(parent, name);
  const names = [name, ...fs.globSync("resolay-*-??????", { cwd: left })];
  if (!names.some(belongsToLiveProcess))
    await rm(left, { recursive: true, force: true }).catch(() => {});
}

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
const folder = fs.mkdtempSync(join(parent, `resolay-${process.pid}-`));
const runner = spawn(command, args, {
  detached: true,
  env: { ...process.env, TMPDIR: folder, RESOLAY_RUN_PLACES: "0" },
  stdio: "inherit",
});
fs.writeFileSync(join(folder, `resolay-${runner.pid}-runner`), "");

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
