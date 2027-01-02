import { spawn, spawnSync } from "node:child_process";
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
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("..", import.meta.url));
const outageWorkflow = parse(
  readFileSync(join(root, ".github/workflows/outage.yml"), "utf8"),
) as { jobs: { outage: { steps: { name?: string; run?: string }[] } } };
const outagePullCommand = (() => {
  const command = outageWorkflow.jobs.outage.steps.find(
    (step) => step.name === "Pull the image under test",
  )?.run;
  if (command === undefined) throw new Error("Outage image pull is missing");
  return command;
})();

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "e2e-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "scripts"));
  return dir;
}

function runOutagePull(docker: string) {
  const dir = fixture();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const calls = join(dir, "calls");
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash\n${docker}\n`, {
    mode: 0o755,
  });
  writeFileSync(join(bin, "sleep"), "#!/usr/bin/env bash\n:\n", {
    mode: 0o755,
  });
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", outagePullCommand],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        IMAGE: "ghcr.io/resolay/resolay:main",
        CALLS: calls,
        PATH: `${bin}:${process.env.PATH}`,
      },
    },
  );
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    calls: existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n")
      : [],
  };
}

test("the browser image matches the Playwright test runner", () => {
  const web = JSON.parse(
    readFileSync(join(root, "apps/web/package.json"), "utf8"),
  );
  expect(readFileSync(join(root, "docker/e2e.Dockerfile"), "utf8")).toContain(
    `FROM mcr.microsoft.com/playwright:v${web.devDependencies["@playwright/test"]}-noble\n`,
  );
});

test("the outage image pull retries network errors and rejects wrong answers", () => {
  expect(
    runOutagePull(
      `echo "$*" >> "$CALLS"
if [ ! -e "$CALLS.failed" ]; then
  touch "$CALLS.failed"
  echo 'ERROR: unexpected status 503' >&2
  exit 1
fi
echo 'Pulled image'`,
    ),
  ).toEqual({
    status: 0,
    stdout: "Pulled image",
    calls: [
      "pull ghcr.io/resolay/resolay:main",
      "pull ghcr.io/resolay/resolay:main",
    ],
  });

  const permanent = `echo "$*" >> "$CALLS"\necho 'ERROR: unexpected status 503' >&2\nexit 1`;
  const result = runOutagePull(permanent);
  expect(result.status).toBe(1);
  expect(result.calls).toHaveLength(4);

  const missing = runOutagePull(
    `echo "$*" >> "$CALLS"\necho 'manifest unknown' >&2\nexit 1`,
  );
  expect(missing.status).toBe(1);
  expect(missing.calls).toHaveLength(1);
});

type Docker = {
  limits?: string;
  build?: string;
  run?: string;
  copy?: string;
  fail?: string;
  signal?: NodeJS.Signals;
  timeout?: string;
  parent?: "existing" | "symlink";
  ci?: boolean;
};

async function runWith({
  limits = "true true true",
  build = "touch image",
  run = ":",
  copy = ":",
  fail = "",
  signal,
  timeout,
  parent,
  ci,
}: Docker) {
  const dir = fixture();
  const results = join(dir, "test-results");
  if (parent === "existing") mkdirSync(results);
  if (parent === "symlink") symlinkSync("scripts", results);
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "docker"));
  for (const file of [
    "scripts/e2e.sh",
    "scripts/ci-image-base.sh",
    "scripts/ci-download.sh",
    "docker/e2e.Dockerfile",
  ]) {
    copyFileSync(join(root, file), join(dir, file));
  }
  writeFileSync(
    join(dir, "bin/docker"),
    `#!/usr/bin/env bash
set -e
echo "$*" >> calls
case "$1 $2" in
  "info "*) if [[ $3 = *NCPU* ]]; then echo 2; else echo "${limits}"; fi ;;
  "version --format") echo linux/arm64 ;;
  "buildx build")
    [ "$3 $4 $5 $6" = "--platform linux/arm64 --provenance=false --output" ]
    layout=\${7#type=oci,tar=false,dest=}
    layout=\${layout%,name=base:local}
    cp "$8/Dockerfile" "$layout/Dockerfile"
    echo "$layout" > layout ;;
  "build "*)
    if [ "$2" = --build-context ]; then
      layout=\${3#*=oci-layout://}
      cat "\${layout%:local}/Dockerfile" > staged-source
    fi
    ${build} ;;
  "network create") touch network ;;
  "run "*) echo "\${5#resolay.e2e.run=}" > container; ${run} ;;
  *" inspect")
    if [ "${fail}" = "$1 inspect" ]; then echo "daemon error" >&2; exit 1; fi
    if [ ! -e "$1" ]; then echo "No such $1: $5" >&2; exit 1; fi
    if [ "$1" = container ]; then
      if [ "$5" = abc ]; then echo false; else echo "abc $(cat container) $(test -e running && echo true || echo false)"; fi
    fi ;;
  "kill abc") rm running; [ "${fail}" != kill ] ;;
  "cp "*) ${copy} ;;
  "rm "*) [ "${fail}" != container ] && rm container ;;
  *" rm") [ "${fail}" != "$1" ] && rm "$1" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const output = join(dir, "output");
  const child = spawn("bash", ["scripts/e2e.sh"], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      TMPDIR: dir,
      CI: ci ? "true" : "",
      RESOLAY_RUN_PLACES: "0",
      GITHUB_OUTPUT: output,
      E2E_REPORT_DIR: "",
      E2E_TIMEOUT: timeout ?? "30m",
      E2E_VOLUME: "",
      E2E_CPUS: "",
      NODE: process.execPath,
    },
  });
  const closed = once(child, "close");
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  if (signal !== undefined) {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line === "ready") {
        child.kill(signal);
        break;
      }
    }
  } else child.stdout.resume();
  const [exitCode] = await closed;
  const read = (path: string) =>
    existsSync(path) ? readFileSync(path, "utf8") : "";
  const calls = read(join(dir, "calls"));
  const id = calls.match(/name=resolay-e2e:([\w-]+)/)?.[1] ?? "";
  const folder = join(results, id);
  const layout = read(join(dir, "layout")).trim();
  return {
    exitCode,
    errors,
    calls,
    id,
    layout,
    layoutRemoved: layout !== "" && !existsSync(layout),
    stagedSource: read(join(dir, "staged-source")),
    output: read(output),
    left: ["container", "image", "network"].filter((name) =>
      existsSync(join(dir, name)),
    ),
    files: existsSync(folder) ? readdirSync(folder) : [],
    mode: existsSync(folder) ? statSync(folder).mode & 0o777 : undefined,
    parent: existsSync(results),
  };
}

test("a run outside CI starts through clean-run, which may let it finish", () => {
  const dir = fixture();
  copyFileSync(join(root, "scripts/e2e.sh"), join(dir, "scripts/e2e.sh"));
  writeFileSync(join(dir, "node"), '#!/usr/bin/env bash\necho "$*"\n', {
    mode: 0o755,
  });
  const { CI: _, RESOLAY_RUN_PLACES: __, ...inherited } = process.env;
  const { stdout } = spawnSync("bash", ["scripts/e2e.sh", "first-run"], {
    cwd: dir,
    env: { ...inherited, PATH: `${dir}:${process.env.PATH}` },
    encoding: "utf8",
  });
  expect(stdout).toBe(
    "scripts/clean-run.ts --let-finish scripts/e2e.sh first-run\n",
  );
});

function selection(changes: Record<string, string | null>, merge = false) {
  const dir = fixture();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const git = (...args: string[]) => {
    const { status, stderr } = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
        },
      },
    );
    expect(status, stderr).toBe(0);
  };
  copyFileSync(join(root, "scripts/e2e.sh"), join(dir, "scripts/e2e.sh"));
  write("apps/web/e2e/kept.spec.ts", "");
  write("apps/web/e2e/gone.spec.ts", "");
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "change");
  for (const [path, text] of Object.entries(changes))
    if (text === null) rmSync(join(dir, path));
    else write(path, text);
  git("add", ".");
  git("commit", "-qm", "change");
  if (merge) {
    git("switch", "-q", "main");
    write("apps/web/e2e/base-only.spec.ts", "");
    git("add", ".");
    git("commit", "-qm", "newer base");
    git("merge", "-q", "--no-ff", "-m", "merge", "change");
  }
  write(
    "bin/docker",
    '#!/usr/bin/env bash\nprintf %s "$E2E_ADDED_SPECS" > added\nexit 1\n',
  );
  chmodSync(join(dir, "bin/docker"), 0o755);
  const result = spawnSync("bash", ["scripts/e2e.sh"], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      CI: "true",
      E2E_ADD_CHANGED: "true",
    },
  });
  const added = join(dir, "added");
  return {
    output: result.stdout,
    added: existsSync(added) ? readFileSync(added, "utf8") : undefined,
  };
}

test.each([
  ["a merge queue commit", false],
  ["the merge commit of a pull request", true],
])("%s adds the spec files that it changes and no others", (_, merge) => {
  const { added, output } = selection(
    {
      "apps/web/e2e/kept.spec.ts": "changed",
      "apps/web/e2e/gone.spec.ts": null,
      "apps/web/e2e/deep/new_1.spec.ts": "new",
      "apps/web/e2e/pull-request.txt": "listed",
      "apps/web/src/app.ts": "product",
    },
    merge,
  );
  expect(added).toBe("deep/new_1.spec.ts\nkept.spec.ts");
  expect(output).toMatch(
    /^::notice .*these 2 files also runs: deep\/new_1\.spec\.ts kept\.spec\.ts$/m,
  );
  expect(output).not.toContain("::warning");
});

test("files that add no cases are named in a warning", () => {
  const { added, output } = selection({
    "apps/web/e2e/people.ts": "shared",
    "apps/web/playwright.config.ts": "shared",
    "apps/web/e2e/captures.spec.ts": "elsewhere",
  });
  expect(added).toBe("");
  expect(output).not.toContain("::notice");
  expect(output).toMatch(
    /^::warning .*full\.yml.* apps\/web\/e2e\/people\.ts apps\/web\/playwright\.config\.ts$/m,
  );
  expect(output).toMatch(
    /^::warning .*on their own: apps\/web\/e2e\/captures\.spec\.ts$/m,
  );
});

test.each(["two words", "caf\u00e9", "a › b", "line\nbreak", "$(id)"])(
  "a changed spec file named %j stops the run",
  (name) => {
    const { added, output } = selection({
      [`apps/web/e2e/${name}.spec.ts`]: "",
    });
    expect(added).toBeUndefined();
    expect(output).toContain("::error title=Browser test file name::");
  },
);

const nothingLeft = { left: [], files: [], parent: false };

test("a run uses a private network, the available CPUs and its own container ID", async () => {
  const { id, calls, ...result } = await runWith({});
  expect(result).toMatchObject({ exitCode: 0, ...nothingLeft });
  expect(id).toMatch(/^\d{8}-\d{6}-[a-f0-9]{24}$/);
  expect(calls).toContain(`network create --internal resolay-e2e-${id}`);
  expect(calls).toContain(
    `run --name resolay-e2e-${id} --label resolay.e2e.run=${id} --network resolay-e2e-${id}`,
  );
  expect(calls).toContain("--cpus 2");
  expect(calls).toContain("--env E2E_ADD_CHANGED --env E2E_ADDED_SPECS");
  expect(calls).toContain('index .Config.Labels "resolay.e2e.run"');
  expect(calls).toContain(`cp abc:/home/pwuser/results/. test-results/${id}`);
  expect(calls).toContain("rm --force --volumes abc");
  expect(calls).toContain(`network rm resolay-e2e-${id}`);
  expect(calls).toContain(`image rm --force resolay-e2e:${id}`);
});

test.for(["false true true", "true false true", "true true false"])(
  "missing resource limits (%s) prevent the build",
  async (limits) => {
    const result = await runWith({ limits });
    expect(result).toMatchObject({ exitCode: 1, ...nothingLeft });
    expect(result.errors).toContain("memory and CPU quota");
    expect(result.calls).not.toMatch(/^build /m);
  },
);

test("a failed build starts no container and reports no spurious cleanup error", async () => {
  const result = await runWith({ build: "exit 7", ci: true });
  expect(result).toMatchObject({
    exitCode: 7,
    errors: "",
    output: "",
    ...nothingLeft,
  });
  expect(result.calls).not.toMatch(/^(run |rm |image rm |network rm )/m);
});

test("cleanup skips a container with another run's label", async () => {
  const result = await runWith({
    run: "echo other > container; touch running",
  });
  expect(result).toMatchObject({ exitCode: 1, left: ["container"] });
  expect(result.calls).not.toMatch(/^(kill|cp|rm) /m);
});

test.for(["container", "image", "network"])(
  "failure to remove the %s fails a passing run",
  async (fail) => {
    const result = await runWith({ fail });
    expect(result).toMatchObject({ exitCode: 1, left: [fail] });
    expect(result.errors).toContain(`remove ${fail} resolay-e2e`);
  },
);

test("inspection and copy errors are reported without replacing a test failure", async () => {
  const result = await runWith({ fail: "container inspect" });
  expect(result).toMatchObject({ exitCode: 1, left: ["container"] });
  expect(result.errors).toContain("daemon error");
  expect(await runWith({ copy: "exit 1" })).toMatchObject({
    exitCode: 1,
    errors: expect.stringContaining("copy results"),
  });
  expect(await runWith({ run: "exit 7", copy: "exit 1" })).toMatchObject({
    exitCode: 7,
    errors: expect.stringContaining("copy results"),
  });
});

test("the results parent cannot be a symlink and an existing directory survives", async () => {
  expect(await runWith({ parent: "symlink" })).toMatchObject({
    exitCode: 1,
    calls: "",
    errors: expect.stringContaining("symlink"),
  });
  expect(await runWith({ parent: "existing" })).toMatchObject({
    exitCode: 0,
    parent: true,
    files: [],
  });
});

const block = "echo ready; exec sleep 30";

test.for([
  { ending: "success", build: "touch image", exitCode: 0 },
  { ending: "build failure", build: "exit 7", exitCode: 7 },
  { ending: "interrupt", build: block, signal: "SIGINT", exitCode: 130 },
] as const)(
  "CI uses and removes the staged base after $ending",
  async (end) => {
    const result = await runWith({ ...end, ci: true });
    const source = readFileSync(
      join(root, "docker/e2e.Dockerfile"),
      "utf8",
    ).split("\n")[0];
    const base = source?.replace("FROM ", "");
    expect(result).toMatchObject({
      exitCode: end.exitCode,
      layoutRemoved: true,
      stagedSource: `${source}\n`,
      ...nothingLeft,
    });
    expect(result.calls).toContain(
      `build --build-context ${base}=oci-layout://${result.layout}:local --output `,
    );
  },
);

test.for(["build", "run"])(
  "the deadline interrupts a blocking %s",
  { timeout: 15000 },
  async (phase) => {
    const result = await runWith({
      [phase]:
        phase === "build"
          ? `exec "$NODE" -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000)'`
          : block,
      timeout: "2s",
    });
    expect(result.calls).toContain(`${phase} --`);
    expect(result).toMatchObject({ exitCode: 124, ...nothingLeft });
    expect(result.errors).toContain("did not finish within 2s");
  },
);

test.for([
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)(
  "%s stops the build and keeps interrupted test logs private",
  async ([signal, exitCode]) => {
    expect(await runWith({ build: block, signal })).toMatchObject({
      exitCode,
      ...nothingLeft,
    });
    const result = await runWith({
      run: `touch running; ${block}`,
      signal,
      copy: 'touch "$3/shard-1.log"',
    });
    expect(result).toMatchObject({
      exitCode,
      left: [],
      files: ["shard-1.log"],
      mode: 0o700,
    });
    expect(result.calls).toContain("kill abc");
  },
);

test("a container that exits between inspection and kill needs no second stop", async () => {
  const result = await runWith({
    run: `touch running; ${block}`,
    signal: "SIGINT",
    fail: "kill",
  });
  expect(result.calls).toContain("kill abc");
  expect(result.calls).toContain(
    "container inspect --format {{.State.Running}} abc",
  );
  expect(result).toMatchObject({ exitCode: 130, errors: "", ...nothingLeft });
});

const scannedFailure = {
  ci: true,
  run: "exit 7",
  copy: 'touch "$3/.scanned" "$3/trace.zip"',
};

test("a complete copy of scanned failure files becomes a CI output", async () => {
  const result = await runWith(scannedFailure);
  expect(result).toMatchObject({
    exitCode: 7,
    files: ["trace.zip"],
    output: `results=test-results/${result.id}\n`,
  });
});

test.each<[string, Docker]>([
  ["the scan marker is missing", { copy: 'touch "$3/trace.zip"' }],
  ["the trace is missing", { copy: 'touch "$3/.scanned"' }],
  ["the copy fails", { copy: `${scannedFailure.copy}; exit 1` }],
  ["the run is interrupted", { run: block, signal: "SIGINT" }],
  ["the run succeeds", { run: ":" }],
  ["the run is local", { ci: false }],
])("failure files are not a CI output when %s", async (_reason, change) => {
  expect((await runWith({ ...scannedFailure, ...change })).output).toBe("");
});

function shards(
  count: string,
  scan = 0,
  part = "1/1",
  added = "",
  listed = "",
) {
  const dir = fixture();
  const list = join(dir, "e2e/pull-request.txt");
  mkdirSync(join(dir, "e2e"));
  writeFileSync(list, listed);
  mkdirSync(join(dir, "kept"));
  const script = readFileSync(join(root, "docker/e2e.sh"), "utf8").replace(
    "/home/pwuser/results",
    "kept",
  );
  writeFileSync(
    join(dir, "node"),
    `#!/usr/bin/env bash
[ "$GIO_USE_NETWORK_MONITOR" = base ] || exit 1
echo "$*" >> calls
if [ "$1" = scripts/failure-artifacts.ts ]; then
  [ -z "$(find test-results -name error-context.md -o -name '*.log')" ] || exit 1
  exit ${scan}
fi
out=\${7#--output=}
mkdir -p "$out"
touch "$out/error-context.md" "$out/trace.zip"
if [ "$6" = --shard=1/2 ]; then sleep 0.1; exit 7; fi
exit 9
`,
    { mode: 0o755 },
  );
  const result = spawnSync("bash", ["-c", script], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      CI: "true",
      E2E_SHARDS: count,
      E2E_PART: part,
      E2E_ADDED_SPECS: added,
    },
    encoding: "utf8",
  });
  const calls = join(dir, "calls");
  return {
    ...result,
    calls: existsSync(calls) ? readFileSync(calls, "utf8") : "",
    list: readFileSync(list, "utf8"),
    files: readdirSync(join(dir, "kept"), {
      recursive: true,
      encoding: "utf8",
    }),
  };
}

test.for(["", "0", "-1", "01", "1x", "100"])(
  "rejects E2E_SHARDS=%s before starting tests",
  (count) => {
    expect(shards(count)).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("E2E_SHARDS"),
      calls: "",
    });
  },
);

test.each(["first\nlast\n", "first\nlast"])(
  "changed spec files join the list %j on lines of their own",
  (listed) => {
    const { list } = shards("1", 0, "1/1", "a.spec.ts\nb/c.spec.ts", listed);
    expect(list.split("\n").filter(Boolean)).toEqual([
      "first",
      "last",
      "a.spec.ts",
      "b/c.spec.ts",
    ]);
    expect(shards("1", 0, "1/1", "", listed).list).toBe(listed);
  },
);

test("a part runs only its own shards of all the parts", () => {
  const { calls } = shards("2", 0, "2/4");
  expect(
    calls
      .match(/--shard=\S+/g)
      ?.sort()
      .join(),
  ).toBe("--shard=3/8,--shard=4/8");
  for (const part of ["", "2", "0/2", "3/2", "1/100", "100/100"])
    expect(shards("2", 0, part)).toMatchObject({ status: 2, calls: "" });
});

test("shards run through clean-run, keep the first failure in launch order and mark only scanned files", () => {
  const result = shards("2");
  expect(result.status).toBe(7);
  for (const i of [1, 2])
    expect(result.calls).toContain(
      `../../scripts/clean-run.ts pnpm exec playwright test --shard=${i}/2`,
    );
  expect(result.calls).toContain(
    "scripts/failure-artifacts.ts --public dist test-results",
  );
  expect(result.files.sort()).toEqual([
    ".scanned",
    "shard-1",
    "shard-1/trace.zip",
    "shard-2",
    "shard-2/trace.zip",
  ]);
  expect(shards("2", 1)).toMatchObject({ status: 7, files: [] });
});
