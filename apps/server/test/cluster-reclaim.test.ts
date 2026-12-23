import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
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

function bystander() {
  const running = spawn(process.execPath, [
    "--eval",
    "setInterval(() => {}, 1000)",
  ]);
  onTestFinished(() => {
    running.kill("SIGKILL");
  });
  if (running.pid === undefined) throw new Error("no bystander");
  return { running, pid: running.pid, exited: once(running, "exit") };
}

function sandbox() {
  const box = createSandbox();
  onTestFinished(box.remove);
  return box;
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

function startReclaim(temp: string) {
  const chunks: string[] = [];
  const reclaim = spawn(process.execPath, [reclaimScript], {
    env: { ...process.env, TMPDIR: temp },
    stdio: ["ignore", "ignore", "pipe"],
  });
  reclaim.stderr.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  return once(reclaim, "exit").then(([exitCode]) => ({
    exitCode: exitCode as number | null,
    summary: chunks.join(""),
  }));
}

const anotherBoot = "00000000-0000-4000-8000-000000000000";
const anotherNamespace = "pid:[1]";

describe.skipIf(process.platform !== "linux")(
  "the next start reclaims abandoned cluster directories",
  () => {
    test.for<[string, () => Owner]>([
      [
        "whose owner ran before the last boot",
        () => ({ ...thisProcess(), bootId: anotherBoot, createdAtMs: 0 }),
      ],
      ["whose owner has exited", exitedProcess],
      [
        "whose owner's process ID now belongs to a later process",
        () => ({ ...thisProcess(), startTime: "1" }),
      ],
    ])("%s", async ([, owner]) => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, "resolay-cluster-test-AbCdEf"), owner());
      const { exitCode, summary } = await startReclaim(temp);
      expect({ exitCode, left: readdirSync(temp) }, summary).toEqual({
        exitCode: 0,
        left: [],
      });
      expect(summary).toContain("removed 1, left 0 in place");
    });

    test("and stops the server that its owner left running", async () => {
      const { temp } = sandbox();
      const directory = join(temp, "resolay-cluster-e2e-AbCdEf");
      clusterDirectory(directory, exitedProcess());
      const server = bystander();
      writeFileSync(
        join(directory, `process-${server.pid}.json`),
        JSON.stringify({ pid: server.pid, startTime: startTimeOf(server.pid) }),
      );
      await startReclaim(temp);
      expect(await server.exited).toEqual([null, "SIGTERM"]);
      expect(readdirSync(temp)).toEqual([]);
    });

    test("and sends no signal to a later process that has the process ID of its owner's server", async () => {
      const { temp } = sandbox();
      const directory = join(temp, "resolay-cluster-e2e-AbCdEf");
      clusterDirectory(directory, exitedProcess());
      const later = bystander();
      writeFileSync(
        join(directory, `process-${later.pid}.json`),
        JSON.stringify({ pid: later.pid, startTime: "1" }),
      );
      await startReclaim(temp);
      expect(readdirSync(temp)).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(later.running.exitCode ?? later.running.signalCode).toBeNull();
    });

    test("that an earlier reclaim claimed and did not finish", async () => {
      const { temp } = sandbox();
      const created = join(temp, "resolay-cluster-e2e-AbCdEf");
      clusterDirectory(
        `${created}.reclaim-0123456789ab`,
        exitedProcess(),
        created,
      );
      await startReclaim(temp);
      expect(readdirSync(temp)).toEqual([]);
    });

    test("once among reclaims that start together, and no directory of a running owner", async () => {
      const { temp } = sandbox();
      const abandoned = 24;
      const owner = exitedProcess();
      for (let index = 0; index < abandoned; index += 1) {
        clusterDirectory(
          join(temp, `resolay-cluster-test-gone${index}`),
          owner,
        );
      }
      clusterDirectory(
        join(temp, "resolay-cluster-test-running"),
        thisProcess(),
      );
      const reclaims = await Promise.all(
        Array.from({ length: 4 }, () => startReclaim(temp)),
      );
      expect(reclaims.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0]);
      expect(readdirSync(temp)).toEqual(["resolay-cluster-test-running"]);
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
    const name = "resolay-cluster-test-AbCdEf";

    async function expectLeftAlone(temp: string, directory = join(temp, name)) {
      const before = readdirSync(directory, { recursive: true });
      const { exitCode, summary } = await startReclaim(temp);
      expect(exitCode, summary).toBe(0);
      expect(readdirSync(directory, { recursive: true })).toEqual(before);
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
        "that another user's process owns",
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

    test("that an earlier version of the tests created", async () => {
      const { temp } = sandbox();
      const earlier = join(temp, "resolay-test-AbCdEf");
      clusterDirectory(earlier, exitedProcess());
      await expectLeftAlone(temp, earlier);
    });

    test("that a symbolic link in the temporary directory points to", async () => {
      const { root, temp } = sandbox();
      const outside = join(root, name);
      clusterDirectory(outside, exitedProcess(), join(temp, name));
      symlinkSync(outside, join(temp, name));
      await expectLeftAlone(temp, outside);
      expect(readlinkSync(join(temp, name))).toBe(outside);
    });

    test("whose postmaster file names a running process that is not its postmaster, and sends that process no signal", async () => {
      const { temp } = sandbox();
      clusterDirectory(join(temp, name), exitedProcess());
      const bystander = spawn(process.execPath, [
        "--eval",
        "setInterval(() => {}, 1000)",
      ]);
      onTestFinished(() => {
        bystander.kill("SIGKILL");
      });
      writeFileSync(
        join(temp, name, "data", "postmaster.pid"),
        `${bystander.pid}\n`,
      );
      const { exitCode, summary } = await startReclaim(temp);
      expect(exitCode, summary).toBe(0);
      expect(summary).toContain("removed 0, left 1 in place");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
      const [kept] = readdirSync(temp);
      expect(existsSync(join(temp, kept ?? "", "data", "PG_VERSION"))).toBe(
        true,
      );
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
