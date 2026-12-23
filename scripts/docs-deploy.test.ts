import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { matchesWorkflowPaths } from "./preflight-rules.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const workflow = parse(
  readFileSync(join(root, ".github/workflows/docs.yml"), "utf8"),
);
const deployCondition =
  "(github.event_name == 'push' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')))";

test("the assets-only Worker serves the custom domain with default HTML handling", () => {
  const file = join(root, "docs/wrangler.jsonc");
  const config = JSON.parse(readFileSync(file, "utf8"));
  expect(config.account_id).toBeUndefined();
  expect(config.main).toBeUndefined();
  expect(config.routes).toEqual([
    { pattern: "docs.resolay.com", custom_domain: true },
  ]);
  expect(config.workers_dev).toBe(false);
  expect(config.preview_urls).toBe(false);
  expect(resolve(dirname(file), config.assets.directory)).toBe(
    join(root, "docs/.vitepress/dist"),
  );
  expect(config.assets.not_found_handling).toBe("404-page");
  expect(config.assets.html_handling ?? "auto-trailing-slash").toBe(
    "auto-trailing-slash",
  );
});

test("main and version tag pushes deploy the build artifact in a queued fixed group", () => {
  expect(Object.keys(workflow.on)).toEqual(["push", "pull_request"]);
  expect(workflow.on.push).toEqual({ branches: ["main"], tags: ["v*"] });
  expect(workflow.jobs.deploy.if).toBe(deployCondition);
  expect(workflow.jobs.deploy.needs).toBe("build");
  expect(workflow.jobs.deploy.concurrency).toEqual({
    group: "docs-deploy",
    "cancel-in-progress": false,
    queue: "max",
  });
  const upload = workflow.jobs.build.steps.find((step: { uses?: string }) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  const download = workflow.jobs.deploy.steps.find((step: { uses?: string }) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  expect(upload.if).toBe(deployCondition);
  expect(upload.with.name).toBe(download.with.name);
  expect(upload.with.path).toBe(download.with.path);
});

test("a pull request builds the docs only when a file the docs build reads changes, and a newer push to it cancels the older run", () => {
  const pullRequestPaths: string[] = workflow.on.pull_request.paths;
  const docsBuildInputs = [
    ...execFileSync(
      "git",
      [
        "ls-files",
        "-z",
        "docs",
        "apps/*/package.json",
        "packages/*/package.json",
      ],
      { cwd: root, encoding: "utf8" },
    )
      .split("\0")
      .filter((path) => path !== ""),
    ".github/workflows/docs.yml",
    "scripts/deploy-docs.sh",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".nvmrc",
    "tsconfig.json",
    "tsconfig.base.json",
  ];
  expect(docsBuildInputs).toContain("docs/.vitepress/config.ts");
  expect(docsBuildInputs).toContain("apps/web/package.json");
  expect(docsBuildInputs).toContain("packages/schema/package.json");
  expect(
    docsBuildInputs.filter(
      (path) =>
        existsSync(join(root, path)) &&
        !matchesWorkflowPaths(path, pullRequestPaths),
    ),
  ).toEqual([]);
  expect(
    [
      "apps/server/src/index.ts",
      "apps/web/src/main.tsx",
      "scripts/preflight.ts",
    ].filter((path) => matchesWorkflowPaths(path, pullRequestPaths)),
  ).toEqual([]);
  expect(workflow.on.push).not.toHaveProperty("paths");
  expect(workflow.on.push).not.toHaveProperty("paths-ignore");
  expect(workflow.on.pull_request).not.toHaveProperty("paths-ignore");
  expect(workflow.concurrency).toEqual({
    group: `docs-\${{ github.workflow }}-\${{ github.event_name == 'pull_request' && github.ref || github.run_id }}`,
    "cancel-in-progress": `\${{ github.event_name == 'pull_request' }}`,
  });
});

test("only the deploy job runs in the docs environment", () => {
  expect(workflow.jobs.deploy.environment).toEqual({
    name: "docs",
    url: "https://docs.resolay.com",
  });
  const environmentJobs = Object.entries(workflow.jobs)
    .filter(
      ([, job]) => (job as { environment?: unknown }).environment !== undefined,
    )
    .map(([jobId]) => jobId);
  expect(environmentJobs).toEqual(["deploy"]);
});

test("the build job dry-runs Wrangler without secrets", () => {
  expect(JSON.stringify(workflow.jobs.build)).not.toContain("secrets.");
  expect(
    workflow.jobs.build.steps.some(
      (step: { run?: string }) =>
        step.run ===
        "pnpm exec wrangler deploy --dry-run --config docs/wrangler.jsonc",
    ),
  ).toBe(true);
});

function filesUnder(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const file = join(path, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

test("Cloudflare secrets occur only in the deploy script step environment", () => {
  const files = filesUnder(join(root, ".github"));
  const references = files.flatMap((file) =>
    [
      ...readFileSync(file, "utf8").matchAll(
        /secrets\.CLOUDFLARE_(?:API_TOKEN|ACCOUNT_ID)/g,
      ),
    ].map((match) => [file, match[0]]),
  );
  const file = join(root, ".github/workflows/docs.yml");
  expect(references).toEqual([
    [file, "secrets.CLOUDFLARE_API_TOKEN"],
    [file, "secrets.CLOUDFLARE_ACCOUNT_ID"],
  ]);
  const steps = Object.values(workflow.jobs).flatMap(
    (job) => (job as { steps: Record<string, unknown>[] }).steps,
  );
  const secretSteps = steps.filter((step) =>
    /secrets\.CLOUDFLARE_(?:API_TOKEN|ACCOUNT_ID)/.test(JSON.stringify(step)),
  );
  expect(secretSteps).toHaveLength(1);
  expect(workflow.jobs.deploy.steps).toContain(secretSteps[0]);
  expect(secretSteps[0]?.name).toBe("Deploy documentation");
  expect(secretSteps[0]?.run).toBe("bash scripts/deploy-docs.sh");
  expect(secretSteps[0]?.env).toEqual({
    WRANGLER_SEND_METRICS: "false",
    CLOUDFLARE_API_TOKEN: `\${{ secrets.CLOUDFLARE_API_TOKEN }}`,
    CLOUDFLARE_ACCOUNT_ID: `\${{ secrets.CLOUDFLARE_ACCOUNT_ID }}`,
  });
});

test("deployment checks the current main tip and propagates deploy failures", () => {
  const temp = mkdtempSync(join(tmpdir(), "docs-deploy-"));
  try {
    const origin = join(temp, "origin.git");
    const repo = join(temp, "repo");
    execFileSync("git", ["init", "--bare", origin]);
    execFileSync("git", ["init", "-b", "main", repo]);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("remote", "add", "origin", origin);
    writeFileSync(join(repo, "file"), "first");
    git("add", "file");
    git("commit", "-m", "first");
    git("push", "origin", "main");
    const first = git("rev-parse", "HEAD");
    const marker = join(temp, "marker");
    const run = (sha: string, command: string) =>
      spawnSync("bash", [join(root, "scripts/deploy-docs.sh")], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_SHA: sha,
          DOCS_DEPLOY_COMMAND: command,
          MARKER: marker,
        },
      });
    const current = run(first, 'touch "$MARKER"');
    expect(current.status).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("");
    rmSync(marker);

    const updater = join(temp, "updater");
    execFileSync("git", ["clone", "--branch", "main", origin, updater]);
    const update = (...args: string[]) =>
      execFileSync("git", args, { cwd: updater, encoding: "utf8" }).trim();
    update("config", "user.name", "Test");
    update("config", "user.email", "test@example.com");
    writeFileSync(join(updater, "file"), "second");
    update("commit", "-am", "second");
    update("push", "origin", "main");
    const second = update("rev-parse", "HEAD");

    const stale = run(first, 'touch "$MARKER"');
    expect(stale.status).toBe(0);
    expect(stale.stdout).toContain("::notice::");
    expect(() => readFileSync(marker)).toThrow();
    expect(run(second, "exit 42").status).toBe(42);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("the production deploy command runs pnpm exec wrangler without --dry-run at the current main tip", () => {
  const temp = mkdtempSync(join(tmpdir(), "docs-deploy-production-"));
  try {
    const origin = join(temp, "origin.git");
    const repo = join(temp, "repo");
    const bin = join(temp, "bin");
    const argsFile = join(temp, "pnpm-args");
    mkdirSync(bin);
    execFileSync("git", ["init", "--bare", origin]);
    execFileSync("git", ["init", "-b", "main", repo]);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("remote", "add", "origin", origin);
    writeFileSync(join(repo, "file"), "first");
    git("add", "file");
    git("commit", "-m", "first");
    git("push", "origin", "main");

    const pnpm = join(bin, "pnpm");
    writeFileSync(
      pnpm,
      '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@" > "$PNPM_ARGS_FILE"\n',
    );
    chmodSync(pnpm, 0o755);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}${process.env.PATH === undefined ? "" : `:${process.env.PATH}`}`,
      GITHUB_SHA: git("rev-parse", "HEAD"),
      PNPM_ARGS_FILE: argsFile,
    };
    delete env.DOCS_DEPLOY_COMMAND;

    const result = spawnSync("bash", [join(root, "scripts/deploy-docs.sh")], {
      cwd: repo,
      encoding: "utf8",
      env,
    });
    expect(result.status).toBe(0);
    expect(readFileSync(argsFile, "utf8")).toBe(
      "exec\nwrangler\ndeploy\n--config\ndocs/wrangler.jsonc\n",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
