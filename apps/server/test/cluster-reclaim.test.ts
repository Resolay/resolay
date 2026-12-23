import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { createSandbox } from "./cleanup-sandbox.ts";
import { recordServer } from "./owned-cluster.ts";

const reclaimScript = fileURLToPath(
  new URL("cleanup-run/reclaim.ts", import.meta.url),
);

type Owner = {
  uid: number;
  pid: number;
  startTime: string;
  bootId: string;
  pidNamespace: string;
  createdAtMs: number;
};

function startTimeOf(pid: number | "self"): string {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  if (startTime === undefined) throw new Error("no start time");
  return startTime;
}

function thisProcess(): Owner {
  return {
    uid: userInfo().uid,
    pid: process.pid,
    startTime: startTimeOf("self"),
    createdAtMs: Date.now(),
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    pidNamespace: readlinkSync("/proc/self/ns/pid"),
  };
}

function exitedProcess(): Owner {
  const { pid } = spawnSync(process.execPath, ["--eval", ""]);
  return { ...thisProcess(), pid };
}

const idle = ["--eval", "setInterval(() => {}, 1000)"];

function running(argumentsOfNode: string[]) {
  const child = spawn(process.execPath, argumentsOfNode);
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  if (child.pid === undefined) throw new Error("the process did not start");
  return {
    pid: child.pid,
    startTime: startTimeOf(child.pid),
    command: child.spawnargs,
    exited: once(child, "exit"),
    gotNoSignal: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return child.exitCode === null && child.signalCode === null;
    },
  };
}

function sandbox() {
  return createSandbox(onTestFinished);
}

function nodeRunningAFileWithServe(root: string) {
  const entry = join(root, "server.mjs");
  writeFileSync(entry, "setInterval(() => {}, 1000);\n");
  return running([entry, "serve"]);
}

function clusterDirectory(
  directory: string,
  owner: Owner | undefined,
  createdAs = directory,
) {
  mkdirSync(join(directory, "data"), { recursive: true });
  writeFileSync(join(directory, "data", "PG_VERSION"), "18\n");
  if (owner !== undefined) {
    writeFileSync(
      join(directory, "owner.json"),
      JSON.stringify({ ...owner, directory: createdAs }),
    );
  }
}

function serverRecord(
  directory: string,
  server: { pid: number; startTime: string; command: string[] },
) {
  writeFileSync(
    join(directory, `process-${server.pid}.json`),
    JSON.stringify(server),
  );
}

function claimedBy(claimant: Owner, created: string): string {
  const namespace = /\d+/.exec(claimant.pidNamespace)?.[0];
  return `${created}.reclaim-${claimant.pid}-${claimant.startTime}-${namespace}-${claimant.bootId}-0123456789ab`;
}

function startReclaim(temp: string) {
  const chunks: string[] = [];
  const reclaim = spawn(process.execPath, [reclaimScript], {
    env: { ...process.env, TMPDIR: temp },
    stdio: ["ignore", "ignore", "pipe"],
  });
  reclaim.stderr.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  return once(reclaim, "close").then(([exitCode]) => ({
    exitCode: exitCode as number | null,
    summary: chunks.join(""),
  }));
}

const anotherBoot = "00000000-0000-4000-8000-000000000000";
const anotherNamespace = "pid:[1]";
const beforeThisBoot = { bootId: anotherBoot, createdAtMs: 1 };
const name = "resolay-cluster-test-AbCdEf";
const removedOne = "removed 1, left 0 in place";
const leftOne = "removed 0, left 1 in place";

describe.skipIf(process.platform !== "linux")(
  "the next start reclaims abandoned cluster directories",
  () => {
    test.for<[string, () => Owner]>([
      [
        "whose owner ran before the last boot",
        () => ({ ...thisProcess(), ...beforeThisBoot }),
      ],
      ["whose owner has exited", exitedProcess],
      [
        "whose owner's process ID now belongs to a later process",
        () => ({ ...thisProcess(), startTime: "1" }),
      ],
    ])("%s", async ([, owner]) => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), owner());
      const { exitCode, summary } = await startReclaim(temp);
      expect({ exitCode, left: readdirSync(temp) }, summary).toEqual({
        exitCode: 0,
        left: [],
      });
      expect(summary).toContain(removedOne);
    });

    test("and stops the server that its owner left running", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), exitedProcess());
      const server = running([...idle, "serve"]);
      serverRecord(join(temp, name), server);
      const { summary } = await startReclaim(temp);
      expect(await server.exited, summary).toEqual([null, "SIGTERM"]);
      expect(readdirSync(temp)).toEqual([]);
    });

    test("and stops with SIGTERM a server run as `node <file> serve` that the cluster's own writer recorded", async () => {
      const { root, temp } = sandbox();
      clusterDirectory(join(temp, name), exitedProcess());
      const server = nodeRunningAFileWithServe(root);
      recordServer(join(temp, name), server.pid, server.command);
      const { summary } = await startReclaim(temp);
      expect(await server.exited, summary).toEqual([null, "SIGTERM"]);
      expect(readdirSync(temp)).toEqual([]);
    });

    test("and sends no signal to a later process that has the process ID of its owner's server", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), exitedProcess());
      const later = running([...idle, "serve"]);
      serverRecord(join(temp, name), { ...later, startTime: "1" });
      const { summary } = await startReclaim(temp);
      expect(readdirSync(temp), summary).toEqual([]);
      expect(await later.gotNoSignal()).toBe(true);
    });

    test("of an earlier boot, and sends no signal to a process that now has the process ID and start time of its server", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), {
        ...exitedProcess(),
        ...beforeThisBoot,
      });
      const sameNumbers = running([...idle, "serve"]);
      serverRecord(join(temp, name), sameNumbers);
      writeFileSync(
        join(temp, name, "data", "postmaster.pid"),
        `${sameNumbers.pid}\n`,
      );
      const { summary } = await startReclaim(temp);
      expect(readdirSync(temp), summary).toEqual([]);
      expect(await sameNumbers.gotNoSignal()).toBe(true);
    });

    test("that an earlier reclaim claimed and did not finish", async () => {
      const { temp } = sandbox();
      const created = join(temp, name);
      clusterDirectory(
        claimedBy(exitedProcess(), created),
        exitedProcess(),
        created,
      );
      const { summary } = await startReclaim(temp);
      expect(readdirSync(temp), summary).toEqual([]);
    });

    test("once among reclaims that start together, and no directory of a running owner", async () => {
      const { temp } = sandbox();
      const abandoned = 24;
      const owner = exitedProcess();
      for (let index = 0; index < abandoned; index += 1) {
        const suffix = `G${String(index).padStart(5, "0")}`;
        clusterDirectory(join(temp, `resolay-cluster-test-${suffix}`), owner);
      }
      clusterDirectory(join(temp, name), thisProcess());
      const reclaims = await Promise.all(
        Array.from({ length: 4 }, () => startReclaim(temp)),
      );
      expect(reclaims.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0]);
      expect(readdirSync(temp)).toEqual([name]);
      const removed = reclaims.map(({ summary }) =>
        Number(/removed (\d+)/.exec(summary)?.[1] ?? 0),
      );
      expect(removed.reduce((sum, count) => sum + count)).toBe(abandoned);
    });
  },
);

describe.skipIf(process.platform !== "linux")(
  "the next start leaves a directory alone",
  () => {
    async function expectLeftAlone(temp: string, directory = join(temp, name)) {
      const names = readdirSync(temp);
      const contents = readdirSync(directory, { recursive: true });
      const { exitCode, summary } = await startReclaim(temp);
      expect(exitCode, summary).toBe(0);
      expect(readdirSync(temp), summary).toEqual(names);
      expect(readdirSync(directory, { recursive: true })).toEqual(contents);
      return summary;
    }

    test.for<[string, () => Owner]>([
      ["whose owner is running", thisProcess],
      [
        "whose owner wrote its record after this boot under another boot ID",
        () => ({ ...exitedProcess(), bootId: anotherBoot }),
      ],
      [
        "whose owner ran in another process ID namespace",
        () => ({ ...exitedProcess(), pidNamespace: anotherNamespace }),
      ],
      [
        "whose owner record names another user",
        () => ({ ...exitedProcess(), uid: userInfo().uid + 1 }),
      ],
    ])("%s", async ([, owner]) => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), owner());
      expect(await expectLeftAlone(temp)).not.toContain("Abandoned");
    });

    test("that has no owner record", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), undefined);
      await expectLeftAlone(temp);
    });

    test("whose owner record is not a record", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), undefined);
      writeFileSync(join(temp, name, "owner.json"), '{"pid":');
      await expectLeftAlone(temp);
    });

    test("of an earlier boot while a running process names its data directory, and sends that process no signal", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), {
        ...exitedProcess(),
        ...beforeThisBoot,
      });
      const holder = running([...idle, "--", "-D", join(temp, name, "data")]);
      expect(await expectLeftAlone(temp)).toContain(leftOne);
      expect(await holder.gotNoSignal()).toBe(true);
    });

    test("whose owner record is a symbolic link", async () => {
      const { root, temp } = sandbox();
      clusterDirectory(join(temp, name), undefined);
      const record = join(root, "owner.json");
      writeFileSync(
        record,
        JSON.stringify({ ...exitedProcess(), directory: join(temp, name) }),
      );
      symlinkSync(record, join(temp, name, "owner.json"));
      await expectLeftAlone(temp);
    });

    test("whose owner record is a named pipe, without waiting for a writer", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), undefined);
      const made = spawnSync("mkfifo", [join(temp, name, "owner.json")]);
      expect(made.status).toBe(0);
      await expectLeftAlone(temp);
    });

    test.for<[string, (box: { root: string; temp: string }) => string]>([
      [
        "under another name",
        ({ temp }) => join(temp, "resolay-cluster-test-GhIjKl"),
      ],
      ["in another directory", ({ root }) => join(root, name)],
    ])("whose owner record says it was created %s", async ([, createdAs]) => {
      const box = sandbox();
      clusterDirectory(join(box.temp, name), exitedProcess(), createdAs(box));
      await expectLeftAlone(box.temp);
    });

    test.for([
      "resolay-test-AbCdEf",
      `${name}.reclaim-backup`,
      `${name}.reclaim-0123456789ab`,
      "resolay-cluster-test-AbCdEfGh",
    ])("named %s, which this code does not generate", async (other) => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, other), exitedProcess(), join(temp, name));
      await expectLeftAlone(temp, join(temp, other));
    });

    test("that a reclaim which is still running has claimed", async () => {
      const { temp } = sandbox();
      const created = join(temp, name);
      const claimed = claimedBy(thisProcess(), created);
      clusterDirectory(claimed, exitedProcess(), created);
      expect(await expectLeftAlone(temp, claimed)).not.toContain("Abandoned");
    });

    test("that a symbolic link in the temporary directory points to", async () => {
      const { root, temp } = sandbox();
      const outside = join(root, name);
      clusterDirectory(outside, exitedProcess(), join(temp, name));
      symlinkSync(outside, join(temp, name));
      await expectLeftAlone(temp, outside);
      expect(readlinkSync(join(temp, name))).toBe(outside);
    });

    test("whose data directory is a symbolic link", async () => {
      const { root, temp } = sandbox();
      const directory = join(temp, name);
      mkdirSync(directory);
      writeFileSync(
        join(directory, "owner.json"),
        JSON.stringify({ ...exitedProcess(), directory }),
      );
      const elsewhere = join(root, "data");
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, "PG_VERSION"), "18\n");
      symlinkSync(elsewhere, join(directory, "data"));
      expect(await expectLeftAlone(temp)).toContain(leftOne);
      expect(readdirSync(elsewhere)).toEqual(["PG_VERSION"]);
    });

    test("whose postmaster file names a running process that is not its postmaster, and sends that process no signal", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), exitedProcess());
      const bystander = running([
        ...idle,
        "--",
        "-D",
        join(temp, name, "data"),
      ]);
      writeFileSync(
        join(temp, name, "data", "postmaster.pid"),
        `${bystander.pid}\n`,
      );
      expect(await expectLeftAlone(temp)).toContain(leftOne);
      expect(await bystander.gotNoSignal()).toBe(true);
    });

    test("whose exited owner left a process that names the data directory with --pgdata, and sends that process no signal", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), exitedProcess());
      const namesPgdata = running([
        ...idle,
        "--",
        `--pgdata=${join(temp, name, "data")}`,
      ]);
      expect(await expectLeftAlone(temp)).toContain(leftOne);
      expect(await namesPgdata.gotNoSignal()).toBe(true);
    });

    test("whose server, run as `node <file> serve`, runs a command that differs in one argument from the one the cluster's own writer recorded, and sends that server no signal", async () => {
      const { root, temp } = sandbox();
      clusterDirectory(join(temp, name), exitedProcess());
      const server = nodeRunningAFileWithServe(root);
      recordServer(join(temp, name), server.pid, [
        ...server.command.slice(0, -1),
        "migrate",
      ]);
      expect(await expectLeftAlone(temp)).toContain(leftOne);
      expect(await server.gotNoSignal()).toBe(true);
    });

    test("whose server record names a running process with another command, and sends that process no signal", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), exitedProcess());
      const bystander = running(idle);
      serverRecord(join(temp, name), {
        ...bystander,
        command: [process.execPath, "/srv/resolay/main.js", "serve"],
      });
      expect(await expectLeftAlone(temp)).toContain(leftOne);
      expect(await bystander.gotNoSignal()).toBe(true);
    });
  },
);

test.skipIf(process.platform !== "linux")(
  "a reclaim that cannot read the temporary directory says so and succeeds",
  async () => {
    const { temp } = sandbox();
    const { exitCode, summary } = await startReclaim(join(temp, "missing"));
    expect(exitCode).toBe(0);
    expect(summary).toContain("Did not look for abandoned test clusters");
  },
);
