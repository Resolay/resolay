import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import {
  createSandbox,
  killRunnerAndChildren,
  type Run,
  runningProcesses,
} from "./cleanup-sandbox.ts";
import {
  type Delivery,
  type ProcessEntry,
  type ProcessTable,
  signalProcess,
  signalStarted,
  systemProcessTable,
} from "./process-signals.ts";

const user = 1000;
const self = 4000;

type Listed = Pick<ProcessEntry, "pid" | "parent" | "startTime"> &
  Partial<ProcessEntry>;

const host: Listed[] = [
  { pid: 1, parent: 0, startTime: "1", name: "systemd", uid: 0 },
  { pid: 2, parent: 0, startTime: "1", name: "kthreadd", uid: 0 },
  { pid: 700, parent: 1, startTime: "50", name: "systemd", uid: user },
  { pid: 900, parent: 700, startTime: "60", name: "gateway" },
  { pid: 3900, parent: 900, startTime: "300", name: "vitest" },
  { pid: self, parent: 3900, startTime: "310", name: "node" },
  { pid: 4100, parent: 900, startTime: "320", name: "editor" },
  { pid: 4200, parent: 1, startTime: "330", name: "agent" },
];

const runner: Listed = { pid: 5000, parent: self, startTime: "400" };
const postmaster: Listed = {
  pid: 5001,
  parent: 5000,
  startTime: "410",
  name: "postgres",
};
const backend: Listed = {
  pid: 5002,
  parent: 5001,
  startTime: "420",
  name: "postgres",
};
const server: Listed = { pid: 5003, parent: 5000, startTime: "430" };

type Sent = { pid: number; signal: NodeJS.Signals };

function processTable(
  listed: Listed[],
  options: {
    delivery?: Delivery;
    beforeSend?: (live: Map<number, ProcessEntry>) => void;
  } = {},
) {
  const live = new Map<number, ProcessEntry>(
    listed.map((it) => [
      it.pid,
      { name: "node", state: "S", uid: user, ...it },
    ]),
  );
  const sent: Sent[] = [];
  const table: ProcessTable = {
    self,
    uid: user,
    ids: () => [...live.keys()],
    entry: (pid) => live.get(pid),
    command: (pid) => (live.has(pid) ? [`/bin/process-${pid}`] : []),
    sendIfStill: (target, signal) => {
      options.beforeSend?.(live);
      if (options.delivery === "unverified") return "unverified";
      const now = live.get(target.pid);
      if (
        now === undefined ||
        now.state === "Z" ||
        now.startTime !== target.startTime
      ) {
        return "gone";
      }
      sent.push({ pid: target.pid, signal });
      live.delete(target.pid);
      return "sent";
    },
  };
  return { table, sent, live };
}

function sandboxOn(table: ProcessTable, started: Listed[] = []) {
  let remove: (() => Promise<void>) | undefined;
  const box = createSandbox(
    (it) => {
      remove = it;
    },
    table,
    null,
  );
  onTestFinished(() => rmSync(box.root, { recursive: true, force: true }));
  for (const it of started) box.startedHere.set(it.pid, it.startTime);
  return {
    box,
    remove: () => {
      if (remove === undefined) throw new Error("no removal registered");
      return remove();
    },
  };
}

let realKill: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  realKill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw new Error("a test of process signals sent a real signal");
  });
});

afterEach(() => {
  expect(realKill).not.toHaveBeenCalled();
  realKill.mockRestore();
});

describe("removing a cleanup sandbox", () => {
  test("that started nothing signals no process, although the parent of PID 1 is not listed", async () => {
    const { table, sent } = processTable(host);
    await sandboxOn(table).remove();
    expect(sent).toEqual([]);
  });

  test("stops what its runner started, the postmaster with SIGINT, and nothing else", async () => {
    const { table, sent, live } = processTable([
      ...host,
      runner,
      postmaster,
      backend,
      server,
    ]);
    await sandboxOn(table, [runner]).remove();
    expect(sent).toEqual(
      expect.arrayContaining([
        { pid: 5000, signal: "SIGKILL" },
        { pid: 5001, signal: "SIGINT" },
        { pid: 5002, signal: "SIGINT" },
        { pid: 5003, signal: "SIGKILL" },
      ]),
    );
    expect(sent).toHaveLength(4);
    expect([...live.keys()]).toEqual(host.map(({ pid }) => pid));
  });

  test("does not take a process whose parent is neither listed nor started by the sandbox", async () => {
    const orphan: Listed = { pid: 6000, parent: 7777, startTime: "500" };
    const itsChild: Listed = { pid: 6001, parent: 6000, startTime: "510" };
    const { table, sent } = processTable([...host, runner, orphan, itsChild]);
    const { box, remove } = sandboxOn(table, [runner]);
    expect(runningProcesses(box).map(({ pid }) => pid)).toEqual([5000]);
    await remove();
    expect(sent).toEqual([{ pid: 5000, signal: "SIGKILL" }]);
  });

  test("does not take the child of a started process that has exited and is no longer listed", async () => {
    const leftChild: Listed = { pid: 5005, parent: 5000, startTime: "440" };
    const { table, sent } = processTable([...host, leftChild]);
    await sandboxOn(table, [runner]).remove();
    expect(sent).toEqual([]);
  });

  test("signals neither a later process that reuses a started process ID nor its children", async () => {
    const reused: Listed = { pid: 5000, parent: 900, startTime: "999" };
    const reusedChild: Listed = { pid: 5010, parent: 5000, startTime: "1000" };
    const { table, sent } = processTable([...host, reused, reusedChild]);
    await sandboxOn(table, [runner]).remove();
    expect(sent).toEqual([]);
  });

  test("signals no protected process even when it was recorded as started", async () => {
    const { table, sent } = processTable(host);
    await sandboxOn(
      table,
      host.filter(({ pid }) => [1, 2, 900, 3900, self].includes(pid)),
    ).remove();
    expect(sent).toEqual([]);
  });

  test("signals no process of another user and no zombie", async () => {
    const rootChild: Listed = { ...server, uid: 0 };
    const zombie: Listed = { ...postmaster, state: "Z" };
    const { table, sent } = processTable([...host, runner, rootChild, zombie]);
    await sandboxOn(table, [runner]).remove();
    expect(sent).toEqual([{ pid: 5000, signal: "SIGKILL" }]);
  });

  test("says which processes it could not verify and sends them nothing", async () => {
    const { table, sent } = processTable([...host, runner, server], {
      delivery: "unverified",
    });
    const { box, remove } = sandboxOn(table, [runner]);
    const removal = remove();
    await expect(removal).rejects.toThrow(/5000.*5003|5003.*5000/);
    await expect(removal).rejects.toThrow(
      /could not be verified, to: (?:5000, 5003|5003, 5000)\./,
    );
    expect(sent).toEqual([]);
    expect(existsSync(box.root)).toBe(true);
  });

  test("kills the runner and the children it chooses, and leaves the other children running", async () => {
    const worker: Listed = { pid: 5004, parent: 5000, startTime: "450" };
    const { table, sent } = processTable([
      ...host,
      runner,
      postmaster,
      server,
      worker,
    ]);
    const { box, remove } = sandboxOn(table, [runner]);
    const run = { process: { pid: runner.pid } } as Run;
    const outcomes = killRunnerAndChildren(
      box,
      run,
      ({ pid }) => pid === worker.pid,
    );
    expect(outcomes).toEqual(["sent", "sent"]);
    expect(sent).toEqual([
      { pid: 5004, signal: "SIGKILL" },
      { pid: 5000, signal: "SIGKILL" },
    ]);
    expect(runningProcesses(box).map(({ pid }) => pid)).toEqual([5001, 5003]);
    await remove();
  });
});

describe("signalling one process", () => {
  test.for<[string, { pid: number; startTime: string }]>([
    ["PID 0", { pid: 0, startTime: "1" }],
    ["PID 1", { pid: 1, startTime: "1" }],
    ["a negative PID", { pid: -5000, startTime: "400" }],
    ["a fractional PID", { pid: 5000.5, startTime: "400" }],
    ["this process", { pid: self, startTime: "310" }],
    ["its parent", { pid: 3900, startTime: "300" }],
    ["an earlier ancestor", { pid: 900, startTime: "60" }],
    ["an empty start time", { pid: 5000, startTime: "" }],
    ["a start time that is not a number", { pid: 5000, startTime: "4e2" }],
  ])("refuses %s", ([, target]) => {
    const { table, sent } = processTable([...host, runner]);
    expect(signalProcess(table, target, "SIGKILL")).toBe("refused");
    expect(sent).toEqual([]);
  });

  test("refuses a process of another user", () => {
    const { table, sent } = processTable([...host, { ...runner, uid: 0 }]);
    expect(signalProcess(table, runner, "SIGKILL")).toBe("refused");
    expect(sent).toEqual([]);
  });

  test.for<[string, Listed[]]>([
    ["has exited", host],
    [
      "has exited and its PID belongs to a later process",
      [...host, { ...runner, startTime: "999" }],
    ],
    ["is a zombie", [...host, { ...runner, state: "Z" }]],
  ])("sends nothing to a process that %s", ([, listed]) => {
    const { table, sent } = processTable(listed);
    expect(signalProcess(table, runner, "SIGKILL")).toBe("gone");
    expect(sent).toEqual([]);
  });

  test("sends nothing when the PID is reused between the check and the send", () => {
    const { table, sent } = processTable([...host, runner], {
      beforeSend: (live) => {
        live.set(5000, {
          ...(live.get(5000) as ProcessEntry),
          startTime: "999",
        });
      },
    });
    expect(signalProcess(table, runner, "SIGKILL")).toBe("gone");
    expect(sent).toEqual([]);
  });

  test("reports a process it cannot verify at the send and sends it nothing", () => {
    const { table, sent } = processTable([...host, runner], {
      delivery: "unverified",
    });
    expect(signalProcess(table, runner, "SIGKILL")).toBe("unverified");
    expect(sent).toEqual([]);
  });

  test("sends the signal to the process it was given", () => {
    const { table, sent } = processTable([...host, runner]);
    expect(signalProcess(table, runner, "SIGTERM")).toBe("sent");
    expect(sent).toEqual([{ pid: 5000, signal: "SIGTERM" }]);
  });

  test("signalling what a sandbox started reaches descendants only", () => {
    const { table, sent } = processTable([
      ...host,
      runner,
      postmaster,
      backend,
    ]);
    const started = new Map([[runner.pid, runner.startTime]]);
    const outcomes = signalStarted(started, table, () => "SIGKILL");
    expect(outcomes.map(({ outcome }) => outcome)).toEqual([
      "sent",
      "sent",
      "sent",
    ]);
    expect(sent.map(({ pid }) => pid).sort()).toEqual([5000, 5001, 5002]);
  });
});

describe.skipIf(process.platform !== "linux")(
  "reading the process table",
  () => {
    function proc() {
      const directory = mkdtempSync(join(tmpdir(), "resolay-proc-"));
      onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
      mkdirSync(join(directory, "5000"));
      return { directory, table: systemProcessTable(directory) };
    }

    test("takes a process without a stat or cmdline as exited", () => {
      const { table } = proc();
      expect(table.ids()).toEqual([5000]);
      expect(table.entry(5000)).toBeUndefined();
      expect(table.command(5000)).toEqual([]);
    });

    test("fails when a stat or cmdline exists and cannot be read", () => {
      const { directory, table } = proc();
      mkdirSync(join(directory, "5000", "stat"));
      mkdirSync(join(directory, "5000", "cmdline"));
      expect(() => table.entry(5000)).toThrow("EISDIR");
      expect(() => table.command(5000)).toThrow("EISDIR");
    });

    test("fails when a stat has no start time", () => {
      const { directory, table } = proc();
      writeFileSync(join(directory, "5000", "stat"), "5000 (node) S 1");
      expect(() => table.entry(5000)).toThrow("has no start time");
    });

    test("fails when the processes cannot be listed", () => {
      const { directory } = proc();
      const table = systemProcessTable(join(directory, "missing"));
      expect(() => table.ids()).toThrow("ENOENT");
    });
  },
);
