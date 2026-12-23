import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  watch,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProcessView,
  procView,
  whyHeldByAnyProcess,
} from "./owned-cluster.ts";
import {
  noteDescendants,
  type Outcome,
  type ProcessEntry,
  type ProcessTable,
  type Signalled,
  signalProcess,
  signalStarted,
  startedAndRunning,
  systemProcessTable,
} from "./process-signals.ts";

export type Sandbox = {
  processes: ProcessTable;
  root: string;
  temp: string;
  startedMarker: string;
  startedHere: Map<number, string>;
  trackingFailures: Set<string>;
  remove: () => Promise<void>;
};

export type Ending = { exitCode: number | null; signal: NodeJS.Signals | null };

export type Run = {
  process: ChildProcess;
  output: () => string;
  ended: Promise<Ending>;
  hasEnded: () => boolean;
};

export type RunningProcess = { pid: number; command: string[] };

export function runningProcesses(box: Sandbox): RunningProcess[] {
  return startedAndRunning(box.startedHere, box.processes).map(({ pid }) => ({
    pid,
    command: box.processes.command(pid),
  }));
}

async function until(holds: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!holds() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return holds();
}

function notSent(signalled: Signalled[]): number[] {
  return signalled
    .filter(({ outcome }) => outcome === "refused" || outcome === "unverified")
    .map(({ pid }) => pid);
}

const postmasterGetsSigint = ({ name }: ProcessEntry): NodeJS.Signals =>
  name === "postgres" ? "SIGINT" : "SIGKILL";

async function stopEverythingStarted(box: Sandbox) {
  const nothingRuns = () => runningProcesses(box).length === 0;
  let unsent = notSent(
    signalStarted(box.startedHere, box.processes, postmasterGetsSigint),
  );
  if (unsent.length === 0 && !(await until(nothingRuns, 10_000))) {
    unsent = notSent(
      signalStarted(box.startedHere, box.processes, () => "SIGKILL"),
    );
    if (unsent.length === 0) await until(nothingRuns, 5_000);
  }
  const left = runningProcesses(box);
  if (left.length > 0) {
    throw new Error(
      `Processes this sandbox started are still running: ${left
        .map(({ pid, command }) => `${pid} ${command.join(" ")}`)
        .join(
          "; ",
        )}. Sent no signal, since it could not be verified, to: ${unsent.join(", ") || "none"}.`,
    );
  }
}

export function killRunnerAndChildren(
  box: Sandbox,
  run: Run,
  chosen: (child: RunningProcess) => boolean,
): Outcome[] {
  const running = startedAndRunning(box.startedHere, box.processes);
  const runner = running.filter(({ pid }) => pid === run.process.pid);
  const children = running.filter(
    ({ pid, parent }) =>
      parent === run.process.pid &&
      chosen({ pid, command: box.processes.command(pid) }),
  );
  return [...children, ...runner].map((target) =>
    signalProcess(box.processes, target, "SIGKILL"),
  );
}

async function whyStillInUse(
  box: Sandbox,
  view: ProcessView | null,
  patienceMs: number,
): Promise<string | undefined> {
  if (box.trackingFailures.size > 0) {
    return `the processes it started could not be tracked (${[...box.trackingFailures].join("; ")})`;
  }
  if (view === null) return undefined;
  let because: string | undefined;
  await until(() => {
    because = whyHeldByAnyProcess(box.root, view);
    return because === undefined;
  }, patienceMs);
  return because;
}

export function createSandbox(
  removedAfterTheTest: (remove: () => Promise<void>) => void,
  processes: ProcessTable = systemProcessTable(),
  view: ProcessView | null = procView,
  patienceMs = 10_000,
): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "resolay-cleanup-sandbox-"));
  const box: Sandbox = {
    processes,
    root,
    temp: join(root, "tmp"),
    startedMarker: join(root, "started"),
    startedHere: new Map(),
    trackingFailures: new Set(),
    remove: async () => {
      try {
        await stopEverythingStarted(box);
      } catch (error) {
        throw new Error(
          `Kept ${root}, since processes this sandbox started did not stop. ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      const because = await whyStillInUse(box, view, patienceMs);
      if (because !== undefined) {
        throw new Error(
          `Kept ${root}, since it may still be in use: ${because}.`,
        );
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
  removedAfterTheTest(box.remove);
  mkdirSync(box.temp);
  return box;
}

function track(box: Sandbox, note: () => void) {
  try {
    note();
  } catch (error) {
    box.trackingFailures.add(String(error));
  }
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
  });
  track(box, () => {
    const started =
      runner.pid === undefined ? undefined : box.processes.entry(runner.pid);
    if (started !== undefined && started.parent === box.processes.self) {
      box.startedHere.set(started.pid, started.startTime);
    }
  });
  for (const stream of [runner.stdout, runner.stderr]) {
    stream?.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  }
  const noteStarted = () =>
    track(box, () => noteDescendants(box.startedHere, box.processes));
  const noting = setInterval(noteStarted, 100);
  let ended = false;
  return {
    process: runner,
    output: () => chunks.join(""),
    hasEnded: () => ended,
    ended: once(runner, "close").then(([exitCode, signal]) => {
      ended = true;
      clearInterval(noting);
      noteStarted();
      return { exitCode, signal };
    }),
  };
}

export async function reachesItsTests(
  box: Sandbox,
  run: Run,
  timeoutMs: number,
) {
  await until(() => existsSync(box.startedMarker) || run.hasEnded(), timeoutMs);
  return existsSync(box.startedMarker);
}

export async function temporaryNamesDuring(box: Sandbox, run: Run) {
  const seen = new Set(readdirSync(box.temp));
  const watching = watch(box.temp, (_change, name) => {
    if (name !== null) seen.add(name);
  });
  await run.ended;
  watching.close();
  for (const name of readdirSync(box.temp)) seen.add(name);
  return [...seen];
}

export async function whatIsLeftIn(box: Sandbox) {
  await until(() => runningProcesses(box).length === 0, 10_000);
  return {
    files: readdirSync(box.temp),
    processes: runningProcesses(box),
  };
}

export const nothing = { files: [], processes: [] };
