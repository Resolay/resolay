import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  type ClusterState,
  clusterOptions,
  clusterRememberingEveryPostmaster,
  type Observer,
  type PostmasterChild,
  type ProcessView,
  reclaim,
  recordServer,
  releaseClusterDirectory,
  stopPostmaster,
} from "./owned-cluster.ts";

const thisUser = process.getuid?.() ?? -1;
const anotherUser = thisUser + 1;
const observer: Observer = {
  uid: thisUser,
  pid: 1000,
  startTime: "9000",
  bootId: "11111111-1111-4111-8111-111111111111",
  pidNamespace: "pid:[4026531836]",
};
const exitedOwner = 999;
const name = "resolay-cluster-test-AbCdEf";
const postgresBinary = "/opt/postgres/bin/postgres";

type FakeProcess = {
  pid: number;
  uid?: number;
  parent?: number;
  startTime?: string;
  state?: string;
  waitStatus?: number;
  cmdline?: () => string[];
  cwd?: () => string;
  environ?: () => string[];
  exe?: string;
};

type Sent = { pid: number; signal: NodeJS.Signals };

function failing(code: string): () => never {
  return () => {
    throw Object.assign(new Error(`${code} from the fake process view`), {
      code,
    });
  };
}

type Delivered = Exclude<ReturnType<ProcessView["signal"]>, "gone">;

function fakeProcesses(...running: FakeProcess[]) {
  return fakeProcessesWhereSignalsAre("sent", ...running);
}

function fakeProcessesWhereSignalsAre(
  delivered: Delivered,
  ...running: FakeProcess[]
) {
  const table = new Map(running.map((it) => [it.pid, it]));
  const sent: Sent[] = [];
  const found = (pid: number): FakeProcess => {
    const it = table.get(pid);
    if (it === undefined) failing("ENOENT")();
    return it as FakeProcess;
  };
  const view: ProcessView = {
    ids: () => [...table.keys()],
    stat: (pid) => {
      const it = table.get(pid);
      return it === undefined
        ? undefined
        : {
            pid,
            state: it.state ?? "S",
            parent: it.parent ?? 1,
            startTime: it.startTime ?? "5000",
            ...(it.waitStatus === undefined
              ? {}
              : { waitStatus: it.waitStatus }),
          };
    },
    owner: (pid) => found(pid).uid ?? thisUser,
    cmdline: (pid) => (found(pid).cmdline ?? (() => ["sleep", "60"]))(),
    cwd: (pid) => (found(pid).cwd ?? (() => "/"))(),
    environ: (pid) => (found(pid).environ ?? (() => ["PATH=/usr/bin"]))(),
    exe: (pid) => found(pid).exe ?? "/usr/bin/sleep",
    signal: (target, signal) => {
      sent.push({ pid: target.pid, signal });
      if (delivered === "sent") table.delete(target.pid);
      return delivered;
    },
  };
  return { view, sent };
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "resolay-cluster-reclaim-mock-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function temporaryRootThroughALink() {
  const real = temporaryRoot();
  const root = `${real}-link`;
  symlinkSync(real, root);
  onTestFinished(() => rmSync(root, { force: true }));
  return { root, real };
}

const hostProcessesNotStartedByThisCode: FakeProcess[] = [
  {
    pid: 1500,
    cmdline: () => ["/usr/lib/systemd/systemd", "--user"],
    environ: failing("EACCES"),
  },
  {
    pid: 1501,
    cmdline: () => ["(sd-pam)"],
    cwd: failing("EPERM"),
    environ: failing("EACCES"),
  },
  {
    pid: 1502,
    cmdline: () => ["/usr/bin/ssh-agent", "-D", "-a", "/run/user/agent.sock"],
    environ: failing("EACCES"),
  },
];

function refusedEnvironOf(pid: number, command: string[]): FakeProcess {
  return { pid, cmdline: () => command, environ: failing("EACCES") };
}

function unreadableProcessOfAnotherUser(pid: number): FakeProcess {
  return {
    pid,
    uid: anotherUser,
    cwd: failing("EACCES"),
    environ: failing("EACCES"),
  };
}

function abandonedCluster(root: string): string {
  const directory = join(root, name);
  mkdirSync(join(directory, "data"), { recursive: true });
  writeFileSync(join(directory, "data", "PG_VERSION"), "18\n");
  writeFileSync(
    join(directory, "owner.json"),
    JSON.stringify({
      ...observer,
      pid: exitedOwner,
      startTime: "4000",
      directory,
      createdAtMs: Date.now(),
    }),
  );
  return directory;
}

function contentsOf(directory: string) {
  return readdirSync(directory, { recursive: true }).sort();
}

function claimedIn(root: string): string | undefined {
  const claimed = readdirSync(root).find((entry) =>
    entry.includes(".reclaim-"),
  );
  return claimed === undefined ? undefined : join(root, claimed);
}

function expectLeft(
  root: string,
  directory: string,
  view: ProcessView,
  sent: Sent[],
  because = "",
) {
  const contents = contentsOf(directory);
  expect(reclaim(root, name, observer, view)).toEqual({
    outcome: "left",
    because: expect.stringContaining(because),
  });
  expect(readdirSync(root)).toEqual([name]);
  expect(contentsOf(directory)).toEqual(contents);
  expect(sent).toEqual([]);
}

function expectReclaimed(root: string, view: ProcessView) {
  expect(reclaim(root, name, observer, view)).toEqual({
    outcome: "reclaimed",
  });
  expect(readdirSync(root)).toEqual([]);
}

function clusterOfThisRun() {
  const root = temporaryRoot();
  const directory = join(root, name);
  mkdirSync(join(directory, "data"), { recursive: true });
  writeFileSync(join(directory, "data", "PG_VERSION"), "18\n");
  return directory;
}

type PostmasterEnding =
  | { code: number; signal: null }
  | { code: null; signal: NodeJS.Signals }
  | "never";

function fakePostmaster(pid: number, ending: PostmasterEnding) {
  const events = new EventEmitter();
  const received: NodeJS.Signals[] = [];
  const postmaster: {
    -readonly [Field in keyof PostmasterChild]: PostmasterChild[Field];
  } = {
    pid,
    exitCode: null,
    signalCode: null,
    kill(signal) {
      received.push(signal);
      if (ending !== "never") {
        postmaster.exitCode = ending.code;
        postmaster.signalCode = ending.signal;
        events.emit("exit");
      }
      return true;
    },
    once(event, listener) {
      events.once(event, listener);
    },
  };
  return { postmaster, received };
}

function settled(
  postmaster?: PostmasterChild,
  observed: Partial<ClusterState> = {},
): ClusterState {
  return {
    initialiseSettled: true,
    failedToStart: false,
    postmaster,
    ...observed,
  };
}

function expectKept(
  directory: string,
  view: ProcessView | null,
  because = "",
  state = settled(),
) {
  const contents = contentsOf(directory);
  expect(releaseClusterDirectory(directory, state, view, 0)).toEqual({
    released: false,
    because: expect.stringContaining(because),
  });
  expect(contentsOf(directory)).toEqual(contents);
}

function expectReleased(
  directory: string,
  view: ProcessView | null,
  state = settled(),
) {
  expect(releaseClusterDirectory(directory, state, view, 0)).toEqual({
    released: true,
  });
  expect(existsSync(directory)).toBe(false);
}

describe("by the refused-read rule, a process of this user whose cwd or environ the kernel refuses to show (EACCES, EPERM) was not started by this code", () => {
  test("so a reclaim removes the directory of an exited owner on a host with systemd --user, sd-pam and ssh-agent", () => {
    const root = temporaryRoot();
    abandonedCluster(root);
    const { view, sent } = fakeProcesses(...hostProcessesNotStartedByThisCode);
    expectReclaimed(root, view);
    expect(sent).toEqual([]);
  });

  test("so a release removes the directory on a host with systemd --user, sd-pam and ssh-agent", () => {
    const directory = clusterOfThisRun();
    const { view, sent } = fakeProcesses(...hostProcessesNotStartedByThisCode);
    expectReleased(directory, view);
    expect(sent).toEqual([]);
  });

  test("unless its arguments name the directory, which a reclaim then leaves and a release keeps", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const user = refusedEnvironOf(2010, [
      "initdb",
      `--pgdata=${join(directory, "data")}`,
    ]);
    const { view, sent } = fakeProcesses(
      ...hostProcessesNotStartedByThisCode,
      user,
    );
    expectLeft(
      root,
      directory,
      view,
      sent,
      "2010 initdb names the directory in its arguments",
    );
    const ours = clusterOfThisRun();
    expectKept(
      ours,
      fakeProcesses(
        ...hostProcessesNotStartedByThisCode,
        refusedEnvironOf(4010, ["initdb", `--pgdata=${join(ours, "data")}`]),
      ).view,
      "4010 initdb names the directory in its arguments",
    );
  });

  test.for<[string, FakeProcess, string]>([
    ["postgres", refusedEnvironOf(0, [postgresBinary, "--single"]), "postgres"],
    ["initdb", refusedEnvironOf(0, ["/opt/postgres/bin/initdb"]), "initdb"],
    [
      "pg_ctl",
      refusedEnvironOf(0, ["/opt/postgres/bin/pg_ctl", "stop"]),
      "pg_ctl",
    ],
    [
      "postmaster",
      refusedEnvironOf(0, ["/opt/postgres/bin/postmaster"]),
      "postmaster",
    ],
    [
      "a retitled checkpointer",
      refusedEnvironOf(0, ["postgres: checkpointer   "]),
      "postgres: checkpointer",
    ],
    [
      "a retitled backend",
      refusedEnvironOf(0, ["postgres: resolay resolay 127.0.0.1(51234) idle"]),
      "postgres: resolay resolay 127.0.0.1(51234) idle",
    ],
    [
      "a process whose executable is postgres",
      { ...refusedEnvironOf(0, ["worker"]), exe: postgresBinary },
      "worker",
    ],
  ])(
    "unless it is a PostgreSQL program (%s), which a reclaim then leaves and a release keeps",
    ([, program, shown]) => {
      const because = `${shown} its environ could not be read (EACCES) and it is a PostgreSQL program`;
      const root = temporaryRoot();
      const directory = abandonedCluster(root);
      const { view, sent } = fakeProcesses(
        ...hostProcessesNotStartedByThisCode,
        { ...program, pid: 2011 },
      );
      expectLeft(root, directory, view, sent, `2011 ${because}`);
      expectKept(
        clusterOfThisRun(),
        fakeProcesses(...hostProcessesNotStartedByThisCode, {
          ...program,
          pid: 4011,
        }).view,
        `4011 ${because}`,
      );
    },
  );
});

describe("a process of this user holds the directory", () => {
  test.for(["TMPDIR", "TMP", "TEMP"])(
    "when its %s is inside it, as TMPDIR is for initdb and its children during initialise()",
    (variable) => {
      const root = temporaryRoot();
      const directory = abandonedCluster(root);
      const { view, sent } = fakeProcesses({
        pid: 2020,
        cmdline: () => ["sh", "-c", "postgres --single"],
        environ: () => ["PATH=/usr/bin", `${variable}=${directory}`],
      });
      expectLeft(
        root,
        directory,
        view,
        sent,
        `2020 sh has the directory as ${variable}`,
      );
      const ours = clusterOfThisRun();
      expectKept(
        ours,
        fakeProcesses({
          pid: 4020,
          cmdline: () => ["sh"],
          environ: () => [`${variable}=${ours}`],
        }).view,
        `4020 sh has the directory as ${variable}`,
      );
    },
  );

  test("when its working directory was deleted under it", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const { view, sent } = fakeProcesses({
      pid: 2021,
      cmdline: () => ["postgres: checkpointer   "],
      cwd: () => `${join(directory, "data")} (deleted)`,
    });
    expectLeft(
      root,
      directory,
      view,
      sent,
      "2021 postgres: checkpointer works in the directory, which was deleted under it",
    );
    const ours = clusterOfThisRun();
    expectKept(
      ours,
      fakeProcesses({
        pid: 4021,
        cmdline: () => ["postgres: checkpointer   "],
        cwd: () => `${join(ours, "data")} (deleted)`,
      }).view,
      "4021 postgres: checkpointer works in the directory, which was deleted under it",
    );
  });
});

describe("stopping a cluster of this run", () => {
  function retitledBackendIn(directory: string, cwd: string): FakeProcess {
    return {
      pid: 4101,
      cmdline: () => ["postgres: resolay resolay 127.0.0.1(51234) idle"],
      cwd: () => cwd.replace("<data>", join(directory, "data")),
    };
  }

  test("tells the library that the data directory persists, so neither its stop nor its exit hook removes it", () => {
    expect(
      clusterOptions(join(tmpdir(), "unused"), 5432, [], () => {}),
    ).toMatchObject({ persistent: true });
  });

  test("starts PostgreSQL with fsync off, so the final checkpoint of a stop does not wait on the disk, and keeps the caller's flags after it", () => {
    expect(
      clusterOptions(
        join(tmpdir(), "unused"),
        5432,
        ["-c", "max_connections=50"],
        () => {},
      ),
    ).toMatchObject({
      postgresFlags: ["-c", "fsync=off", "-c", "max_connections=50"],
    });
  });

  test.for(["<data>", "<data> (deleted)"])(
    "keeps it, removing nothing, when its postmaster dies by SIGKILL while a retitled backend works in %s",
    async (cwd) => {
      const directory = clusterOfThisRun();
      const { postmaster, received } = fakePostmaster(4100, {
        code: null,
        signal: "SIGKILL",
      });
      const { view, sent } = fakeProcesses(retitledBackendIn(directory, cwd));
      await stopPostmaster(postmaster, 0);
      expectKept(
        directory,
        view,
        "its postmaster exited by SIGKILL",
        settled(postmaster),
      );
      expect(received).toEqual(["SIGINT"]);
      expect(sent).toEqual([]);
    },
  );

  test("keeps it when its postmaster exits cleanly but a retitled backend still works in the deleted data directory", async () => {
    const directory = clusterOfThisRun();
    const { postmaster } = fakePostmaster(4100, { code: 0, signal: null });
    const { view } = fakeProcesses(
      retitledBackendIn(directory, "<data> (deleted)"),
    );
    await stopPostmaster(postmaster, 0);
    expectKept(
      directory,
      view,
      "4101 postgres: resolay resolay 127.0.0.1(51234) idle works in the directory, which was deleted under it",
      settled(postmaster),
    );
  });

  test("removes it when its postmaster exits with code 0 after SIGINT and no process holds it", async () => {
    const directory = clusterOfThisRun();
    const { postmaster, received } = fakePostmaster(4100, {
      code: 0,
      signal: null,
    });
    await stopPostmaster(postmaster, 0);
    expectReleased(
      directory,
      fakeProcesses({ pid: 4102 }).view,
      settled(postmaster),
    );
    expect(received).toEqual(["SIGINT"]);
  });

  test("at exit, sends SIGINT to a postmaster that still runs and removes the directory once it exits with code 0", () => {
    const directory = clusterOfThisRun();
    const { postmaster, received } = fakePostmaster(4100, {
      code: 0,
      signal: null,
    });
    expectReleased(
      directory,
      fakeProcesses({ pid: 4100 }).view,
      settled(postmaster),
    );
    expect(received).toEqual(["SIGINT"]);
  });

  test.for<[string, number, string | undefined]>([
    ["exit code 0", 0, undefined],
    ["exit code 1", 1 << 8, "its postmaster exited with code 1"],
    ["SIGKILL", 9, "its postmaster exited by SIGKILL"],
    ["SIGABRT with a core dump", 0x86, "its postmaster exited by SIGABRT"],
  ])(
    "at exit, reads the wait status of a postmaster left as a zombie (%s)",
    ([, waitStatus, because]) => {
      const directory = clusterOfThisRun();
      const { postmaster, received } = fakePostmaster(4100, "never");
      const view = fakeProcesses({ pid: 4100, state: "Z", waitStatus }).view;
      if (because === undefined) {
        expectReleased(directory, view, settled(postmaster));
      } else {
        expectKept(directory, view, because, settled(postmaster));
      }
      expect(received).toEqual([]);
    },
  );

  function exitedPostmaster(ending: Exclude<PostmasterEnding, "never">) {
    const { postmaster } = fakePostmaster(4100, ending);
    postmaster.kill("SIGINT");
    return postmaster;
  }

  test.for<[string, () => ClusterState]>([
    ["no postmaster was started", () => settled()],
    [
      "the library's start rejected after its postmaster exited with code 1 and closed its output",
      () =>
        settled(exitedPostmaster({ code: 1, signal: null }), {
          failedToStart: true,
        }),
    ],
  ])("removes it when %s and no process holds it", ([, state]) => {
    const directory = clusterOfThisRun();
    expectReleased(directory, fakeProcesses().view, state());
  });

  test("keeps it when the library's start rejected after its postmaster died by a signal", () => {
    const directory = clusterOfThisRun();
    expectKept(
      directory,
      fakeProcesses().view,
      "its postmaster exited by SIGKILL",
      settled(exitedPostmaster({ code: null, signal: "SIGKILL" }), {
        failedToStart: true,
      }),
    );
  });

  async function stoppedByTheLibraryItself(
    directory: string,
    ending: Exclude<PostmasterEnding, "never">,
  ) {
    const { library, state } = clusterRememberingEveryPostmaster(
      clusterOptions(join(directory, "data"), 5432, [], () => {}),
    );
    const { postmaster, received } = fakePostmaster(4100, ending);
    // biome-ignore lint/complexity/useLiteralKeys: the library keeps its child process in a private field
    library["process"] = Object.assign(postmaster, { on: postmaster.once });
    await library.stop();
    return { state, received };
  }

  const withAndWithoutProc: [string, () => ProcessView | null][] = [
    ["with /proc", () => fakeProcesses().view],
    ["without /proc", () => null],
  ];

  test.for(withAndWithoutProc)(
    "keeps it, removing nothing, when the library's own stop, which its exit hook calls, sees its postmaster die by SIGKILL and clears its process field (%s)",
    async ([, view]) => {
      const directory = clusterOfThisRun();
      const { state, received } = await stoppedByTheLibraryItself(directory, {
        code: null,
        signal: "SIGKILL",
      });
      expectKept(directory, view(), "its postmaster exited by SIGKILL", state);
      expect(received).toEqual(["SIGINT"]);
    },
  );

  test.for(withAndWithoutProc)(
    "removes it when the library's own stop, which its exit hook calls, sees its postmaster exit with code 0 (%s)",
    async ([, view]) => {
      const directory = clusterOfThisRun();
      const { state, received } = await stoppedByTheLibraryItself(directory, {
        code: 0,
        signal: null,
      });
      expectReleased(directory, view(), state);
      expect(received).toEqual(["SIGINT"]);
    },
  );

  test("keeps it, signalling nothing, while initialise() has not settled, even when no process is seen", () => {
    const directory = clusterOfThisRun();
    const { view, sent } = fakeProcesses();
    expectKept(
      directory,
      view,
      "initialise() has not settled, so its initdb may still run",
      settled(undefined, { initialiseSettled: false }),
    );
    expect(sent).toEqual([]);
  });

  test("keeps it while initialise() has not settled, after stopping with SIGTERM the initdb this process started", () => {
    const directory = clusterOfThisRun();
    const { view, sent } = fakeProcesses({
      pid: 4013,
      parent: process.pid,
      cmdline: () => ["initdb", `--pgdata=${join(directory, "data")}`],
    });
    expectKept(
      directory,
      view,
      "initialise() has not settled, so its initdb may still run",
      settled(undefined, { initialiseSettled: false }),
    );
    expect(sent).toEqual([{ pid: 4013, signal: "SIGTERM" }]);
  });

  describe("without /proc", () => {
    test("removes it when initialise() has settled and its postmaster exited with code 0 after SIGINT", async () => {
      const directory = clusterOfThisRun();
      const { postmaster, received } = fakePostmaster(4100, {
        code: 0,
        signal: null,
      });
      await stopPostmaster(postmaster, 0);
      expectReleased(directory, null, settled(postmaster));
      expect(received).toEqual(["SIGINT"]);
    });

    test.for<[string, () => ClusterState, string]>([
      [
        "its postmaster exited by a signal",
        () =>
          settled(
            fakePostmaster(4100, { code: null, signal: "SIGKILL" }).postmaster,
          ),
        "its postmaster exited by SIGKILL",
      ],
      [
        "its postmaster exited with a non-zero code",
        () =>
          settled(fakePostmaster(4100, { code: 1, signal: null }).postmaster),
        "its postmaster exited with code 1",
      ],
      [
        "its postmaster did not exit in time",
        () => settled(fakePostmaster(4100, "never").postmaster),
        "its postmaster did not exit in time",
      ],
      [
        "initialise() has not settled",
        () => settled(undefined, { initialiseSettled: false }),
        "initialise() has not settled, so its initdb may still run",
      ],
    ])("keeps it, and says why, when %s", async ([, state, because]) => {
      const directory = clusterOfThisRun();
      const observed = state();
      if (observed.postmaster !== undefined) {
        await stopPostmaster(observed.postmaster, 0);
      }
      expectKept(directory, null, because, observed);
    });
  });
});

describe("a signal that cannot be verified or is refused leaves and keeps the directory", () => {
  test.for<Delivered>(["unverified", "refused"])(
    "when a reclaim's signal to the postmaster that postmaster.pid names is %s",
    (delivered) => {
      const root = temporaryRoot();
      const directory = abandonedCluster(root);
      const data = join(directory, "data");
      writeFileSync(join(data, "postmaster.pid"), `2002\n${data}\n`);
      const { view, sent } = fakeProcessesWhereSignalsAre(delivered, {
        pid: 2002,
        exe: postgresBinary,
        cmdline: () => [postgresBinary, "-D", data, "-p", "5432"],
      });
      const contents = contentsOf(directory);
      expect(reclaim(root, name, observer, view)).toEqual({
        outcome: "left",
        because:
          "the postmaster that postmaster.pid names was not confirmed stopped",
      });
      expect(contentsOf(directory)).toEqual(contents);
      expect(sent).toEqual([{ pid: 2002, signal: "SIGINT" }]);
    },
  );

  test.for<Delivered>(["unverified", "refused"])(
    "when a reclaim's signal to a recorded server is %s",
    (delivered) => {
      const root = temporaryRoot();
      const directory = abandonedCluster(root);
      const command = ["/usr/local/bin/node", "/srv/resolay/main.js", "serve"];
      const server: FakeProcess = {
        pid: 3001,
        startTime: "7000",
        cmdline: () => command,
      };
      recordServer(directory, server.pid, command, fakeProcesses(server).view);
      const { view, sent } = fakeProcessesWhereSignalsAre(delivered, server);
      const contents = contentsOf(directory);
      expect(reclaim(root, name, observer, view)).toEqual({
        outcome: "left",
        because: "a recorded server was not confirmed stopped",
      });
      expect(contentsOf(directory)).toEqual(contents);
      expect(sent).toEqual([{ pid: 3001, signal: "SIGTERM" }]);
    },
  );
});

describe("a reclaim leaves the directory of an exited owner in place, and signals nothing", () => {
  test.for<[string, (data: string) => string[]]>([
    ["--pgdata=<data>", (data) => ["initdb", `--pgdata=${data}`]],
    ["--pgdata <data>", (data) => ["initdb", "--pgdata", data]],
    ["-D <data>", (data) => ["postgres", "--single", "-D", data]],
    ["-D<data>", (data) => ["postgres", "--single", `-D${data}`]],
    ["a path under <data>", (data) => ["cat", join(data, "base", "1")]],
  ])(
    "while a process of this user names its data directory as %s",
    ([, command]) => {
      const root = temporaryRoot();
      const directory = abandonedCluster(root);
      const data = join(directory, "data");
      const { view, sent } = fakeProcesses({
        pid: 2000,
        cmdline: () => command(data),
      });
      expectLeft(root, directory, view, sent);
    },
  );

  test("while the initdb that its owner started still runs", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const { view, sent } = fakeProcesses({
      pid: 2000,
      exe: "/opt/postgres/bin/initdb",
      cmdline: () => [
        "/opt/postgres/bin/initdb",
        `--pgdata=${join(directory, "data")}`,
        "--auth=password",
        "--username=resolay",
      ],
    });
    expectLeft(
      root,
      directory,
      view,
      sent,
      "2000 initdb names the directory in its arguments",
    );
  });

  test("while a child of initdb has the data directory only as PGDATA", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const { view, sent } = fakeProcesses({
      pid: 2001,
      exe: postgresBinary,
      cmdline: () => [
        postgresBinary,
        "--boot",
        "-F",
        "-c",
        "log_checkpoints=false",
      ],
      environ: () => ["PATH=/usr/bin", `PGDATA=${join(directory, "data")}`],
    });
    expectLeft(
      root,
      directory,
      view,
      sent,
      "2001 postgres has the directory as PGDATA",
    );
  });

  test("while a child of initdb has only its working directory in the data directory", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const { view, sent } = fakeProcesses({
      pid: 2001,
      exe: postgresBinary,
      cmdline: () => [postgresBinary, "--single", "-F", "template1"],
      cwd: () => join(directory, "data"),
    });
    expectLeft(
      root,
      directory,
      view,
      sent,
      "2001 postgres works in the directory",
    );
  });

  test("while its postmaster runs and has not yet written postmaster.pid", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const { view, sent } = fakeProcesses({
      pid: 2002,
      exe: postgresBinary,
      cmdline: () => [
        postgresBinary,
        "-D",
        join(directory, "data"),
        "-p",
        "5432",
      ],
    });
    expectLeft(root, directory, view, sent);
  });

  test("while a process of this user has its working directory in the claimed directory", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const { view, sent } = fakeProcesses({
      pid: 2003,
      cwd: () => {
        const claimed = claimedIn(root);
        return claimed === undefined ? "/" : join(claimed, "data");
      },
    });
    expectLeft(root, directory, view, sent);
  });

  test("while a process of this user works in it under the real path of a temporary directory reached through a symbolic link", () => {
    const { root, real } = temporaryRootThroughALink();
    const directory = abandonedCluster(root);
    const { view, sent } = fakeProcesses({
      pid: 2006,
      cwd: () => join(real, basename(claimedIn(root) ?? directory), "data"),
    });
    expectLeft(root, directory, view, sent);
  });

  test.for<[keyof FakeProcess & ("cmdline" | "cwd" | "environ"), string]>([
    ["cmdline", "EACCES"],
    ["cmdline", "EIO"],
    ["environ", "EIO"],
    ["cwd", "EIO"],
  ])(
    "while the %s of a process of this user cannot be read (%s)",
    ([field, code]) => {
      const root = temporaryRoot();
      const directory = abandonedCluster(root);
      const { view, sent } = fakeProcesses({
        pid: 2004,
        [field]: failing(code),
      });
      expectLeft(
        root,
        directory,
        view,
        sent,
        `its ${field} could not be read (${code})`,
      );
    },
  );
});

describe("a reclaim removes the directory of an exited owner", () => {
  test("when no process refers to it", () => {
    const root = temporaryRoot();
    abandonedCluster(root);
    const { view, sent } = fakeProcesses({ pid: 2000 }, { pid: 2001 });
    expectReclaimed(root, view);
    expect(sent).toEqual([]);
  });

  test.for(["cmdline", "cwd", "environ"] as const)(
    "when a process exits between the listing and the reading of its %s",
    (field) => {
      const root = temporaryRoot();
      abandonedCluster(root);
      const { view, sent } = fakeProcesses({
        pid: 2000,
        [field]: failing("ENOENT"),
      });
      expectReclaimed(root, view);
      expect(sent).toEqual([]);
    },
  );

  test("when only a process of another user refers to it", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const data = join(directory, "data");
    const { view, sent } = fakeProcesses({
      pid: 2000,
      uid: anotherUser,
      cmdline: () => ["initdb", `--pgdata=${data}`],
      cwd: () => data,
      environ: () => [`PGDATA=${data}`],
    });
    expectReclaimed(root, view);
    expect(sent).toEqual([]);
  });

  test("when the only unreadable process belongs to another user, as the /proc entry of a non-dumpable process of this user does", () => {
    const root = temporaryRoot();
    abandonedCluster(root);
    const { view, sent } = fakeProcesses(unreadableProcessOfAnotherUser(2007));
    expectReclaimed(root, view);
    expect(sent).toEqual([]);
  });

  test("after it stops, with SIGINT, the postmaster that postmaster.pid names", () => {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const data = join(directory, "data");
    writeFileSync(join(data, "postmaster.pid"), `2002\n${data}\n`);
    const { view, sent } = fakeProcesses({
      pid: 2002,
      exe: postgresBinary,
      cmdline: () => [postgresBinary, "-D", data, "-p", "5432"],
    });
    expectReclaimed(root, view);
    expect(sent).toEqual([{ pid: 2002, signal: "SIGINT" }]);
  });
});

describe("a server that the owner recorded when it started", () => {
  const startedAs = ["/usr/local/bin/node", "/srv/resolay/main.js", "serve"];
  const server = 3000;

  function recordedCluster() {
    const root = temporaryRoot();
    const directory = abandonedCluster(root);
    const { view: atStart } = fakeProcesses({
      pid: server,
      startTime: "7000",
      cmdline: () => startedAs,
    });
    recordServer(directory, server, startedAs, atStart);
    return { root, directory };
  }

  test("gets SIGTERM, and the directory is removed, when its command line is the command it was recorded with and its start time and user match", () => {
    const { root } = recordedCluster();
    const { view, sent } = fakeProcesses({
      pid: server,
      startTime: "7000",
      cmdline: () => [...startedAs],
    });
    expectReclaimed(root, view);
    expect(sent).toEqual([{ pid: server, signal: "SIGTERM" }]);
  });

  test("gets no signal when a later process has its process ID", () => {
    const { root } = recordedCluster();
    const { view, sent } = fakeProcesses({
      pid: server,
      startTime: "7001",
      cmdline: () => [...startedAs],
    });
    expectReclaimed(root, view);
    expect(sent).toEqual([]);
  });

  test("gets no signal, and the directory is left, when the process belongs to another user", () => {
    const { root, directory } = recordedCluster();
    const { view, sent } = fakeProcesses({
      pid: server,
      startTime: "7000",
      uid: anotherUser,
      cmdline: () => [...startedAs],
    });
    expectLeft(root, directory, view, sent);
  });

  test.for<[string, string[]]>([
    ["its argv[0] is rewritten", ["node", ...startedAs.slice(1)]],
    ["it has an extra argument", [...startedAs, "--inspect"]],
    ["it changed its process title", ["resolay-server"]],
    ["it lost an argument", startedAs.slice(0, -1)],
  ])("gets no signal, and the directory is left, when %s", ([, command]) => {
    const { root, directory } = recordedCluster();
    const { view, sent } = fakeProcesses({
      pid: server,
      startTime: "7000",
      cmdline: () => command,
    });
    expectLeft(root, directory, view, sent);
  });
});

describe("releasing a cluster directory at the end of a run", () => {
  test.for<[string, (data: string) => FakeProcess]>([
    [
      "its postmaster runs before the library has its process",
      (data) => ({
        pid: 4000,
        parent: process.pid,
        exe: postgresBinary,
        cmdline: () => [postgresBinary, "-D", data, "-p", "5432"],
      }),
    ],
    [
      "a child of its initdb has the data directory as PGDATA",
      (data) => ({
        pid: 4001,
        parent: 4999,
        exe: postgresBinary,
        cmdline: () => [postgresBinary, "--single", "-F", "template1"],
        environ: () => [`PGDATA=${data}`],
      }),
    ],
    [
      "a child of its initdb works in the data directory",
      (data) => ({ pid: 4002, parent: 1, cwd: () => data }),
    ],
    [
      "the cmdline of a process of this user cannot be read (EACCES)",
      () => ({ pid: 4003, cmdline: failing("EACCES") }),
    ],
    [
      "the environ of a process of this user cannot be read (EIO)",
      () => ({ pid: 4003, environ: failing("EIO") }),
    ],
  ])(
    "keeps it, reports it not released and signals nothing, while %s",
    ([, user]) => {
      const directory = clusterOfThisRun();
      const { view, sent } = fakeProcesses(user(join(directory, "data")));
      expectKept(directory, view);
      expect(sent).toEqual([]);
    },
  );

  test("keeps it while a process of this user works in it under the real path of a temporary directory reached through a symbolic link", () => {
    const { root, real } = temporaryRootThroughALink();
    const directory = join(root, name);
    mkdirSync(join(directory, "data"), { recursive: true });
    const { view, sent } = fakeProcesses({
      pid: 4006,
      cwd: () => join(real, name, "data"),
    });
    expectKept(directory, view, "4006 sleep works in the directory");
    expect(sent).toEqual([]);
  });

  test("removes it when the only unreadable process belongs to another user, as the /proc entry of a non-dumpable process of this user does", () => {
    const directory = clusterOfThisRun();
    const { view } = fakeProcesses(unreadableProcessOfAnotherUser(4007));
    expectReleased(directory, view);
  });

  test("keeps it, and signals nothing, while its own initdb still runs", () => {
    const directory = clusterOfThisRun();
    const { view, sent } = fakeProcesses({
      pid: 4004,
      parent: process.pid,
      cmdline: () => ["initdb", `--pgdata=${join(directory, "data")}`],
    });
    expectKept(
      directory,
      view,
      "4004 initdb names the directory in its arguments",
    );
    expect(sent).toEqual([]);
  });

  test("removes it when no process uses it", () => {
    const directory = clusterOfThisRun();
    const { view, sent } = fakeProcesses({ pid: 4005 });
    expectReleased(directory, view);
    expect(sent).toEqual([]);
  });
});
