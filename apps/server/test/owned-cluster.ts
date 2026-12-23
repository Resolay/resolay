import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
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
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import EmbeddedPostgres from "embedded-postgres";
import {
  type Outcome,
  signalProcess,
  systemProcessTable,
} from "./process-signals.ts";

const directoryPrefix = "resolay-cluster-";
const createdName = /^resolay-cluster-(?:test|e2e)-[A-Za-z0-9]{6}$/;
const claimMark = ".reclaim-";
const claimantInName =
  /^\.reclaim-(\d+)-(\d+)-(\d+)-([0-9a-f-]{36})-[0-9a-f]{12}$/;
const namespaceLink = /^pid:\[(\d+)\]$/;
const ownerFile = "owner.json";
const processFilePrefix = "process-";
const dataFolder = "data";
const largestRecordBytes = 4096;
const stopWaitMs = 10_000;
const stopPollMs = 25;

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

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

function whenPresent<Result>(read: () => Result): Result | undefined {
  try {
    return read();
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export type ProcessStat = {
  pid: number;
  state: string;
  parent: number;
  startTime: string;
};

function processStat(pid: number | "self"): ProcessStat | undefined {
  const stat = whenPresent(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  if (stat === undefined) return undefined;
  const afterCommand = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const state = afterCommand[0];
  const startTime = afterCommand[19];
  if (state === undefined || startTime === undefined) {
    throw new Error(`/proc/${pid}/stat has no start time`);
  }
  return {
    pid: Number(stat.slice(0, stat.indexOf(" "))),
    state,
    parent: Number(afterCommand[1]),
    startTime,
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
      !/^[0-9a-f-]{36}$/.test(bootId) ||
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
    typeof startTime !== "string" ||
    typeof bootId !== "string" ||
    typeof pidNamespace !== "string" ||
    typeof createdAs !== "string" ||
    typeof createdAtMs !== "number"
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
  const [, pid, startTime, namespace, bootId] = claimant;
  if (startTime === undefined || bootId === undefined) return undefined;
  return {
    created,
    claimant: {
      pid: Number(pid),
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
        typeof startTime !== "string" ||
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

type DirectoryUser = { stat: ProcessStat; command: string[] };

type Usage = { readable: true; users: DirectoryUser[] } | { readable: false };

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

function usersOf(given: string[], uid: number, view: ProcessView): Usage {
  let directories: string[];
  let ids: number[];
  try {
    directories = asGivenAndResolved(given);
    ids = view.ids();
  } catch {
    return { readable: false };
  }
  const users: DirectoryUser[] = [];
  for (const pid of ids) {
    try {
      const stat = view.stat(pid);
      if (stat === undefined || stat.state === "Z" || view.owner(pid) !== uid) {
        continue;
      }
      const command = view.cmdline(pid);
      if (
        command.some((argument) => namesAny(argument, directories)) ||
        isWithin(view.cwd(pid), directories) ||
        view
          .environ(pid)
          .some(
            (entry) =>
              entry.startsWith("PGDATA=") &&
              isWithin(entry.slice("PGDATA=".length), directories),
          )
      ) {
        users.push({ stat, command });
      }
    } catch (error) {
      if (!isMissing(error)) return { readable: false };
    }
  }
  return { readable: true, users };
}

function isUnused(usage: Usage): boolean {
  return usage.readable && usage.users.length === 0;
}

export type Reclaim = "reclaimed" | "left" | "not abandoned";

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
  if (record === undefined) return "not abandoned";
  const found = join(root, name);
  try {
    const claimed = claimOf(record, observer);
    renameSync(found, claimed);
    if (!isDeepStrictEqual(readOwnerRecord(claimed, observer), record)) {
      renameSync(claimed, found);
      return "not abandoned";
    }
    const ranUnderThisBoot = record.bootId === observer.bootId;
    const stopped =
      !ranUnderThisBoot ||
      (serversAreStopped(claimed, observer.uid, view) &&
        postmasterIsStopped(
          join(claimed, dataFolder),
          join(record.directory, dataFolder),
          observer.uid,
          view,
        ) &&
        isUnused(usersOf([record.directory, claimed], observer.uid, view)));
    if (!stopped) {
      if (!existsSync(record.directory)) renameSync(claimed, record.directory);
      return "left";
    }
    for (const child of readdirSync(claimed)) {
      if (child === ownerFile) continue;
      rmSync(join(claimed, child), { recursive: true, force: true });
    }
    rmSync(join(claimed, ownerFile));
    rmdirSync(claimed);
    return "reclaimed";
  } catch (error) {
    return isMissing(error) ? "not abandoned" : "left";
  }
}

export function reclaimAbandonedClusters(): void {
  const observer = ownIdentity();
  if (observer === undefined) return;
  try {
    const root = temporaryRoot();
    const outcomes = readdirSync(root)
      .filter((name) => name.startsWith(directoryPrefix))
      .map((name) => reclaim(root, name, observer));
    const reclaimed = outcomes.filter((it) => it === "reclaimed").length;
    const left = outcomes.filter((it) => it === "left").length;
    if (reclaimed + left > 0) {
      console.warn(
        `Abandoned test clusters in ${root}: removed ${reclaimed}, left ${left} in place.`,
      );
    }
  } catch (error) {
    console.warn(`Did not look for abandoned test clusters: ${String(error)}`);
  }
}

type Release = () => boolean;

const releasesAtExit = new Set<Release>();

process.on("exit", () => {
  for (const release of [...releasesAtExit].reverse()) {
    try {
      release();
    } catch {}
  }
});

function releasedAtExit(release: Release): Release {
  const releaseUntilDone = () => {
    if (!releasesAtExit.has(releaseUntilDone)) return true;
    if (!release()) return false;
    releasesAtExit.delete(releaseUntilDone);
    return true;
  };
  releasesAtExit.add(releaseUntilDone);
  return releaseUntilDone;
}

function hasExited(child: ChildProcess): boolean {
  if (child.pid === undefined) return true;
  if (child.exitCode !== null || child.signalCode !== null) return true;
  if (process.platform !== "linux") return false;
  const stat = processStat(child.pid);
  return stat === undefined || stat.state === "Z";
}

function exits(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (hasExited(child)) return true;
  child.kill(signal);
  return process.platform === "linux" && waitsUntil(() => hasExited(child));
}

function initdbIsStopped(
  users: DirectoryUser[],
  dataDirectory: string,
  view: ProcessView,
  patienceMs: number,
): boolean {
  const pgdata = `--pgdata=${dataDirectory}`;
  const isInitdbOfThisProcess = (pid: number) =>
    view.stat(pid)?.parent === process.pid &&
    view.cmdline(pid).includes(pgdata);
  return users
    .filter(
      ({ stat, command }) =>
        stat.parent === process.pid && command.includes(pgdata),
    )
    .every(({ stat }) =>
      stops(
        stat,
        "SIGTERM",
        () => isInitdbOfThisProcess(stat.pid),
        view,
        patienceMs,
      ),
    );
}

export function releaseClusterDirectory(
  directory: string,
  view: ProcessView = systemView,
  patienceMs = stopWaitMs,
): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  let usage = usersOf([directory], uid, view);
  if (
    !usage.readable ||
    !initdbIsStopped(usage.users, join(directory, dataFolder), view, patienceMs)
  ) {
    return false;
  }
  const settles = () => {
    usage = usersOf([directory], uid, view);
    return !usage.readable || isUnused(usage);
  };
  if (!isUnused(usage)) waitsUntil(settles, patienceMs);
  if (!isUnused(usage)) return false;
  rmSync(directory, { recursive: true, force: true });
  return true;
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
  let postgres: EmbeddedPostgres | undefined;
  const postmaster = (): ChildProcess | undefined =>
    // biome-ignore lint/complexity/useLiteralKeys: the library keeps its child process in a private field
    postgres?.["process"];
  const remove = releasedAtExit(() => {
    const running = postmaster();
    if (running !== undefined && !exits(running, "SIGINT")) return false;
    return releaseClusterDirectory(directory);
  });
  const stop = async () => {
    const running = postmaster();
    if (running !== undefined && !hasExited(running)) {
      await postgres?.stop().catch(() => {});
    }
    if (!remove()) {
      throw new Error(
        `Kept the ${purpose} cluster in ${directory}, since a process still uses it or could not be read. The next start reclaims it once nothing uses it.`,
      );
    }
  };
  try {
    const cluster = new EmbeddedPostgres({
      databaseDir: join(directory, dataFolder),
      user: "resolay",
      password: "resolay",
      port,
      persistent: false,
      initdbFlags: [
        "--encoding=UTF8",
        "--locale=C",
        "--locale-provider=builtin",
        "--builtin-locale=C.UTF-8",
      ],
      postgresFlags,
      onLog: (message) => startLog?.push(String(message)),
    });
    postgres = cluster;
    const owner = ownIdentity();
    if (owner !== undefined) {
      const record: OwnerRecord = {
        ...owner,
        directory,
        createdAtMs: Date.now(),
      };
      writeRecord(directory, ownerFile, record);
    }
    await withTemporaryFilesIn(directory, () => cluster.initialise());
    await cluster.start();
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
