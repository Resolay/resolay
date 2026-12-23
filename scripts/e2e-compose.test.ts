import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { parse } from "yaml";

vi.setConfig({ testTimeout: 30_000 });

type Mount = string | { type?: string; source?: string; target?: string };

type Service = {
  image?: string;
  environment?: Record<string, string>;
  healthcheck?: { test?: string[] };
  depends_on?: Record<string, { condition?: string }>;
  volumes?: Mount[];
  init?: boolean;
  shm_size?: string;
  cpus?: string;
  mem_limit?: string;
  pids_limit?: string;
};

type ComposeFile = {
  services: Record<string, Service>;
  volumes?: Record<string, unknown>;
};

function repositoryFile(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function composeFile(): ComposeFile {
  return parse(repositoryFile("docker/compose.e2e.yaml"));
}

function service(name: string): Service {
  const found = composeFile().services[name];
  if (found === undefined) throw new Error(`no service ${name}`);
  return found;
}

function mountEnds(mount: Mount): { source: string; target: string } {
  if (typeof mount !== "string") {
    return { source: mount.source ?? "", target: mount.target ?? "" };
  }
  const [source = "", target = ""] = mount.includes(":")
    ? mount.split(":")
    : ["", mount];
  return { source, target };
}

test("the stack is the postgres and runner services and nothing else", () => {
  expect(Object.keys(composeFile().services).sort()).toEqual([
    "postgres",
    "runner",
  ]);
});

test("no service joins a host namespace, runs privileged, adds a capability or a device, or loosens its security profile", () => {
  const forbidden = [
    "pid",
    "ipc",
    "network_mode",
    "userns_mode",
    "cgroup",
    "cgroup_parent",
    "privileged",
    "cap_add",
    "devices",
    "security_opt",
    "volumes_from",
  ];
  for (const [name, each] of Object.entries(composeFile().services)) {
    expect(
      forbidden.filter((key) => key in each),
      name,
    ).toEqual([]);
  }
});

test("no service publishes a port on the host", () => {
  for (const [name, each] of Object.entries(composeFile().services)) {
    expect(each, name).not.toHaveProperty("ports");
  }
});

test("every mount is a volume of the stack itself, so no host path, socket or /proc reaches a container", () => {
  const { services, volumes = {} } = composeFile();
  const mounts = Object.values(services).flatMap((each) =>
    (each.volumes ?? []).map(mountEnds),
  );
  expect(mounts.map(({ source }) => source)).toEqual(
    mounts.map(() => expect.toBeOneOf(Object.keys(volumes))),
  );
  expect(
    mounts.filter(({ target }) =>
      /^\/(proc|sys|dev|run|var\/run)(\/|$)/.test(target),
    ),
  ).toEqual([]);
  expect(repositoryFile("docker/compose.e2e.yaml")).not.toMatch(/sock/);
});

test.for([
  ["postgres", "RESOLAY_E2E_POSTGRES"],
  ["runner", "RESOLAY_E2E_RUNNER"],
] as const)(
  "%s takes its CPU, memory and PID limits from %s_CPUS, _MEMORY and _PIDS, each with a default",
  ([name, prefix]) => {
    const { cpus, mem_limit, pids_limit } = service(name);
    expect(cpus).toMatch(
      new RegExp(`^\\$\\{${prefix}_CPUS:-\\d+(\\.\\d+)?\\}$`),
    );
    expect(mem_limit).toMatch(
      new RegExp(`^\\$\\{${prefix}_MEMORY:-\\d+[mg]\\}$`),
    );
    expect(pids_limit).toMatch(new RegExp(`^\\$\\{${prefix}_PIDS:-\\d+\\}$`));
  },
);

test("postgres is the official image at a pinned major version, with a UTF8 cluster in the C locale", () => {
  const { image, environment = {} } = service("postgres");
  expect(image).toMatch(/^postgres:\d+$/);
  expect(environment.POSTGRES_INITDB_ARGS).toContain("--encoding=UTF8");
  expect(environment.POSTGRES_INITDB_ARGS).toContain("--locale=C");
});

test("postgres reports its health with pg_isready, and the runner starts only once it is healthy", () => {
  expect(service("postgres").healthcheck?.test).toContain("pg_isready");
  expect(service("runner").depends_on).toEqual({
    postgres: { condition: "service_healthy" },
  });
});

test("the runner has an init as PID 1, a /dev/shm of its own size, and the address of the postgres service", () => {
  const { init, shm_size, environment = {} } = service("runner");
  expect(init).toBe(true);
  expect(shm_size).toMatch(/^\$\{RESOLAY_E2E_RUNNER_SHM:-\d+[mg]\}$/);
  expect(new URL(environment.RESOLAY_E2E_POSTGRES_URL ?? "").hostname).toBe(
    "postgres",
  );
});

test("TESTING.md lists every variable that the stack and its script read, each with its default", () => {
  const stackDefaults = Object.fromEntries(
    [
      ...repositoryFile("docker/compose.e2e.yaml").matchAll(
        /\$\{(RESOLAY_E2E_\w+):-([^}]+)\}/g,
      ),
    ].map(([, name, value]) => [name, value]),
  );
  delete stackDefaults.RESOLAY_E2E_RUNNER_IMAGE;
  const documented = Object.fromEntries(
    repositoryFile("TESTING.md")
      .split("\n")
      .filter((line) => line.startsWith("| `RESOLAY_E2E_"))
      .map((line) => line.split("|").map((cell) => cell.trim()))
      .map(([, name = "", value = ""]) => [
        name.replaceAll("`", ""),
        value.replaceAll("`", ""),
      ]),
  );
  expect(documented).toEqual({
    ...stackDefaults,
    RESOLAY_E2E_OUTPUT_DIR: "e2e-compose-output/<project>",
  });
  expect(repositoryFile("scripts/e2e-compose.sh")).toMatch(
    /RESOLAY_E2E_OUTPUT_DIR:=\$repo\/e2e-compose-output\/\$project\}/,
  );
});

test("scripts/e2e-compose.sh uses nothing that bash 3.2 or the tools of macOS lack", () => {
  const script = repositoryFile("scripts/e2e-compose.sh");
  const lacking = {
    'a bare "$@", which bash 3.2 rejects under set -u when it is empty':
      /(?<!\+)"\$@"/,
    "a case-changing expansion": /\$\{[^}]*(\^|,)[^}]*\}/,
    "a builtin of bash 4 or later":
      /\b(mapfile|readarray|coproc|declare -A|local -n|wait -n)\b/,
    "a redirection of bash 4 or later": /&>>|\|&/,
    "a tool that macOS does not ship":
      /(?<!--)\b(setsid|numfmt|timeout|realpath|readlink -f|pgrep|flock)\b/,
    "a GNU long option of a POSIX tool":
      /(?<!docker (image )?)\b(grep|sed|sort|uniq|wc|tr|tee|rm|mkdir|kill|sleep|od) --/,
  };
  expect(
    Object.entries(lacking)
      .filter(([, pattern]) => pattern.test(script))
      .map(([what]) => what),
  ).toEqual([]);
});

test("the runner image ends as a user other than root and starts the web end-to-end suite", () => {
  const dockerfile = repositoryFile("docker/e2e.Dockerfile");
  const users = [...dockerfile.matchAll(/^USER (\S+)$/gm)].map(
    ([, user]) => user,
  );
  expect(users.at(-1)).toBeDefined();
  expect(users.at(-1)).not.toMatch(/^(root|0)(:|$)/);
  expect(dockerfile).toMatch(
    /^ENTRYPOINT \["pnpm", "--filter", "@resolay\/web", "e2e"\]$/m,
  );
});

const dockerStub = `#!/bin/sh
echo "$*" >> "$STUB_CALLS"
case "$*" in
  "compose version")
    if [ -n "$STUB_RUNS_AT_ONCE" ]; then
      touch "$STUB_RUNS_AT_ONCE/$$"
      until [ "$(ls "$STUB_RUNS_AT_ONCE" | wc -l)" -ge 2 ]; do sleep 0.05; done
    fi ;;
  compose*" build runner") echo "build output"; exit "$STUB_BUILD_EXIT" ;;
  compose*" run --no-TTY "*)
    [ -z "$STUB_RUN_HANGS" ] || exec sleep 60
    exit "$STUB_RUN_EXIT" ;;
esac
case "$*" in
  $STUB_FAILS) echo "$STUB_FAILS_WITH" >&2; exit 1 ;;
esac
case "$*" in
  compose*" logs "*) echo "postgres output" ;;
  "logs "*) echo "runner output" ;;
  "inspect --format "*) echo "$STUB_RUN_EXIT" ;;
  "cp "*) mkdir "$3" && echo copied > "$3/file" ;;
esac
`;

const teeStub = `#!/bin/sh
/usr/bin/env PATH="$STUB_REAL_PATH" tee "$@"
exit "$STUB_TEE_EXIT"
`;

type Stubs = Partial<{
  STUB_BUILD_EXIT: string;
  STUB_RUN_EXIT: string;
  STUB_RUN_HANGS: string;
  STUB_RUNS_AT_ONCE: string;
  STUB_FAILS: string;
  STUB_FAILS_WITH: string;
  STUB_TEE_EXIT: string;
}>;

function executable(path: string, content: string) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function checkout() {
  const directory = mkdtempSync(join(tmpdir(), "resolay-e2e-compose-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, "bin");
  const script = join(directory, "scripts", "e2e-compose.sh");
  mkdirSync(bin);
  mkdirSync(join(directory, "scripts"));
  executable(join(bin, "docker"), dockerStub);
  executable(join(bin, "tee"), teeStub);
  copyFileSync(
    fileURLToPath(new URL("e2e-compose.sh", import.meta.url)),
    script,
  );
  let started = 0;

  function start(stubs: Stubs = {}, output?: string) {
    started += 1;
    const callsFile = join(directory, `docker-calls-${started}`);
    const {
      RESOLAY_E2E_OUTPUT_DIR: _,
      PATH: path = "",
      ...inherited
    } = process.env;
    const child = spawn("bash", [script], {
      env: {
        ...inherited,
        PATH: `${bin}:${path}`,
        STUB_REAL_PATH: path,
        STUB_CALLS: callsFile,
        STUB_BUILD_EXIT: "0",
        STUB_RUN_EXIT: "0",
        STUB_RUN_HANGS: "",
        STUB_RUNS_AT_ONCE: "",
        STUB_FAILS: "nothing",
        STUB_FAILS_WITH: "",
        STUB_TEE_EXIT: "0",
        ...stubs,
        ...(output === undefined ? {} : { RESOLAY_E2E_OUTPUT_DIR: output }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text) => {
      stderr += text;
    });
    const calls = () =>
      existsSync(callsFile)
        ? readFileSync(callsFile, "utf8").trimEnd().split("\n")
        : [];
    const ended = once(child, "close").then(([code]) => ({
      code: code as number,
      stderr,
      calls: calls(),
      output: /output in (.+)/.exec(stdout)?.[1] ?? "",
    }));
    return { child, calls, ended };
  }

  return {
    directory,
    start,
    run: (stubs?: Stubs, output?: string) => start(stubs, output).ended,
  };
}

function contentsOf(directory: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [
        path.slice(directory.length + 1),
        readFileSync(path, "utf8"),
      ]),
  );
}

const savedByACompleteRun = [
  "build.log",
  "postgres.log",
  "project",
  "runner-exit-code",
  "runner.log",
  "test-results/file",
  "web-dist/file",
];

function expectEverythingRemoved(calls: string[]) {
  const lastExport = calls.findLastIndex((call) => /^(cp|logs) /.test(call));
  const removal = calls.slice(lastExport + 1);
  expect(removal).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^rm --force --volumes resolay-e2e-\w+-runner$/),
      expect.stringMatching(
        /^compose .* down --volumes --remove-orphans --timeout 10$/,
      ),
      expect.stringMatching(/^image rm --force resolay-e2e-runner:\w+$/),
    ]),
  );
}

test("a passing run creates its output directory with the missing parents, saves every file there and removes what it started", async () => {
  const { directory, run } = checkout();
  const output = join(directory, "results", "nightly");
  const { code, stderr, calls } = await run({}, output);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(Object.keys(contentsOf(output))).toEqual(savedByACompleteRun);
  expectEverythingRemoved(calls);
});

test("an output directory that already exists is refused with exit code 2, and nothing in it changes", async () => {
  const { directory, run } = checkout();
  const output = join(directory, "results");
  for (const folder of ["test-results", "web-dist"]) {
    mkdirSync(join(output, folder), { recursive: true });
    writeFileSync(join(output, folder, "unrelated"), folder);
  }
  for (const file of ["project", "build.pipe", "notes.txt"]) {
    writeFileSync(join(output, file), `unrelated ${file}`);
  }
  const before = contentsOf(output);
  const { code, stderr, calls } = await run({}, output);
  expect(code).toBe(2);
  expect(stderr).toContain(`${output} must be a new path`);
  expect(contentsOf(output)).toEqual(before);
  expect(calls).toEqual(["compose version"]);
});

test("a run whose build fails after an earlier run holds only its own files, and the earlier run keeps its own", async () => {
  const { run } = checkout();
  const earlier = await run();
  const earlierFiles = contentsOf(earlier.output);
  expect(Object.keys(earlierFiles)).toEqual(savedByACompleteRun);

  const refused = await run({ STUB_BUILD_EXIT: "17" }, earlier.output);
  expect(refused.code).toBe(2);
  expect(contentsOf(earlier.output)).toEqual(earlierFiles);

  const failed = await run({ STUB_BUILD_EXIT: "17" });
  expect({ code: failed.code, stderr: failed.stderr }).toEqual({
    code: 17,
    stderr: "",
  });
  expect(failed.output).not.toBe(earlier.output);
  expect(Object.keys(contentsOf(failed.output))).toEqual([
    "build.log",
    "postgres.log",
    "project",
  ]);
  expect(contentsOf(earlier.output)).toEqual(earlierFiles);
  expectEverythingRemoved(failed.calls);
});

test("of two runs that claim one output directory at once, one saves its files there and the other exits with 2 without starting anything", async () => {
  const { directory, run } = checkout();
  const output = join(directory, "results");
  const together = join(directory, "together");
  mkdirSync(together);
  const runs = await Promise.all([
    run({ STUB_RUNS_AT_ONCE: together }, output),
    run({ STUB_RUNS_AT_ONCE: together }, output),
  ]);
  expect(runs.map(({ code }) => code).sort()).toEqual([0, 2]);
  const winner = runs.find(({ code }) => code === 0);
  const loser = runs.find(({ code }) => code === 2);
  expect(loser?.calls).toEqual(["compose version"]);
  const saved = contentsOf(output);
  expect(Object.keys(saved)).toEqual(savedByACompleteRun);
  expect(winner?.calls.join("\n")).toContain(
    `--project-name ${saved.project?.trim()} `,
  );
});

const failedExports: [artifact: string, stubs: Stubs, attempts: number][] = [
  ["build.log", { STUB_TEE_EXIT: "1" }, 0],
  ["postgres.log", { STUB_FAILS: "compose* logs *" }, 3],
  ["runner.log", { STUB_FAILS: "logs *" }, 3],
  ["runner-exit-code", { STUB_FAILS: "inspect --format *" }, 3],
  ["test-results", { STUB_FAILS: "cp *test-results" }, 3],
  ["web-dist", { STUB_FAILS: "cp *web-dist" }, 3],
];

test.for(failedExports)(
  "a passing run that cannot save %s names it, removes what it started and exits with 1",
  async ([artifact, stubs, attempts]) => {
    const { run } = checkout();
    const { code, stderr, calls } = await run({
      STUB_FAILS_WITH: "no space left on device",
      ...stubs,
    });
    expect(code).toBe(1);
    expect(stderr.match(/\S+(?= is missing or incomplete)/g)).toEqual([
      artifact,
    ]);
    const pattern = stubs.STUB_FAILS?.replaceAll("*", ".*") ?? "nothing";
    expect(
      calls.filter((call) => new RegExp(`^${pattern}$`).test(call)),
    ).toHaveLength(attempts);
    expectEverythingRemoved(calls);
  },
);

test("a copy that keeps failing shows Docker's reason and leaves the exit code of a failed test as it was", async () => {
  const { run } = checkout();
  const { code, stderr, calls } = await run({
    STUB_RUN_EXIT: "7",
    STUB_FAILS: "cp *",
    STUB_FAILS_WITH: "no space left on device",
  });
  expect(code).toBe(7);
  for (const artifact of ["test-results", "web-dist"]) {
    expect(stderr).toContain(
      `${artifact} is missing or incomplete: no space left on device`,
    );
  }
  expectEverythingRemoved(calls);
});

test("a copy that keeps failing after SIGTERM leaves the exit code at 143", async () => {
  const { start } = checkout();
  const { child, calls, ended } = start({
    STUB_RUN_HANGS: "yes",
    STUB_FAILS: "cp *",
  });
  await vi.waitFor(() =>
    expect(calls().join("\n")).toContain(" run --no-TTY "),
  );
  child.kill("SIGTERM");
  const { code, stderr, calls: allCalls } = await ended;
  expect(code).toBe(143);
  expect(stderr).toContain("web-dist is missing or incomplete");
  expectEverythingRemoved(allCalls);
});

test("a passing run in which Playwright wrote no test-results is complete, but one without the built web app is not", async () => {
  const { run } = checkout();
  const absent = (path: string) =>
    `Error response from daemon: Could not find the file /src/apps/web/${path} in container 0123456789ab`;
  const noResults = await run({
    STUB_FAILS: "cp *test-results",
    STUB_FAILS_WITH: absent("test-results"),
  });
  expect({ code: noResults.code, stderr: noResults.stderr }).toEqual({
    code: 0,
    stderr: "",
  });
  const noApp = await run({
    STUB_FAILS: "cp *web-dist",
    STUB_FAILS_WITH: absent("dist"),
  });
  expect(noApp.code).toBe(1);
  expect(noApp.stderr).toContain("web-dist is missing or incomplete");
});

test("a passing run whose runner container is gone names every file of the runner and exits with 1", async () => {
  const { run } = checkout();
  const { code, stderr, calls } = await run({
    STUB_FAILS: "inspect resolay-e2e-*",
  });
  expect(code).toBe(1);
  expect(stderr.match(/\S+(?= is missing or incomplete)/g)).toEqual([
    "runner.log",
    "runner-exit-code",
    "test-results",
    "web-dist",
  ]);
  expectEverythingRemoved(calls);
});
