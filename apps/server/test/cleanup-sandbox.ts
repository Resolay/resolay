import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Sandbox = {
  root: string;
  temp: string;
  startedMarker: string;
  runnerGroups: number[];
  remove: () => Promise<void>;
};

export type Run = {
  process: ChildProcess;
  output: () => string;
  exited: Promise<unknown>;
};

function processFile(pid: number, file: "cmdline" | "stat"): string {
  try {
    return readFileSync(`/proc/${pid}/${file}`, "utf8");
  } catch {
    return "";
  }
}

function runningProcessGroup(pid: number): number | undefined {
  const stat = processFile(pid, "stat");
  const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return state === "Z" ? undefined : Number(group);
}

function isPostmasterIn(temp: string, pid: number): boolean {
  return processFile(pid, "cmdline")
    .split("\0")
    .some((argument) => argument.startsWith(`${temp}/`));
}

function processIds(): number[] {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number);
}

export function postmastersIn({ temp }: Sandbox): number[] {
  return processIds().filter((pid) => isPostmasterIn(temp, pid));
}

function processesStartedIn({ temp, runnerGroups }: Sandbox): number[] {
  return processIds().filter(
    (pid) =>
      runnerGroups.includes(runningProcessGroup(pid) ?? Number.NaN) ||
      isPostmasterIn(temp, pid),
  );
}

async function until(holds: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!holds() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return holds();
}

export function createSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "resolay-cleanup-sandbox-"));
  const temp = join(root, "tmp");
  mkdirSync(temp);
  const box: Sandbox = {
    root,
    temp,
    startedMarker: join(root, "started"),
    runnerGroups: [],
    remove: async () => {
      try {
        for (const pid of processesStartedIn(box)) {
          try {
            process.kill(pid, isPostmasterIn(temp, pid) ? "SIGINT" : "SIGKILL");
          } catch {}
        }
        await until(() => processesStartedIn(box).length === 0, 10_000);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
  return box;
}

export function startRunner(
  box: Sandbox,
  scenario: string,
  runnerArguments: string[],
  options: { cwd: string; env?: Record<string, string> },
): Run {
  const chunks: string[] = [];
  const runner = spawn(process.execPath, runnerArguments, {
    cwd: options.cwd,
    env: {
      ...process.env,
      ...options.env,
      TMPDIR: box.temp,
      RESOLAY_CLEANUP_SCENARIO: scenario,
      RESOLAY_CLEANUP_STARTED_MARKER: box.startedMarker,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  if (runner.pid !== undefined) box.runnerGroups.push(runner.pid);
  for (const stream of [runner.stdout, runner.stderr]) {
    stream?.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  }
  return {
    process: runner,
    output: () => chunks.join(""),
    exited: once(runner, "exit"),
  };
}

export async function reachesItsTests(
  box: Sandbox,
  run: Run,
  timeoutMs: number,
) {
  await until(
    () => existsSync(box.startedMarker) || run.process.exitCode !== null,
    timeoutMs,
  );
  return existsSync(box.startedMarker);
}

export async function temporaryNamesDuring(box: Sandbox, run: Run) {
  const seen = new Set<string>();
  let running = true;
  const exited = run.exited.then(() => {
    running = false;
  });
  while (running) {
    for (const name of readdirSync(box.temp)) seen.add(name);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await exited;
  return [...seen];
}

export async function whatIsLeftIn(box: Sandbox) {
  await until(() => processesStartedIn(box).length === 0, 10_000);
  return { files: readdirSync(box.temp), processes: processesStartedIn(box) };
}

export const nothing = { files: [], processes: [] };
