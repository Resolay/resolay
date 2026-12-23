import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createSandbox, startRunner } from "./cleanup-sandbox.ts";
import type { ProcessView } from "./owned-cluster.ts";
import type {
  Delivery,
  ProcessEntry,
  ProcessTable,
} from "./process-signals.ts";

const self = 100;
const uid = 1234;
const started: ProcessEntry = {
  pid: 200,
  startTime: "5000",
  name: "node",
  state: "S",
  parent: self,
  uid,
};

function tableWhereSignalsAre(delivery: Delivery) {
  const running = new Map([[started.pid, started]]);
  const sent: NodeJS.Signals[] = [];
  const table: ProcessTable = {
    self,
    uid,
    ids: () => [...running.keys()],
    entry: (pid) => running.get(pid),
    command: () => ["node", "runner.js"],
    sendIfStill: (target, signal) => {
      sent.push(signal);
      if (delivery === "sent") running.delete(target.pid);
      return delivery;
    },
  };
  return { table, sent };
}

const untracked = 300;

function failing(code: string): () => never {
  return () => {
    throw Object.assign(new Error(`${code} from the fake process view`), {
      code,
    });
  };
}

function viewOfAnUntrackedProcess(): ProcessView {
  return {
    ids: () => [untracked],
    stat: (pid) =>
      pid === untracked
        ? { pid, name: "postgres", state: "S", parent: 1, startTime: "6000" }
        : undefined,
    owner: () => process.getuid?.() ?? -1,
    cmdline: () => ["postgres: checkpointer"],
    cwd: () => "/",
    environ: () => ["PATH=/usr/bin"],
    exe: () => "/opt/postgres/bin/postgres",
    signal: () => {
      throw new Error("a sandbox signalled a process it did not track");
    },
  };
}

function sandboxOver(table: ProcessTable, view = viewOfAnUntrackedProcess()) {
  const box = createSandbox(() => {}, table, view, 0);
  onTestFinished(() => rmSync(box.root, { recursive: true, force: true }));
  box.startedHere.set(started.pid, started.startTime);
  return box;
}

test("a sandbox whose started process does not stop keeps its root, and names the root and the process it could not verify", async () => {
  const { table } = tableWhereSignalsAre("unverified");
  const box = sandboxOver(table);
  const removal = box.remove();
  await expect(removal).rejects.toThrow(`Kept ${box.root}`);
  await expect(removal).rejects.toThrow(
    `could not be verified, to: ${started.pid}.`,
  );
  expect(existsSync(box.temp)).toBe(true);
});

test("a sandbox whose started processes stop removes its root", async () => {
  const { table, sent } = tableWhereSignalsAre("sent");
  const box = sandboxOver(table);
  await box.remove();
  expect(sent).toEqual(["SIGKILL"]);
  expect(existsSync(box.root)).toBe(false);
});

function clusterKeptIn(temp: string): string {
  const kept = join(temp, "resolay-cluster-test-AbCdEf");
  mkdirSync(join(kept, "data"), { recursive: true });
  return kept;
}

test.for<[string, (temp: string) => Partial<ProcessView>, string]>([
  [
    "works in a cluster that was kept",
    (temp) => ({ cwd: () => join(clusterKeptIn(temp), "data") }),
    "300 postgres: checkpointer works in the directory",
  ],
  [
    "has the sandbox's temporary directory as TMPDIR",
    (temp) => ({ environ: () => [`TMPDIR=${temp}`] }),
    "300 postgres: checkpointer has the directory as TMPDIR",
  ],
  [
    "refuses to show its cwd",
    () => ({ cwd: failing("EACCES") }),
    "300 postgres: checkpointer its cwd could not be read (EACCES)",
  ],
  [
    "cannot be listed",
    () => ({ ids: failing("EIO") }),
    "the processes could not be listed (EIO)",
  ],
])(
  "a sandbox keeps its root while a process it did not track %s",
  async ([, held, because]) => {
    const view = viewOfAnUntrackedProcess();
    const box = sandboxOver(tableWhereSignalsAre("sent").table, view);
    Object.assign(view, held(box.temp));
    const removal = box.remove();
    await expect(removal).rejects.toThrow(`Kept ${box.root}`);
    await expect(removal).rejects.toThrow(because);
    expect(existsSync(box.temp)).toBe(true);
  },
);

test("a sandbox keeps its root when it could not read its processes while a runner ran", async () => {
  const { table } = tableWhereSignalsAre("sent");
  let readable = false;
  const box = sandboxOver({
    ...table,
    entry: (pid) => (readable ? table.entry(pid) : failing("EIO")()),
  });
  const run = startRunner(box, "pass", ["--eval", ""], { cwd: tmpdir() });
  expect(await run.ended).toEqual({ exitCode: 0, signal: null });
  readable = true;
  await expect(box.remove()).rejects.toThrow(
    /the processes it started could not be tracked \(Error: EIO/,
  );
  expect(existsSync(box.temp)).toBe(true);
});

test("a sandbox keeps its root when its processes cannot be read as it is removed", async () => {
  const { table, sent } = tableWhereSignalsAre("sent");
  const box = sandboxOver({ ...table, entry: failing("EACCES") });
  await expect(box.remove()).rejects.toThrow(/^Kept .*EACCES/);
  expect(sent).toEqual([]);
  expect(existsSync(box.temp)).toBe(true);
});
