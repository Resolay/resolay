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
  type Observer,
  type ProcessView,
  reclaim,
  recordServer,
  releaseClusterDirectory,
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

function fakeProcesses(...running: FakeProcess[]) {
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
            state: "S",
            parent: it.parent ?? 1,
            startTime: it.startTime ?? "5000",
          };
    },
    owner: (pid) => found(pid).uid ?? thisUser,
    cmdline: (pid) => (found(pid).cmdline ?? (() => ["sleep", "60"]))(),
    cwd: (pid) => (found(pid).cwd ?? (() => "/"))(),
    environ: (pid) => (found(pid).environ ?? (() => ["PATH=/usr/bin"]))(),
    exe: (pid) => found(pid).exe ?? "/usr/bin/sleep",
    signal: (target, signal) => {
      sent.push({ pid: target.pid, signal });
      table.delete(target.pid);
      return "sent";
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
) {
  const contents = contentsOf(directory);
  expect(reclaim(root, name, observer, view)).toBe("left");
  expect(readdirSync(root)).toEqual([name]);
  expect(contentsOf(directory)).toEqual(contents);
  expect(sent).toEqual([]);
}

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
    expectLeft(root, directory, view, sent);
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
    expectLeft(root, directory, view, sent);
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
    expectLeft(root, directory, view, sent);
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
    ["cwd", "EACCES"],
    ["environ", "EACCES"],
    ["environ", "EIO"],
    ["cwd", "EPERM"],
  ])(
    "while the %s of a process of this user cannot be read (%s)",
    ([field, code]) => {
      const root = temporaryRoot();
      const directory = abandonedCluster(root);
      const { view, sent } = fakeProcesses({
        pid: 2004,
        [field]: failing(code),
      });
      expectLeft(root, directory, view, sent);
    },
  );
});

describe("a reclaim removes the directory of an exited owner", () => {
  function expectReclaimed(root: string, view: ProcessView) {
    expect(reclaim(root, name, observer, view)).toBe("reclaimed");
    expect(readdirSync(root)).toEqual([]);
  }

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
    expect(reclaim(root, name, observer, view)).toBe("reclaimed");
    expect(sent).toEqual([{ pid: server, signal: "SIGTERM" }]);
    expect(readdirSync(root)).toEqual([]);
  });

  test("gets no signal when a later process has its process ID", () => {
    const { root } = recordedCluster();
    const { view, sent } = fakeProcesses({
      pid: server,
      startTime: "7001",
      cmdline: () => [...startedAs],
    });
    expect(reclaim(root, name, observer, view)).toBe("reclaimed");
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
  function clusterOfThisRun() {
    const root = temporaryRoot();
    const directory = join(root, name);
    mkdirSync(join(directory, "data"), { recursive: true });
    writeFileSync(join(directory, "data", "PG_VERSION"), "18\n");
    return directory;
  }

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
      "a process of this user cannot be read",
      () => ({ pid: 4003, environ: failing("EACCES") }),
    ],
  ])(
    "keeps it, reports it not released and signals nothing, while %s",
    ([, user]) => {
      const directory = clusterOfThisRun();
      const contents = contentsOf(directory);
      const { view, sent } = fakeProcesses(user(join(directory, "data")));
      expect(releaseClusterDirectory(directory, view, 0)).toBe(false);
      expect(contentsOf(directory)).toEqual(contents);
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
    expect(releaseClusterDirectory(directory, view, 0)).toBe(false);
    expect(existsSync(join(directory, "data"))).toBe(true);
    expect(sent).toEqual([]);
  });

  test("removes it when the only unreadable process belongs to another user, as the /proc entry of a non-dumpable process of this user does", () => {
    const directory = clusterOfThisRun();
    const { view } = fakeProcesses(unreadableProcessOfAnotherUser(4007));
    expect(releaseClusterDirectory(directory, view, 0)).toBe(true);
    expect(existsSync(directory)).toBe(false);
  });

  test("stops its own initdb with SIGTERM and then removes it", () => {
    const directory = clusterOfThisRun();
    const { view, sent } = fakeProcesses({
      pid: 4004,
      parent: process.pid,
      cmdline: () => ["initdb", `--pgdata=${join(directory, "data")}`],
    });
    expect(releaseClusterDirectory(directory, view, 0)).toBe(true);
    expect(existsSync(directory)).toBe(false);
    expect(sent).toEqual([{ pid: 4004, signal: "SIGTERM" }]);
  });

  test("removes it when no process uses it", () => {
    const directory = clusterOfThisRun();
    const { view, sent } = fakeProcesses({ pid: 4005 });
    expect(releaseClusterDirectory(directory, view, 0)).toBe(true);
    expect(existsSync(directory)).toBe(false);
    expect(sent).toEqual([]);
  });
});
