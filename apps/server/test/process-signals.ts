import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { constants } from "node:os";

export type ProcessIdentity = { pid: number; startTime: string };

export type ProcessEntry = ProcessIdentity & {
  name: string;
  state: string;
  parent: number;
  uid: number;
};

export type Delivery = "sent" | "gone" | "unverified";

export type Outcome = Delivery | "refused";

export type ProcessTable = {
  self: number;
  uid: number;
  ids: () => number[];
  entry: (pid: number) => ProcessEntry | undefined;
  command: (pid: number) => string[];
  sendIfStill: (target: ProcessEntry, signal: NodeJS.Signals) => Delivery;
};

const startTimeDigits = /^\d+$/;

export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

export function whenPresent<Result>(read: () => Result): Result | undefined {
  try {
    return read();
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function isIdentity({ pid, startTime }: ProcessIdentity): boolean {
  return (
    Number.isSafeInteger(pid) &&
    pid > 1 &&
    typeof startTime === "string" &&
    startTimeDigits.test(startTime)
  );
}

export function protectedProcesses(table: ProcessTable): Set<number> {
  const kept = new Set([0, 1, table.self]);
  for (
    let entry = table.entry(table.self);
    entry !== undefined && !kept.has(entry.parent);
    entry = table.entry(entry.parent)
  ) {
    kept.add(entry.parent);
  }
  return kept;
}

export function runningMatch(
  table: ProcessTable,
  target: ProcessIdentity,
  kept: Set<number> = protectedProcesses(table),
): ProcessEntry | undefined {
  if (!isIdentity(target) || kept.has(target.pid)) return undefined;
  const entry = table.entry(target.pid);
  return entry !== undefined &&
    entry.state !== "Z" &&
    entry.uid === table.uid &&
    entry.startTime === target.startTime
    ? entry
    : undefined;
}

export function signalProcess(
  table: ProcessTable,
  target: ProcessIdentity,
  signal: NodeJS.Signals,
  kept: Set<number> = protectedProcesses(table),
): Outcome {
  if (!isIdentity(target) || kept.has(target.pid)) return "refused";
  const entry = table.entry(target.pid);
  if (
    entry === undefined ||
    entry.state === "Z" ||
    entry.startTime !== target.startTime
  ) {
    return "gone";
  }
  if (entry.uid !== table.uid || kept.has(entry.pid)) return "refused";
  return table.sendIfStill(entry, signal);
}

function entriesOf(table: ProcessTable): Map<number, ProcessEntry> {
  const entries = new Map<number, ProcessEntry>();
  for (const pid of table.ids()) {
    const entry = table.entry(pid);
    if (entry !== undefined) entries.set(pid, entry);
  }
  return entries;
}

export function noteDescendants(
  started: Map<number, string>,
  table: ProcessTable,
  kept: Set<number> = protectedProcesses(table),
): void {
  const entries = entriesOf(table);
  const isStarted = (pid: number) => {
    const startTime = started.get(pid);
    return (
      startTime !== undefined &&
      !kept.has(pid) &&
      startTimeDigits.test(startTime) &&
      entries.get(pid)?.startTime === startTime
    );
  };
  let found = true;
  while (found) {
    found = false;
    for (const [pid, entry] of entries) {
      if (
        isStarted(pid) ||
        !isStarted(entry.parent) ||
        kept.has(pid) ||
        entry.uid !== table.uid ||
        !isIdentity(entry)
      ) {
        continue;
      }
      started.set(pid, entry.startTime);
      found = true;
    }
  }
}

export function startedAndRunning(
  started: Map<number, string>,
  table: ProcessTable,
): ProcessEntry[] {
  const kept = protectedProcesses(table);
  noteDescendants(started, table, kept);
  return [...started].flatMap(([pid, startTime]) => {
    const entry = runningMatch(table, { pid, startTime }, kept);
    return entry === undefined ? [] : [entry];
  });
}

export type Signalled = { pid: number; outcome: Outcome };

export function signalStarted(
  started: Map<number, string>,
  table: ProcessTable,
  signalFor: (entry: ProcessEntry) => NodeJS.Signals,
): Signalled[] {
  const kept = protectedProcesses(table);
  return startedAndRunning(started, table).map((entry) => ({
    pid: entry.pid,
    outcome: signalProcess(table, entry, signalFor(entry), kept),
  }));
}

function entryOf(proc: string, pid: number): ProcessEntry | undefined {
  const read = whenPresent(() => ({
    stat: readFileSync(`${proc}/${pid}/stat`, "utf8"),
    uid: statSync(`${proc}/${pid}`).uid,
  }));
  if (read === undefined) return undefined;
  const { stat, uid } = read;
  const nameEnd = stat.lastIndexOf(")");
  const fields = stat.slice(nameEnd + 2).split(" ");
  const state = fields[0];
  const startTime = fields[19];
  if (state === undefined || startTime === undefined) {
    throw new Error(`${proc}/${pid}/stat has no start time`);
  }
  return {
    pid: Number(stat.slice(0, stat.indexOf(" "))),
    name: stat.slice(stat.indexOf("(") + 1, nameEnd),
    state,
    parent: Number(fields[1]),
    startTime,
    uid,
  };
}

function commandOf(proc: string, pid: number): string[] {
  const command = whenPresent(() =>
    readFileSync(`${proc}/${pid}/cmdline`, "utf8"),
  );
  return command?.split("\0").slice(0, -1) ?? [];
}

const sendThroughPidfd = [
  "import os, signal, sys",
  "pid, start, number, uid = int(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4])",
  "try:",
  "    handle = os.pidfd_open(pid)",
  "except ProcessLookupError:",
  "    sys.exit(3)",
  "try:",
  "    with open(f'/proc/{pid}/stat') as file:",
  "        stat = file.read()",
  "    owner = os.stat(f'/proc/{pid}').st_uid",
  "    fields = stat[stat.rindex(')') + 2:].split(' ')",
  "    if fields[0] == 'Z' or fields[19] != start or owner != uid:",
  "        sys.exit(3)",
  "    signal.pidfd_send_signal(handle, number)",
  "except (ProcessLookupError, FileNotFoundError):",
  "    sys.exit(3)",
  "finally:",
  "    os.close(handle)",
].join("\n");

const sentThroughPidfd = 0;
const goneBeforePidfd = 3;

function sendIfStill(target: ProcessEntry, signal: NodeJS.Signals): Delivery {
  const number = constants.signals[signal];
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined) return "unverified";
  const sent = spawnSync(
    "python3",
    [
      "-I",
      "-S",
      "-c",
      sendThroughPidfd,
      String(target.pid),
      target.startTime,
      String(number),
      String(uid),
    ],
    { stdio: "ignore", timeout: 10_000 },
  );
  if (sent.status === sentThroughPidfd) return "sent";
  if (sent.status === goneBeforePidfd) return "gone";
  return "unverified";
}

export function systemProcessTable(proc = "/proc"): ProcessTable {
  const onLinux = process.platform === "linux";
  return {
    self: process.pid,
    uid: process.getuid?.() ?? -1,
    ids: () =>
      onLinux
        ? readdirSync(proc)
            .filter((name) => /^\d+$/.test(name))
            .map(Number)
        : [],
    entry: (pid) => (onLinux ? entryOf(proc, pid) : undefined),
    command: (pid) => (onLinux ? commandOf(proc, pid) : []),
    sendIfStill,
  };
}
