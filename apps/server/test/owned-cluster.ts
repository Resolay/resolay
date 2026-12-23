import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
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

const directoryPrefix = "resolay-cluster-";
const claimMark = ".reclaim-";
const ownerFile = "owner.json";
const processFilePrefix = "process-";
const dataFolder = "data";
const largestRecordBytes = 4096;
const stopWaitMs = 10_000;
const stopPollMs = 25;

type OwnedProcess = { pid: number; startTime: string };

type ProcessIdentity = OwnedProcess & {
  uid: number;
  bootId: string;
  pidNamespace: string;
};

type OwnerRecord = ProcessIdentity & {
  directory: string;
  createdAtMs: number;
};

function temporaryRoot(): string {
  return resolve(tmpdir());
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function processStat(
  pid: number | "self",
): { state: string; startTime: string } | undefined {
  const stat = readIfPresent(`/proc/${pid}/stat`);
  if (stat === undefined) return undefined;
  const afterCommand = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const state = afterCommand[0];
  const startTime = afterCommand[19];
  if (state === undefined || startTime === undefined) {
    throw new Error(`/proc/${pid}/stat has no start time`);
  }
  return { state, startTime };
}

function ownIdentity(): ProcessIdentity | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const uid = process.getuid?.();
    const self = processStat("self");
    if (uid === undefined || self === undefined) return undefined;
    return {
      uid,
      pid: process.pid,
      startTime: self.startTime,
      bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      pidNamespace: readlinkSync("/proc/self/ns/pid"),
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

function readRecord(path: string, uid: number): Record<string, unknown> {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return {};
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.uid !== uid) return {};
    if (stat.size > largestRecordBytes) return {};
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  } finally {
    closeSync(file);
  }
}

function readOwnerRecord(
  directory: string,
  observer: ProcessIdentity,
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

function recordNames(record: OwnerRecord, root: string, name: string): boolean {
  const created = basename(record.directory);
  return (
    dirname(record.directory) === root &&
    (name === created || name.startsWith(`${created}${claimMark}`))
  );
}

function ownerIsGone(record: OwnerRecord, observer: ProcessIdentity): boolean {
  if (record.bootId !== observer.bootId) {
    return record.createdAtMs < bootedAtMs();
  }
  if (record.pidNamespace !== observer.pidNamespace) return false;
  return processStat(record.pid)?.startTime !== record.startTime;
}

const pauseCell = new Int32Array(new SharedArrayBuffer(4));

function pause(milliseconds: number) {
  Atomics.wait(pauseCell, 0, 0, milliseconds);
}

function isRunning({ pid, startTime }: OwnedProcess): boolean {
  const stat = processStat(pid);
  return (
    stat !== undefined && stat.state !== "Z" && stat.startTime === startTime
  );
}

function stops(owned: OwnedProcess, signal: NodeJS.Signals): boolean {
  try {
    process.kill(owned.pid, signal);
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
  const deadline = Date.now() + stopWaitMs;
  while (isRunning(owned)) {
    if (Date.now() >= deadline) return false;
    pause(stopPollMs);
  }
  return true;
}

function belongsTo(uid: number, pid: number): boolean {
  return statSync(`/proc/${pid}`).uid === uid;
}

function isPostmasterOf(dataDirectory: string, pid: number): boolean {
  const commandLine = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  const dataFlag = commandLine.indexOf("-D");
  return dataFlag !== -1 && commandLine[dataFlag + 1] === dataDirectory;
}

function postmasterIsStopped(
  dataDirectory: string,
  startedAs: string,
  uid: number,
): boolean {
  const pidFile = readIfPresent(join(dataDirectory, "postmaster.pid"));
  if (pidFile === undefined) return true;
  const pid = Number(pidFile.split("\n", 1)[0]);
  if (!isProcessId(pid)) return false;
  try {
    const found = processStat(pid);
    if (found === undefined || found.state === "Z") return true;
    if (!isPostmasterOf(startedAs, pid) || !belongsTo(uid, pid)) return false;
    return stops({ pid, startTime: found.startTime }, "SIGINT");
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
}

function ownedProcessesAreStopped(directory: string, uid: number): boolean {
  return readdirSync(directory)
    .filter((name) => name.startsWith(processFilePrefix))
    .every((name) => {
      const { pid, startTime } = readRecord(join(directory, name), uid);
      if (!isProcessId(pid) || typeof startTime !== "string") return true;
      const owned = { pid, startTime };
      try {
        if (!isRunning(owned)) return true;
        return belongsTo(uid, pid) && stops(owned, "SIGTERM");
      } catch (error) {
        if (isMissing(error)) return true;
        throw error;
      }
    });
}

type Reclaim = "reclaimed" | "left" | "not abandoned";

function reclaim(
  root: string,
  name: string,
  observer: ProcessIdentity,
): Reclaim {
  const found = join(root, name);
  let record: OwnerRecord | undefined;
  try {
    record = readOwnerRecord(found, observer);
    if (
      record === undefined ||
      !recordNames(record, root, name) ||
      !ownerIsGone(record, observer)
    ) {
      return "not abandoned";
    }
  } catch {
    return "not abandoned";
  }
  try {
    const claimed = `${record.directory}${claimMark}${randomBytes(6).toString("hex")}`;
    renameSync(found, claimed);
    if (!isDeepStrictEqual(readOwnerRecord(claimed, observer), record)) {
      renameSync(claimed, found);
      return "not abandoned";
    }
    const stopped =
      ownedProcessesAreStopped(claimed, observer.uid) &&
      postmasterIsStopped(
        join(claimed, dataFolder),
        join(record.directory, dataFolder),
        observer.uid,
      );
    if (!stopped) return "left";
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

const releasesAtExit = new Set<() => void>();

process.on("exit", () => {
  for (const release of [...releasesAtExit].reverse()) {
    try {
      release();
    } catch {}
  }
});

function releasedAtExit(release: () => void): () => void {
  const releaseOnce = () => {
    if (releasesAtExit.delete(releaseOnce)) release();
  };
  releasesAtExit.add(releaseOnce);
  return releaseOnce;
}

function recordOwner(directory: string) {
  const owner = ownIdentity();
  if (owner === undefined) return;
  const record: OwnerRecord = { ...owner, directory, createdAtMs: Date.now() };
  writeFileSync(join(directory, ownerFile), JSON.stringify(record), {
    flag: "wx",
  });
}

function recordProcess(directory: string, pid: number) {
  if (process.platform !== "linux") return;
  const stat = processStat(pid);
  if (stat === undefined) return;
  const owned: OwnedProcess = { pid, startTime: stat.startTime };
  writeFileSync(
    join(directory, `${processFilePrefix}${pid}.json`),
    JSON.stringify(owned),
  );
}

function removeCluster(directory: string) {
  try {
    const owner = ownIdentity();
    if (owner !== undefined) {
      const dataDirectory = join(directory, dataFolder);
      postmasterIsStopped(dataDirectory, dataDirectory, owner.uid);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
  killedWithTheCluster: (child: ChildProcess) => () => void;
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
  const remove = releasedAtExit(() => removeCluster(directory));
  let startLog: string[] | undefined = [];
  try {
    recordOwner(directory);
    const postgres = new EmbeddedPostgres({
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
    await withTemporaryFilesIn(directory, () => postgres.initialise());
    await postgres.start();
    const stop = () => postgres.stop().finally(remove);
    try {
      await postgres.createDatabase(database);
    } catch (error) {
      await stop();
      throw error;
    }
    startLog = undefined;
    return {
      stop,
      killedWithTheCluster: (child) => {
        if (child.pid !== undefined) recordProcess(directory, child.pid);
        return releasedAtExit(() => child.kill("SIGKILL"));
      },
    };
  } catch (error) {
    remove();
    throw new Error(
      `The ${purpose} cluster did not start:\n${startLog?.join("") ?? ""}`,
      { cause: error },
    );
  }
}

let earlierStart: Promise<unknown> = Promise.resolve();

export function startOwnedCluster(
  options: ClusterOptions,
): Promise<OwnedCluster> {
  const started = earlierStart.then(() => start(options));
  earlierStart = started.catch(() => {});
  return started;
}
