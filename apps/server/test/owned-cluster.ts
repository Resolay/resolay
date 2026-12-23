import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants as systemConstants, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import EmbeddedPostgres from "embedded-postgres";
import {
  isMissing,
  type Outcome,
  signalProcess,
  systemProcessTable,
  whenPresent,
} from "./process-signals.ts";

const directoryPrefix = "resolay-cluster-";
const createdName = /^resolay-cluster-(?:test|e2e)-[A-Za-z0-9]{6}$/;
const claimMark = ".reclaim-";
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const bootIdFormat = new RegExp(`^${uuid}$`);
const claimantInName = new RegExp(
  `^\\.reclaim-([1-9]\\d*)-([1-9]\\d*)-(\\d+)-(${uuid})-[0-9a-f]{12}$`,
);
const namespaceLink = /^pid:\[(\d+)\]$/;
const startTimeFormat = /^[1-9]\d*$/;
const ownerFile = "owner.json";
const processFilePrefix = "process-";
const dataFolder = "data";
const largestRecordBytes = 4096;
const stopWaitMs = 10_000;
const stopPollMs = 25;
const scanWaitMs = 500;

type OwnedProcess = { pid: number; startTime: string };

type ProcessIdentity = OwnedProcess & {
  bootId: string;
  pidNamespace: string;
};

export type Observer = ProcessIdentity & { uid: number };

type OwnerRecord = Observer & {
  directory: string;
  createdAtMs: number;
};

type ServerRecord = OwnedProcess & { command: string[] };

function temporaryRoot(): string {
  return resolve(tmpdir());
}

export type ProcessStat = {
  pid: number;
  name: string;
  state: string;
  parent: number;
  startTime: string;
  waitStatus?: number;
};

function processStat(pid: number | "self"): ProcessStat | undefined {
  const stat = whenPresent(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (stat === undefined) return undefined;
  const nameEnd = stat.lastIndexOf(")");
  const afterCommand = stat.slice(nameEnd + 2).split(" ");
  const state = afterCommand[0];
  const startTime = afterCommand[19];
  if (state === undefined || startTime === undefined) {
    throw new Error(`/proc/${pid}/stat has no start time`);
  }
  const waitStatus = Number(afterCommand[49]);
  return {
    pid: Number(stat.slice(0, stat.indexOf(" "))),
    name: stat.slice(stat.indexOf("(") + 1, nameEnd),
    state,
    parent: Number(afterCommand[1]),
    startTime,
    ...(Number.isSafeInteger(waitStatus) ? { waitStatus } : {}),
  };
}

function nulSeparated(path: string): string[] {
  const read = readFileSync(path, "utf8").split("\0");
  if (read.at(-1) === "") read.pop();
  return read;
}

export type ProcessView = {
  ids: () => number[];
  stat: (pid: number) => ProcessStat | undefined;
  owner: (pid: number) => number;
  cmdline: (pid: number) => string[];
  cwd: (pid: number) => string;
  environ: (pid: number) => string[];
  exe: (pid: number) => string;
  signal: (target: OwnedProcess, signal: NodeJS.Signals) => Outcome;
};

const processes = systemProcessTable();

const systemView: ProcessView = {
  ids: () =>
    readdirSync("/proc")
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number),
  stat: processStat,
  owner: (pid) => statSync(`/proc/${pid}`).uid,
  cmdline: (pid) => nulSeparated(`/proc/${pid}/cmdline`),
  cwd: (pid) => readlinkSync(`/proc/${pid}/cwd`),
  environ: (pid) => nulSeparated(`/proc/${pid}/environ`),
  exe: (pid) => readlinkSync(`/proc/${pid}/exe`),
  signal: (target, signal) => signalProcess(processes, target, signal),
};

function ownIdentity(): Observer | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const uid = process.getuid?.();
    const self = processStat("self");
    const bootId = readFileSync(
      "/proc/sys/kernel/random/boot_id",
      "utf8",
    ).trim();
    const pidNamespace = readlinkSync("/proc/self/ns/pid");
    if (
      uid === undefined ||
      self?.pid !== process.pid ||
      !bootIdFormat.test(bootId) ||
      !namespaceLink.test(pidNamespace)
    ) {
      return undefined;
    }
    return {
      uid,
      pid: process.pid,
      startTime: self.startTime,
      bootId,
      pidNamespace,
    };
  } catch {
    return undefined;
  }
}

function bootedAtMs(): number {
  const seconds = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
  if (seconds === null) throw new Error("/proc/stat has no boot time");
  return Number(seconds[1]) * 1000;
}

function isProcessId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isMatching(value: unknown, format: RegExp): value is string {
  return typeof value === "string" && format.test(value);
}

function isClusterPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isAbsolute(value) &&
    createdName.test(basename(value))
  );
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

type SmallFile =
  | { found: "absent" | "unusable" }
  | { found: "file"; text: string };

function readSmallFile(path: string, uid: number): SmallFile {
  let file: number;
  try {
    file = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    return { found: isMissing(error) ? "absent" : "unusable" };
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.uid !== uid) return { found: "unusable" };
    if (stat.size > largestRecordBytes) return { found: "unusable" };
    return { found: "file", text: readFileSync(file, "utf8") };
  } catch {
    return { found: "unusable" };
  } finally {
    closeSync(file);
  }
}

function readRecord(path: string, uid: number): Record<string, unknown> {
  const file = readSmallFile(path, uid);
  if (file.found !== "file") return {};
  try {
    const parsed: unknown = JSON.parse(file.text);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeRecord(directory: string, name: string, record: object) {
  const unfinished = join(directory, `.${name}.${process.pid}`);
  writeFileSync(unfinished, JSON.stringify(record), { flag: "wx" });
  renameSync(unfinished, join(directory, name));
}

function readOwnerRecord(
  directory: string,
  observer: Observer,
): OwnerRecord | undefined {
  const entry = lstatSync(directory);
  if (!entry.isDirectory() || entry.uid !== observer.uid) return undefined;
  const {
    uid,
    pid,
    startTime,
    bootId,
    pidNamespace,
    directory: createdAs,
    createdAtMs,
  } = readRecord(join(directory, ownerFile), observer.uid);
  if (
    uid !== observer.uid ||
    !isProcessId(pid) ||
    !isMatching(startTime, startTimeFormat) ||
    !isMatching(bootId, bootIdFormat) ||
    !isMatching(pidNamespace, namespaceLink) ||
    !isClusterPath(createdAs) ||
    !isTimestamp(createdAtMs)
  ) {
    return undefined;
  }
  return {
    uid,
    pid,
    startTime,
    bootId,
    pidNamespace,
    directory: createdAs,
    createdAtMs,
  };
}

type Candidate = { created: string; claimant?: ProcessIdentity };

function candidateNamed(name: string): Candidate | undefined {
  const mark = name.indexOf(claimMark);
  const created = mark === -1 ? name : name.slice(0, mark);
  if (!createdName.test(created)) return undefined;
  if (mark === -1) return { created };
  const claimant = claimantInName.exec(name.slice(mark));
  if (claimant === null) return undefined;
  const [, digits, startTime, namespace, bootId] = claimant;
  const pid = Number(digits);
  if (!isProcessId(pid) || startTime === undefined || bootId === undefined) {
    return undefined;
  }
  return {
    created,
    claimant: {
      pid,
      startTime,
      pidNamespace: `pid:[${namespace}]`,
      bootId,
    },
  };
}

function claimOf(record: OwnerRecord, claimant: Observer): string {
  const namespace = namespaceLink.exec(claimant.pidNamespace)?.[1];
  return [
    `${record.directory}${claimMark}${claimant.pid}`,
    claimant.startTime,
    namespace,
    claimant.bootId,
    randomBytes(6).toString("hex"),
  ].join("-");
}

function isGone(
  who: ProcessIdentity,
  observer: Observer,
  lastActiveMs: number,
  view: ProcessView,
): boolean {
  if (who.bootId !== observer.bootId) return lastActiveMs < bootedAtMs();
  if (who.pidNamespace !== observer.pidNamespace) return false;
  return view.stat(who.pid)?.startTime !== who.startTime;
}

const pauseCell = new Int32Array(new SharedArrayBuffer(4));

function waitsUntil(holds: () => boolean, patienceMs = stopWaitMs): boolean {
  const deadline = Date.now() + patienceMs;
  while (!holds()) {
    if (Date.now() >= deadline) return false;
    Atomics.wait(pauseCell, 0, 0, stopPollMs);
  }
  return true;
}

function isRunning(
  { pid, startTime }: OwnedProcess,
  view: ProcessView,
): boolean {
  const stat = view.stat(pid);
  return (
    stat !== undefined && stat.state !== "Z" && stat.startTime === startTime
  );
}

function stops(
  target: OwnedProcess,
  signal: NodeJS.Signals,
  isWhatThisCodeStarted: () => boolean,
  view: ProcessView,
  patienceMs = stopWaitMs,
): boolean {
  const stopped = whenPresent(() => {
    if (!isRunning(target, view)) return true;
    if (!isWhatThisCodeStarted()) return false;
    const outcome = view.signal(target, signal);
    if (outcome === "gone") return true;
    if (outcome !== "sent") return false;
    return undefined;
  });
  return stopped ?? waitsUntil(() => !isRunning(target, view), patienceMs);
}

function isPostmasterOf(
  dataDirectory: string,
  pid: number,
  view: ProcessView,
): boolean {
  const command = view.cmdline(pid);
  const dataFlag = command.indexOf("-D");
  return (
    basename(view.exe(pid)) === "postgres" &&
    dataFlag !== -1 &&
    command[dataFlag + 1] === dataDirectory
  );
}

function postmasterIsStopped(
  dataDirectory: string,
  startedAs: string,
  uid: number,
  view: ProcessView,
): boolean {
  const data = whenPresent(() => lstatSync(dataDirectory));
  if (data === undefined) return true;
  if (!data.isDirectory()) return false;
  const pidFile = readSmallFile(join(dataDirectory, "postmaster.pid"), uid);
  if (pidFile.found !== "file") return pidFile.found === "absent";
  const pid = Number(pidFile.text.split("\n", 1)[0]);
  if (!isProcessId(pid)) return false;
  const found = whenPresent(() => view.stat(pid));
  if (found === undefined || found.state === "Z") return true;
  return stops(
    { pid, startTime: found.startTime },
    "SIGINT",
    () => isPostmasterOf(startedAs, pid, view) && view.owner(pid) === uid,
    view,
  );
}

function serversAreStopped(
  directory: string,
  uid: number,
  view: ProcessView,
): boolean {
  return readdirSync(directory)
    .filter((name) => name.startsWith(processFilePrefix))
    .every((name) => {
      const { pid, startTime, command } = readRecord(
        join(directory, name),
        uid,
      );
      if (
        !isProcessId(pid) ||
        !isMatching(startTime, startTimeFormat) ||
        !Array.isArray(command)
      ) {
        return false;
      }
      return stops(
        { pid, startTime },
        "SIGTERM",
        () =>
          isDeepStrictEqual(view.cmdline(pid), command) &&
          view.owner(pid) === uid,
        view,
      );
    });
}

type Holder = {
  pid: number;
  program?: string;
  reason: string;
  running?: { stat: ProcessStat; command: string[] };
};

type Usage =
  | { listed: true; holders: Holder[] }
  | { listed: false; reason: string };

type Attempt<Value> =
  | { read: Value }
  | { vanished: true }
  | { refused: string }
  | { failed: string };

type Examined =
  | { found: "holder"; holder: Holder }
  | { found: "unclear"; holder: Holder }
  | { found: "clear"; startTime: string }
  | { found: "exited"; startTime?: string };

const loginSessionPrograms = new Set([
  "systemd",
  "(sd-pam)",
  "sshd",
  "sshd-session",
  "ssh-agent",
]);

const deletedMark = " (deleted)";

const directoryVariables = ["PGDATA", "TMPDIR", "TMP", "TEMP"];

function isUnrelated(
  { name, startTime }: ProcessStat,
  ownerStartTime: string | undefined,
): boolean {
  const startedBeforeTheOwner =
    ownerStartTime !== undefined && Number(startTime) < Number(ownerStartTime);
  return startedBeforeTheOwner || loginSessionPrograms.has(name);
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? String(error);
}

function attempt<Value>(read: () => Value): Attempt<Value> {
  try {
    return { read: read() };
  } catch (error) {
    if (isMissing(error)) return { vanished: true };
    const code = errorCode(error);
    return code === "EACCES" || code === "EPERM"
      ? { refused: code }
      : { failed: code };
  }
}

function unreadable(
  pid: number,
  field: string,
  outcome: { refused: string } | { failed: string },
): Holder {
  const code = "refused" in outcome ? outcome.refused : outcome.failed;
  return { pid, reason: `its ${field} could not be read (${code})` };
}

function isWithin(path: string, directories: string[]): boolean {
  return directories.some(
    (directory) => path === directory || path.startsWith(`${directory}/`),
  );
}

function namesAny(argument: string, directories: string[]): boolean {
  return [argument, argument.replace(/^(?:--pgdata=|-D)/, "")].some((path) =>
    isWithin(path, directories),
  );
}

function asGivenAndResolved(directories: string[]): string[] {
  return directories.flatMap((directory) => [
    directory,
    join(realpathSync(dirname(directory)), basename(directory)),
  ]);
}

function hasExitedSince(was: OwnedProcess, view: ProcessView): boolean {
  const running = attempt(() => isRunning(was, view));
  return "vanished" in running || ("read" in running && !running.read);
}

function examine(
  pid: number,
  directories: string[],
  uid: number,
  view: ProcessView,
  ownerStartTime: string | undefined,
): Examined {
  const observed = attempt(() => view.stat(pid));
  if ("vanished" in observed) return { found: "exited" };
  if (!("read" in observed)) {
    return { found: "holder", holder: unreadable(pid, "stat", observed) };
  }
  const stat = observed.read;
  if (stat === undefined) return { found: "exited" };
  const { startTime } = stat;
  if (stat.state === "Z") return { found: "exited", startTime };
  const missing = (field: string): Examined =>
    hasExitedSince(stat, view)
      ? { found: "exited", startTime }
      : {
          found: "unclear",
          holder: { pid, reason: `it runs, but its ${field} is missing` },
        };
  const owner = attempt(() => view.owner(pid));
  if ("vanished" in owner) return missing("owner");
  if (!("read" in owner)) {
    return { found: "holder", holder: unreadable(pid, "owner", owner) };
  }
  if (owner.read !== uid) return { found: "clear", startTime };
  const command = attempt(() => view.cmdline(pid));
  if ("vanished" in command) return missing("cmdline");
  if (!("read" in command)) {
    return { found: "holder", holder: unreadable(pid, "cmdline", command) };
  }
  const program = basename((command.read[0] ?? "").trim());
  const running = { stat, command: command.read };
  const holder = (reason: string): Examined => ({
    found: "holder",
    holder: { pid, program, reason, running },
  });
  if (command.read.some((argument) => namesAny(argument, directories))) {
    return holder("names the directory in its arguments");
  }
  const cwd = attempt(() => view.cwd(pid));
  if ("read" in cwd) {
    const removed = cwd.read.endsWith(deletedMark);
    const path = removed ? cwd.read.slice(0, -deletedMark.length) : cwd.read;
    if (isWithin(path, directories)) {
      return holder(
        removed
          ? "works in the directory, which was deleted under it"
          : "works in the directory",
      );
    }
  }
  const environ = attempt(() => view.environ(pid));
  if ("read" in environ) {
    const variable = directoryVariables.find((name) =>
      environ.read.some(
        (entry) =>
          entry.startsWith(`${name}=`) &&
          isWithin(entry.slice(name.length + 1), directories),
      ),
    );
    if (variable !== undefined) {
      return holder(`has the directory as ${variable}`);
    }
  }
  const fields = [
    ["cwd", cwd],
    ["environ", environ],
  ] as const;
  for (const [field, outcome] of fields) {
    if (
      "failed" in outcome ||
      ("refused" in outcome && !isUnrelated(stat, ownerStartTime))
    ) {
      return holder(unreadable(pid, field, outcome).reason);
    }
  }
  const lacking = fields.find(([, outcome]) => "vanished" in outcome);
  return lacking === undefined
    ? { found: "clear", startTime }
    : missing(lacking[0]);
}

function holdersOf(
  given: string[],
  uid: number,
  view: ProcessView,
  ownerStartTime?: string,
): Usage {
  let directories: string[];
  try {
    directories = asGivenAndResolved(given);
  } catch (error) {
    return {
      listed: false,
      reason: `the directory's path could not be resolved (${errorCode(error)})`,
    };
  }
  const examined = new Map<number, string>();
  const isExamined = (pid: number) => {
    const startTime = examined.get(pid);
    return startTime !== undefined && view.stat(pid)?.startTime === startTime;
  };
  const deadline = Date.now() + scanWaitMs;
  while (true) {
    let unexamined: number[];
    try {
      unexamined = view.ids().filter((pid) => !isExamined(pid));
    } catch (error) {
      return {
        listed: false,
        reason: `the processes could not be listed (${errorCode(error)})`,
      };
    }
    if (unexamined.length === 0) return { listed: true, holders: [] };
    const holders: Holder[] = [];
    const unclear: Holder[] = [];
    for (const pid of unexamined) {
      const it = examine(pid, directories, uid, view, ownerStartTime);
      if (it.found === "holder") holders.push(it.holder);
      else if (it.found === "unclear") unclear.push(it.holder);
      else if (it.startTime !== undefined) examined.set(pid, it.startTime);
    }
    if (holders.length > 0) {
      return { listed: true, holders: [...holders, ...unclear] };
    }
    if (Date.now() >= deadline) {
      return unclear.length > 0
        ? { listed: true, holders: unclear }
        : {
            listed: false,
            reason: "processes kept starting while they were examined",
          };
    }
    if (unclear.length > 0) Atomics.wait(pauseCell, 0, 0, stopPollMs);
  }
}

function isUnused(usage: Usage): boolean {
  return usage.listed && usage.holders.length === 0;
}

function whyHeld(usage: Usage): string {
  return usage.listed
    ? usage.holders
        .map(({ pid, program, reason }) =>
          [pid, program, reason].filter((part) => part !== undefined).join(" "),
        )
        .join("; ")
    : usage.reason;
}

export type Reclaim =
  | { outcome: "reclaimed" | "not abandoned" }
  | { outcome: "left"; because: string };

function abandoned(
  root: string,
  name: string,
  observer: Observer,
  view: ProcessView,
): OwnerRecord | undefined {
  try {
    const candidate = candidateNamed(name);
    if (candidate === undefined) return undefined;
    const found = join(root, name);
    const record = readOwnerRecord(found, observer);
    if (
      record === undefined ||
      record.directory !== join(root, candidate.created) ||
      !isGone(record, observer, record.createdAtMs, view)
    ) {
      return undefined;
    }
    const { claimant } = candidate;
    if (
      claimant !== undefined &&
      !isGone(claimant, observer, lstatSync(found).ctimeMs, view)
    ) {
      return undefined;
    }
    return record;
  } catch {
    return undefined;
  }
}

export function reclaim(
  root: string,
  name: string,
  observer: Observer,
  view: ProcessView = systemView,
): Reclaim {
  const record = abandoned(root, name, observer, view);
  if (record === undefined) return { outcome: "not abandoned" };
  const found = join(root, name);
  const isAbsent = () => whenPresent(() => lstatSync(found)) === undefined;
  try {
    const running = whyStillRunning(record, found, observer, view);
    if (running !== undefined) {
      return isAbsent()
        ? { outcome: "not abandoned" }
        : { outcome: "left", because: running };
    }
    if (!isDeepStrictEqual(abandoned(root, name, observer, view), record)) {
      return { outcome: "not abandoned" };
    }
    const claimed = claimOf(record, observer);
    renameSync(found, claimed);
    const isSameCluster = isDeepStrictEqual(
      readOwnerRecord(claimed, observer),
      record,
    );
    const heldSince = whyInUse(record, [found, claimed], observer, view);
    if (!isSameCluster || heldSince !== undefined) {
      if (isAbsent()) renameSync(claimed, found);
      return heldSince === undefined
        ? { outcome: "not abandoned" }
        : { outcome: "left", because: heldSince };
    }
    for (const child of readdirSync(claimed)) {
      if (child === ownerFile) continue;
      rmSync(join(claimed, child), { recursive: true, force: true });
    }
    rmSync(join(claimed, ownerFile));
    rmdirSync(claimed);
    return { outcome: "reclaimed" };
  } catch (error) {
    return isMissing(error)
      ? { outcome: "not abandoned" }
      : {
          outcome: "left",
          because: `the reclaim failed (${errorCode(error)})`,
        };
  }
}

function whyStillRunning(
  record: OwnerRecord,
  found: string,
  observer: Observer,
  view: ProcessView,
): string | undefined {
  const processIdsAreOfThisBoot = record.bootId === observer.bootId;
  if (processIdsAreOfThisBoot) {
    if (!serversAreStopped(found, observer.uid, view)) {
      return "a recorded server was not confirmed stopped";
    }
    if (
      !postmasterIsStopped(
        join(found, dataFolder),
        join(record.directory, dataFolder),
        observer.uid,
        view,
      )
    ) {
      return "the postmaster that postmaster.pid names was not confirmed stopped";
    }
  }
  return whyInUse(record, [found], observer, view);
}

function whyInUse(
  record: OwnerRecord,
  locations: string[],
  observer: Observer,
  view: ProcessView,
): string | undefined {
  const usage = holdersOf(
    [...new Set([record.directory, ...locations])],
    observer.uid,
    view,
    record.bootId === observer.bootId ? record.startTime : undefined,
  );
  return isUnused(usage) ? undefined : whyHeld(usage);
}

export function reclaimAbandonedClusters(): void {
  const observer = ownIdentity();
  if (observer === undefined) return;
  try {
    const root = temporaryRoot();
    const outcomes = readdirSync(root)
      .filter((name) => name.startsWith(directoryPrefix))
      .map((name) => ({ name, ...reclaim(root, name, observer) }));
    const reclaimed = outcomes.filter(
      ({ outcome }) => outcome === "reclaimed",
    ).length;
    const left = outcomes.flatMap((it) =>
      it.outcome === "left" ? [`${it.name}: ${it.because}`] : [],
    );
    if (reclaimed + left.length > 0) {
      console.warn(
        [
          `Abandoned test clusters in ${root}: removed ${reclaimed}, left ${left.length} in place.`,
          ...left.map((line) => `  left ${line}`),
        ].join("\n"),
      );
    }
  } catch (error) {
    console.warn(`Did not look for abandoned test clusters: ${String(error)}`);
  }
}

type AtExit = () => boolean;

const releasesAtExit = new Set<AtExit>();

process.on("exit", () => {
  for (const release of [...releasesAtExit].reverse()) {
    try {
      release();
    } catch {}
  }
});

function releasedAtExit(release: AtExit): AtExit {
  const releaseUntilDone = () => {
    if (!releasesAtExit.has(releaseUntilDone)) return true;
    if (!release()) return false;
    releasesAtExit.delete(releaseUntilDone);
    return true;
  };
  releasesAtExit.add(releaseUntilDone);
  return releaseUntilDone;
}

export function clusterOptions(
  databaseDir: string,
  port: number,
  postgresFlags: string[],
  onLog: (message: unknown) => void,
): ConstructorParameters<typeof EmbeddedPostgres>[0] {
  return {
    databaseDir,
    user: "resolay",
    password: "resolay",
    port,
    persistent: true,
    initdbFlags: [
      "--encoding=UTF8",
      "--locale=C",
      "--locale-provider=builtin",
      "--builtin-locale=C.UTF-8",
    ],
    postgresFlags: ["-c", "fsync=off", ...postgresFlags],
    onLog,
  };
}

function forgetPostmasterOf(cluster: EmbeddedPostgres): void {
  // biome-ignore lint/complexity/useLiteralKeys: the library keeps its child process in a private field
  cluster["process"] = undefined;
}

export function clusterRememberingEveryPostmaster(
  options: ConstructorParameters<typeof EmbeddedPostgres>[0],
) {
  const library = new EmbeddedPostgres(options);
  let seenByLibrary: ChildProcess | undefined;
  let lastSpawned: PostmasterChild | undefined;
  Object.defineProperty(library, "process", {
    configurable: true,
    get: () => seenByLibrary,
    set: (child: ChildProcess | undefined) => {
      seenByLibrary = child;
      lastSpawned = child ?? lastSpawned;
    },
  });
  const state: ClusterState = {
    initialiseSettled: true,
    failedToStart: false,
    get postmaster() {
      return lastSpawned;
    },
  };
  return { library, state };
}

function hasExited(child: ChildProcess): boolean {
  if (child.pid === undefined) return true;
  if (child.exitCode !== null || child.signalCode !== null) return true;
  if (process.platform !== "linux") return false;
  const stat = processStat(child.pid);
  return stat === undefined || stat.state === "Z";
}

export type PostmasterChild = {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
  once(event: "exit", listener: () => void): unknown;
};

export type ClusterState = {
  initialiseSettled: boolean;
  failedToStart: boolean;
  readonly postmaster: PostmasterChild | undefined;
};

type PostmasterEnd =
  | { exited: false }
  | { exited: true; code: number | null; signal: NodeJS.Signals | null };

function signalNamed(number: number): NodeJS.Signals | null {
  const found = Object.entries(systemConstants.signals).find(
    ([, value]) => value === number,
  );
  return found === undefined ? null : (found[0] as NodeJS.Signals);
}

function endOf(
  child: PostmasterChild,
  view: ProcessView | null,
): PostmasterEnd {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exited: true, code: child.exitCode, signal: child.signalCode };
  }
  if (child.pid === undefined || view === null) return { exited: false };
  const stat = view.stat(child.pid);
  if (stat === undefined) return { exited: true, code: null, signal: null };
  if (stat.state !== "Z") return { exited: false };
  const status = stat.waitStatus;
  if (status === undefined) return { exited: true, code: null, signal: null };
  const signal = status & 0x7f;
  return signal === 0
    ? { exited: true, code: (status >> 8) & 0xff, signal: null }
    : { exited: true, code: null, signal: signalNamed(signal) };
}

export const procView = process.platform === "linux" ? systemView : null;

export async function stopPostmaster(
  child: PostmasterChild | undefined,
  patienceMs = stopWaitMs,
): Promise<void> {
  if (child === undefined || endOf(child, null).exited) return;
  const exited = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, patienceMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  child.kill("SIGINT");
  await exited;
}

function whyUnconfirmed(
  state: ClusterState,
  view: ProcessView | null,
): string | undefined {
  if (!state.initialiseSettled) {
    return "initialise() has not settled, so its initdb may still run";
  }
  if (state.postmaster === undefined) return undefined;
  const end = endOf(state.postmaster, view);
  if (!end.exited) return "its postmaster did not exit in time";
  if (end.signal !== null) return `its postmaster exited by ${end.signal}`;
  if (end.code === null) {
    return "its postmaster exited with a status this process could not read";
  }
  return end.code === 0 || state.failedToStart
    ? undefined
    : `its postmaster exited with code ${end.code}`;
}

function stopsOwnInitdb(
  directory: string,
  view: ProcessView,
  patienceMs: number,
): void {
  const uid = process.getuid?.();
  const usage =
    uid === undefined ? undefined : holdersOf([directory], uid, view);
  if (!usage?.listed) return;
  const pgdata = `--pgdata=${join(directory, dataFolder)}`;
  const isInitdbOfThisProcess = (pid: number) =>
    view.stat(pid)?.parent === process.pid &&
    view.cmdline(pid).includes(pgdata);
  for (const { running } of usage.holders) {
    if (
      running !== undefined &&
      running.stat.parent === process.pid &&
      running.command.includes(pgdata)
    ) {
      stops(
        running.stat,
        "SIGTERM",
        () => isInitdbOfThisProcess(running.stat.pid),
        view,
        patienceMs,
      );
    }
  }
}

export type Release = { released: true } | { released: false; because: string };

export function releaseClusterDirectory(
  directory: string,
  state: ClusterState,
  view: ProcessView | null = procView,
  patienceMs = stopWaitMs,
): Release {
  const child = state.postmaster;
  if (child !== undefined && !endOf(child, view).exited) {
    child.kill("SIGINT");
    if (view !== null) {
      waitsUntil(() => endOf(child, view).exited, patienceMs);
    }
  }
  if (!state.initialiseSettled && view !== null) {
    stopsOwnInitdb(directory, view, patienceMs);
  }
  const unconfirmed = whyUnconfirmed(state, view);
  if (unconfirmed !== undefined) {
    return { released: false, because: unconfirmed };
  }
  if (view !== null) {
    const held = whyStillHeld(directory, view, patienceMs);
    if (held !== undefined) return { released: false, because: held };
  }
  rmSync(directory, { recursive: true, force: true });
  return { released: true };
}

export function whyHeldByAnyProcess(
  directory: string,
  view: ProcessView,
): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return "this process has no user ID";
  const self = attempt(() => view.stat(process.pid));
  const startTime = "read" in self ? self.read?.startTime : undefined;
  const usage = holdersOf([directory], uid, view, startTime);
  return isUnused(usage) ? undefined : whyHeld(usage);
}

function whyStillHeld(
  directory: string,
  view: ProcessView,
  patienceMs: number,
): string | undefined {
  let because = whyHeldByAnyProcess(directory, view);
  const settles = () => {
    because = whyHeldByAnyProcess(directory, view);
    return because === undefined;
  };
  if (because !== undefined) waitsUntil(settles, patienceMs);
  return because;
}

export function recordServer(
  directory: string,
  pid: number | undefined,
  command: string[],
  view: ProcessView = systemView,
): void {
  const started =
    process.platform === "linux" && pid !== undefined
      ? view.stat(pid)
      : undefined;
  if (started === undefined) return;
  const record: ServerRecord = {
    pid: started.pid,
    startTime: started.startTime,
    command,
  };
  writeRecord(directory, `${processFilePrefix}${started.pid}.json`, record);
}

function exitOf(child: ChildProcess): Promise<unknown> {
  return hasExited(child)
    ? Promise.resolve()
    : Promise.race([once(child, "exit"), once(child, "error")]);
}

async function withTemporaryFilesIn<Result>(
  directory: string,
  run: () => Promise<Result>,
): Promise<Result> {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = directory;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

type ClusterOptions = {
  purpose: "test" | "e2e";
  port: number;
  database: string;
  postgresFlags?: string[];
};

export type OwnedCluster = {
  stop: () => Promise<void>;
  killedWithTheCluster: (server: ChildProcess) => Promise<() => void>;
};

async function start({
  purpose,
  port,
  database,
  postgresFlags = [],
}: ClusterOptions): Promise<OwnedCluster> {
  reclaimAbandonedClusters();
  const directory = mkdtempSync(
    join(temporaryRoot(), `${directoryPrefix}${purpose}-`),
  );
  let startLog: string[] | undefined = [];
  let library: EmbeddedPostgres | undefined;
  let state: ClusterState = {
    initialiseSettled: true,
    failedToStart: false,
    postmaster: undefined,
  };
  let keptBecause = "";
  const remove = releasedAtExit(() => {
    const release = releaseClusterDirectory(directory, state);
    if (!release.released) keptBecause = release.because;
    return release.released;
  });
  const stop = async () => {
    await stopPostmaster(state.postmaster);
    if (library !== undefined) forgetPostmasterOf(library);
    if (!remove()) {
      throw new Error(
        `Kept the ${purpose} cluster in ${directory}: ${keptBecause}. The next start reclaims it once nothing uses it.`,
      );
    }
  };
  try {
    const tracked = clusterRememberingEveryPostmaster(
      clusterOptions(
        join(directory, dataFolder),
        port,
        postgresFlags,
        (message) => startLog?.push(String(message)),
      ),
    );
    const cluster = tracked.library;
    library = cluster;
    state = tracked.state;
    const owner = ownIdentity();
    if (owner !== undefined) {
      const record: OwnerRecord = {
        ...owner,
        directory,
        createdAtMs: Date.now(),
      };
      writeRecord(directory, ownerFile, record);
    }
    state.initialiseSettled = false;
    await withTemporaryFilesIn(directory, () => cluster.initialise()).finally(
      () => {
        state.initialiseSettled = true;
      },
    );
    await cluster.start().catch((error: unknown) => {
      state.failedToStart = state.postmaster !== undefined;
      throw error;
    });
    await cluster.createDatabase(database);
    startLog = undefined;
  } catch (error) {
    const log = startLog?.join("") ?? "";
    await stop().catch(() => {});
    throw new Error(`The ${purpose} cluster did not start:\n${log}`, {
      cause: error,
    });
  }
  return {
    stop,
    killedWithTheCluster: async (server) => {
      const kill = releasedAtExit(() => {
        server.kill("SIGKILL");
        return true;
      });
      try {
        recordServer(directory, server.pid, server.spawnargs);
      } catch (error) {
        kill();
        await exitOf(server);
        throw error;
      }
      return kill;
    },
  };
}

let earlierStart: Promise<unknown> = Promise.resolve();

export function startOwnedCluster(
  options: ClusterOptions,
): Promise<OwnedCluster> {
  const started = earlierStart.then(() => start(options));
  earlierStart = started.catch(() => {});
  return started;
}
