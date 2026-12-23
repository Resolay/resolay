import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export const checkOrder = [
  "lint",
  "typecheck",
  "migrations",
  "openapi",
  "mcp-tools",
  "api-check",
  "tests",
  "docs",
  "build",
  "e2e",
  "captures",
  "e2e-browsers",
  "formal",
  "image",
  "compose-smoke",
  "agent-e2e",
  "agent-outage",
  "e2e-compose",
] as const;

export type CheckId = (typeof checkOrder)[number];

export type Cost = "fast" | "heavy" | "ci-only";

export type Check = {
  cost: Cost;
  ciCommands: string[];
  local: string[][];
  inputs: string[];
  needs?: { check: CheckId; because: string };
};

export const vitestOptions = ["--maxWorkers=3"];

const builtApp = {
  check: "build",
  because: "the browser tests serve the built app",
} as const;

const pnpmIn = (workspacePackage: string) => [
  "pnpm",
  "--filter",
  workspacePackage,
  "--fail-if-no-match",
];

const browserRun = (browser: string) => [
  ...pnpmIn("@resolay/web"),
  "exec",
  "playwright",
  "test",
  "--project",
  browser,
];

const productSources = ["apps/server/src/**", "apps/web/**", "packages/**"];
const migrationFiles = "apps/server/drizzle/**";
const browserSetup = "scripts/install-browsers-without-root.sh";
const failureArtifacts = "apps/web/scripts/failure-artifacts.ts";
const agentRuns = [
  ...productSources,
  migrationFiles,
  "scripts/agent-*.ts",
  "scripts/agent-*.sh",
  "docker/compose.yaml",
  "docker/compose.agent-e2e.yaml",
];

export const checks: Record<CheckId, Check> = {
  lint: {
    cost: "fast",
    ciCommands: ["pnpm lint"],
    local: [["pnpm", "lint"]],
    inputs: ["scripts/check-comments.ts"],
  },
  typecheck: {
    cost: "fast",
    ciCommands: ["pnpm typecheck"],
    local: [["pnpm", "typecheck"]],
    inputs: [],
  },
  migrations: {
    cost: "fast",
    ciCommands: [
      "pnpm --filter @resolay/server db:generate",
      'test -z "$(git status --porcelain apps/server/drizzle)"',
    ],
    local: [],
    inputs: [migrationFiles, "apps/server/drizzle.config.ts"],
    needs: {
      check: "typecheck",
      because: "it builds the packages' dist that drizzle-kit imports",
    },
  },
  openapi: {
    cost: "fast",
    ciCommands: [
      "pnpm --filter @resolay/schema openapi",
      "git diff --exit-code packages/schema/openapi.json",
      'test -z "$(git status --porcelain -- packages/schema/openapi.json)"',
    ],
    local: [[...pnpmIn("@resolay/schema"), "openapi"]],
    inputs: [
      "packages/schema/openapi.json",
      "packages/schema/src/write-openapi.ts",
    ],
  },
  "mcp-tools": {
    cost: "fast",
    ciCommands: [
      "pnpm --filter @resolay/mcp tools",
      "git diff --exit-code packages/mcp/tools.json",
      'test -z "$(git status --porcelain -- packages/mcp/tools.json)"',
    ],
    local: [[...pnpmIn("@resolay/mcp"), "tools"]],
    inputs: ["packages/mcp/tools.json", "packages/mcp/src/write-tools.ts"],
  },
  "api-check": {
    cost: "fast",
    ciCommands: ["pnpm api:check"],
    local: [["pnpm", "api:check"]],
    inputs: [
      "scripts/api-check.ts",
      "packages/schema/openapi.json",
      "packages/schema/api-breaking-acknowledged.json",
      "packages/mcp/tools*.json",
    ],
  },
  tests: {
    cost: "fast",
    ciCommands: ["pnpm test --maxWorkers=3"],
    local: [["pnpm", "test", ...vitestOptions]],
    inputs: [],
  },
  docs: {
    cost: "fast",
    ciCommands: ["pnpm docs:build"],
    local: [["pnpm", "docs:build"]],
    inputs: ["scripts/deploy-docs.sh"],
  },
  build: {
    cost: "heavy",
    ciCommands: ["pnpm build"],
    local: [["pnpm", "build"]],
    inputs: [],
  },
  e2e: {
    cost: "heavy",
    ciCommands: ["pnpm e2e"],
    local: [["pnpm", "e2e"]],
    inputs: [
      migrationFiles,
      browserSetup,
      failureArtifacts,
      "scripts/authentik-checklist*.ts",
    ],
    needs: builtApp,
  },
  captures: {
    cost: "heavy",
    ciCommands: ["pnpm --filter @resolay/web captures"],
    local: [[...pnpmIn("@resolay/web"), "captures"]],
    inputs: [migrationFiles, browserSetup],
    needs: builtApp,
  },
  "e2e-browsers": {
    cost: "heavy",
    ciCommands: [
      `pnpm --filter @resolay/web exec playwright test --project \${{ matrix.browser }}`,
    ],
    local: [browserRun("firefox"), browserRun("webkit")],
    inputs: [migrationFiles, browserSetup, failureArtifacts],
    needs: builtApp,
  },
  formal: {
    cost: "heavy",
    ciCommands: ["pnpm formal"],
    local: [["pnpm", "formal"]],
    inputs: ["formal/**", "scripts/formal*.ts"],
  },
  image: {
    cost: "ci-only",
    local: [],
    ciCommands: [
      "scripts/install-cosign.sh",
      "cosign version",
      "[[ $(docker buildx imagetools inspect node:26-slim --format '{{ .Manifest.Digest }}') =~ ^sha256:[0-9a-f]{64}$ ]]",
      "unpublished=$(scripts/published-release-digest.sh docker.io/library/node:no-such-tag-for-resolay-ci no-identity)",
      '[ -z "$unpublished" ]',
      "scripts/image-layout.sh ghcr.io/resolay/resolay:latest resolay:linux-arm64",
      "arm64=(docker run --rm --platform linux/arm64)",
      `version=$("\${arm64[@]}" resolay:linux-arm64 version)`,
      'echo "version: $version"',
      'test "$version" = "$(jq --raw-output .version package.json)"',
      `hash=$("\${arm64[@]}" --entrypoint node resolay:linux-arm64 --input-type=module \\`,
      `--eval 'import { hash } from "@node-rs/argon2"; console.log(process.arch, await hash("arm64 smoke"));')`,
      'echo "$hash"',
      '[[ $hash == "arm64 \\$argon2id\\$"* ]]',
      "bash scripts/upgrade-test.sh",
    ],
    inputs: [
      ...productSources,
      "docker/**",
      ".dockerignore",
      migrationFiles,
      "scripts/install-cosign.sh",
      "scripts/published-release-digest.sh",
      "scripts/image-layout.sh",
      "scripts/upgrade-test.sh",
      "scripts/upgrade-*.ts",
      "scripts/agent-common.ts",
    ],
  },
  "compose-smoke": {
    cost: "ci-only",
    ciCommands: ["scripts/compose-smoke.sh"],
    local: [],
    inputs: [
      ...productSources,
      migrationFiles,
      "scripts/compose-smoke.sh",
      "docker/**",
      ".dockerignore",
    ],
  },
  "agent-e2e": {
    cost: "ci-only",
    ciCommands: ["bash scripts/agent-e2e.sh"],
    local: [],
    inputs: agentRuns,
  },
  "agent-outage": {
    cost: "ci-only",
    ciCommands: ["bash scripts/agent-outage.sh"],
    local: [],
    inputs: agentRuns,
  },
  "e2e-compose": {
    cost: "ci-only",
    ciCommands: [
      'scripts/e2e-compose-proof.sh bash-3.2 "$RUNNER_TEMP/e2e-compose/bash-3.2"',
      'scripts/e2e-compose-proof.sh build-failure "$RUNNER_TEMP/e2e-compose/build-failure"',
      'scripts/e2e-compose-proof.sh concurrent "$RUNNER_TEMP/e2e-compose/concurrent"',
      'scripts/e2e-compose-proof.sh interrupted "$RUNNER_TEMP/e2e-compose/interrupted"',
      'scripts/e2e-compose-proof.sh full "$RUNNER_TEMP/e2e-compose/full"',
      'scripts/e2e-compose-proof.sh screened "$RUNNER_TEMP/e2e-compose"',
    ],
    local: [],
    inputs: [
      ...productSources,
      migrationFiles,
      "scripts/e2e-compose*.sh",
      "scripts/authentik-checklist*.ts",
      "docker/compose.e2e.yaml",
      "docker/e2e.Dockerfile",
      ".dockerignore",
      failureArtifacts,
    ],
  },
};

const runnerSetup = [
  "npm install --global pnpm@12.26.0",
  "pnpm install --frozen-lockfile",
];

const browserInstalls = [
  "pnpm --filter @resolay/web exec playwright install --with-deps chromium",
  'scripts/install-browsers-without-root.sh "$RUNNER_TEMP/browser-libraries" chromium',
  `pnpm --filter @resolay/web exec playwright install --with-deps chromium \${{ matrix.browser }}`,
  `scripts/install-browsers-without-root.sh "$RUNNER_TEMP/browser-libraries" chromium \${{ matrix.browser }}`,
];

const failureUploadScreening = [
  "if [ -d apps/web/test-results ]; then find apps/web/test-results -name error-context.md -delete; fi",
  "node apps/web/scripts/failure-artifacts.ts --public apps/web/dist apps/web/test-results",
];

const upgradeRegistrySignInKeptInTheJob = [
  "job_config=$RUNNER_TEMP/upgrade-docker-config",
  `shared_config=\${DOCKER_CONFIG:-$HOME/.docker}`,
  "active_context=$(docker context show)",
  'mkdir -m 700 "$job_config"',
  `(umask 077 && printf '{"auths":{"registry.invalid":{}}}\\n' > "$job_config/config.json")`,
  "for kept in cli-plugins contexts; do",
  'if [ -e "$shared_config/$kept" ]; then',
  'ln -s "$shared_config/$kept" "$job_config/$kept"',
  `if [ -z "\${DOCKER_HOST:-}" ] && [ -z "\${DOCKER_CONTEXT:-}" ] && [ "$active_context" != default ]; then`,
  'echo "DOCKER_CONTEXT=$active_context" >> "$GITHUB_ENV"',
  'echo "DOCKER_CONFIG=$job_config"',
  'echo "UPGRADE_DOCKER_CONFIG=$job_config"',
  '} >> "$GITHUB_ENV"',
  "config=$UPGRADE_DOCKER_CONFIG/config.json",
  `if grep --quiet --extended-regexp '"(credsStore|credHelpers)"' "$config" || ! grep --quiet '"ghcr.io"' "$config"; then`,
  'echo "::error::docker login did not store the ghcr.io sign-in in $config. A credential helper would hold it outside this job."',
  "exit 1",
  'docker --config "$UPGRADE_DOCKER_CONFIG" logout ghcr.io || true',
];

const runnerImageCleanup = [
  'docker image rm "resolay-upgrade:under-test-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" || true',
];

const shellBlockEnds = ["fi", "done", "{"];

const documentationDeploy = [
  "pnpm exec wrangler deploy --dry-run --config docs/wrangler.jsonc",
  "bash scripts/deploy-docs.sh",
];

export const ciCommandsPreflightLeavesToCi: readonly string[] = [
  ...runnerSetup,
  ...browserInstalls,
  ...failureUploadScreening,
  ...upgradeRegistrySignInKeptInTheJob,
  ...runnerImageCleanup,
  ...shellBlockEnds,
  ...documentationDeploy,
];

export type Project =
  | "scripts"
  | "@resolay/server"
  | "@resolay/web"
  | "@resolay/schema"
  | "@resolay/sdk"
  | "@resolay/mcp";

export type TestRule = {
  projects: Project[];
  related?: true;
  pinned?: string[];
};

export type Area = {
  paths: string[];
  except?: string[];
  checks: CheckId[];
  tests?: TestRule;
};

const generatedFiles: CheckId[] = [
  "migrations",
  "openapi",
  "mcp-tools",
  "api-check",
];
const browserChecks: CheckId[] = ["e2e", "captures", "e2e-browsers"];
const ciOnlyChecks: CheckId[] = [
  "image",
  "compose-smoke",
  "agent-e2e",
  "agent-outage",
  "e2e-compose",
];
const markdownLinks = "scripts/markdown-links.test.ts";

export const crossCutting: Area[] = [
  {
    paths: [
      "**/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "**/tsconfig*.json",
      "biome.json",
      "**/vitest.config.ts",
      ".nvmrc",
      "test/**",
      "**/test/*.setup.ts",
      "**/test/*.global.ts",
      "apps/server/test/database*.ts",
      "apps/server/test/connection-*.ts",
      "apps/web/playwright.config.ts",
    ],
    except: ["**/*.test.ts"],
    checks: [],
  },
  { paths: ["apps/web/e2e/**"], except: ["**/*.spec.ts"], checks: [] },
];

export const everyPath: Area[] = [
  { paths: ["**"], checks: ["lint"] },
  {
    paths: [
      "**/*.ts",
      "**/*.tsx",
      "**/*.mts",
      "**/*.cts",
      "**/*.json",
      "**/*.jsonc",
    ],
    checks: ["typecheck"],
  },
];

export const areas: Area[] = [
  {
    paths: ["apps/server/src/**"],
    checks: [...generatedFiles, "tests", ...browserChecks],
    tests: {
      projects: ["@resolay/server", "scripts"],
      related: true,
      pinned: [
        "apps/server/test/server-cli.test.ts",
        "apps/server/test/startup-connection.test.ts",
      ],
    },
  },
  {
    paths: ["apps/server/drizzle/**"],
    checks: ["migrations", "tests"],
    tests: { projects: ["@resolay/server"] },
  },
  {
    paths: ["apps/server/drizzle.config.ts"],
    checks: ["migrations", "tests"],
    tests: {
      projects: ["@resolay/server"],
      pinned: ["scripts/preflight.test.ts"],
    },
  },
  {
    paths: ["apps/server/test/**/*.test.ts"],
    checks: ["tests"],
    tests: { projects: ["@resolay/server"], related: true },
  },
  {
    paths: ["apps/server/test/golden/**"],
    checks: ["tests"],
    tests: { projects: ["@resolay/server"] },
  },
  {
    paths: ["apps/server/test/*.ts"],
    except: ["**/*.test.ts"],
    checks: ["tests", ...browserChecks],
    tests: { projects: ["@resolay/server"], related: true },
  },
  {
    paths: ["apps/web/src/**", "apps/web/scripts/**"],
    checks: ["tests", ...browserChecks],
    tests: { projects: ["@resolay/web"], related: true },
  },
  { paths: ["apps/web/e2e/**"], checks: browserChecks },
  {
    paths: [
      "apps/web/public/**",
      "apps/web/index.html",
      "apps/web/vite.config.ts",
    ],
    checks: ["tests", ...browserChecks],
    tests: { projects: ["@resolay/web"] },
  },
  {
    paths: ["packages/schema/**"],
    checks: [...generatedFiles, "tests", ...browserChecks],
    tests: {
      projects: [
        "@resolay/schema",
        "@resolay/sdk",
        "@resolay/mcp",
        "@resolay/server",
        "@resolay/web",
      ],
      related: true,
    },
  },
  {
    paths: ["packages/sdk/**"],
    checks: [...generatedFiles, "tests", ...browserChecks],
    tests: {
      projects: [
        "@resolay/sdk",
        "@resolay/mcp",
        "@resolay/server",
        "@resolay/web",
      ],
      related: true,
    },
  },
  {
    paths: ["packages/mcp/**"],
    checks: [...generatedFiles, "tests", ...browserChecks],
    tests: {
      projects: ["@resolay/mcp", "@resolay/server"],
      related: true,
      pinned: ["scripts/api-check.test.ts"],
    },
  },
  {
    paths: ["packages/cli/**"],
    checks: ["tests", ...browserChecks],
    tests: {
      projects: ["@resolay/server"],
      related: true,
      pinned: [
        "apps/server/test/resolay-cli.test.ts",
        "apps/server/test/mcp-http.test.ts",
      ],
    },
  },
  {
    paths: ["scripts/**/*.ts"],
    checks: ["tests"],
    tests: { projects: ["scripts"], related: true },
  },
  {
    paths: ["scripts/**/*.sh"],
    checks: ["tests", ...ciOnlyChecks],
    tests: { projects: ["scripts"] },
  },
  {
    paths: ["formal/**"],
    checks: ["tests"],
    tests: { projects: ["scripts"] },
  },
  {
    paths: ["**/*.md"],
    checks: ["docs", "tests"],
    tests: { projects: [], pinned: [markdownLinks] },
  },
  {
    paths: ["docs/install/configuration.md"],
    checks: ["tests"],
    tests: {
      projects: [],
      pinned: ["apps/server/test/configuration-docs.test.ts"],
    },
  },
  {
    paths: ["docs/verifying-images.md"],
    checks: ["tests"],
    tests: { projects: [], pinned: ["scripts/verifying-images.test.ts"] },
  },
  {
    paths: ["TESTING.md"],
    checks: ["tests"],
    tests: {
      projects: [],
      pinned: [
        "scripts/authentik-checklist-config.test.ts",
        "scripts/e2e-compose.test.ts",
      ],
    },
  },
  {
    paths: ["docs/**"],
    except: ["**/*.md"],
    checks: ["docs", "tests"],
    tests: {
      projects: ["scripts"],
      related: true,
      pinned: [markdownLinks, "scripts/docs-deploy.test.ts"],
    },
  },
  {
    paths: [".github/workflows/**", "docker/**", ".dockerignore"],
    checks: ["tests", ...ciOnlyChecks],
    tests: { projects: ["scripts"] },
  },
  { paths: ["LICENSE"], checks: [] },
];

const compiledGlobs = new Map<string, RegExp>();

export function globPattern(glob: string): RegExp {
  const compiled = compiledGlobs.get(glob);
  if (compiled !== undefined) return compiled;
  let source = "";
  for (let index = 0; index < glob.length; index++) {
    const character = glob[index];
    if (character === "*" && glob[index + 1] === "*") {
      const directories = glob[index + 2] === "/";
      source += directories ? "(?:.*/)?" : ".*";
      index += directories ? 2 : 1;
    } else if (character === "*") {
      source += "[^/]*";
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character?.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const pattern = new RegExp(`^${source}$`, "s");
  compiledGlobs.set(glob, pattern);
  return pattern;
}

function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => globPattern(glob).test(path));
}

export function inArea(path: string, area: Area): boolean {
  return matchesAny(path, area.paths) && !matchesAny(path, area.except ?? []);
}

export function isCrossCutting(path: string): boolean {
  return crossCutting.some((area) => inArea(path, area));
}

export function matchesWorkflowPaths(
  path: string,
  globs: readonly string[],
): boolean {
  let matched = false;
  for (const glob of globs) {
    if (glob.startsWith("!")) {
      if (globPattern(glob.slice(1)).test(path)) matched = false;
    } else if (globPattern(glob).test(path)) {
      matched = true;
    }
  }
  return matched;
}

export const formalWorkflow = ".github/workflows/formal.yml";

export function formalPullRequestPaths(root: string): string[] {
  const workflow = parse(readFileSync(join(root, formalWorkflow), "utf8"));
  const paths = workflow?.on?.pull_request?.paths;
  if (
    !Array.isArray(paths) ||
    !paths.every((path) => typeof path === "string")
  ) {
    throw new Error(`${formalWorkflow} has no on.pull_request.paths list`);
  }
  return paths;
}

export type FormalPaths = readonly string[] | { unreadable: string };

export function readFormalPaths(root: string): FormalPaths {
  try {
    return formalPullRequestPaths(root);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return {
      unreadable: `every path selects formal, because ${formalWorkflow} could not be read: ${cause}`,
    };
  }
}

export type ChangeKind = "added" | "modified" | "deleted" | "renamed";

export type Change = { path: string; kind: ChangeKind };

export type TestScope = {
  projects: Project[];
  related: string[];
};

export type Plan = {
  checks: Map<CheckId, string[]>;
  everything: string[];
  tests: TestScope;
  e2eSpecs: string[] | undefined;
};

const narrowable = /\.(?:ts|tsx)$/;
const specThatPnpmE2eRuns =
  /^apps\/web\/e2e\/(?!.*captures\.spec\.ts$).+\.spec\.ts$/;

export function plan(
  changes: readonly Change[],
  formalPaths: FormalPaths,
): Plan {
  const selected = new Map<CheckId, Set<string>>();
  const select = (id: CheckId, why: string) => {
    const paths = selected.get(id) ?? new Set<string>();
    paths.add(why);
    selected.set(id, paths);
  };
  const everything: string[] = [];
  const projects = new Set<Project>();
  const related = new Set<string>();
  const somethingDeleted = changes.some(({ kind }) => kind === "deleted");
  if ("unreadable" in formalPaths && changes.length > 0) {
    select("formal", formalPaths.unreadable);
  }

  for (const { path, kind } of changes) {
    const matched = areas.filter((area) => inArea(path, area));
    if (isCrossCutting(path) || matched.length === 0) {
      everything.push(path);
      for (const id of checkOrder) select(id, path);
    }
    for (const id of checkOrder) {
      if (matchesAny(path, checks[id].inputs)) select(id, path);
    }
    const everyPathMatched = everyPath.filter((area) => inArea(path, area));
    for (const area of [...everyPathMatched, ...matched]) {
      for (const id of area.checks) select(id, path);
      const rule = area.tests;
      if (rule === undefined) continue;
      for (const pinned of rule.pinned ?? []) related.add(pinned);
      const editedSource =
        rule.related &&
        narrowable.test(path) &&
        (kind === "modified" || (kind === "added" && !somethingDeleted));
      if (editedSource) related.add(path);
      else for (const project of rule.projects) projects.add(project);
    }
    if (
      "unreadable" in formalPaths ||
      matchesWorkflowPaths(path, formalPaths)
    ) {
      select("formal", path);
    }
  }

  for (const id of checkOrder) {
    const needs = checks[id].needs;
    const why = selected.get(id);
    if (needs !== undefined && why !== undefined) {
      for (const path of why) select(needs.check, path);
    }
  }

  const e2eWhy = [...(selected.get("e2e") ?? [])];
  const e2eSpecs =
    everything.length === 0 &&
    e2eWhy.length > 0 &&
    e2eWhy.every((path) => specThatPnpmE2eRuns.test(path)) &&
    changes.every(
      (change) =>
        !e2eWhy.includes(change.path) ||
        change.kind === "added" ||
        change.kind === "modified",
    )
      ? e2eWhy.map((path) => path.slice("apps/web/".length))
      : undefined;

  return {
    checks: new Map(
      checkOrder.flatMap((id) => {
        const why = selected.get(id);
        return why === undefined ? [] : [[id, [...why]] as const];
      }),
    ),
    everything,
    tests: {
      projects: [...projects].sort(),
      related: [...related].sort(),
    },
    e2eSpecs,
  };
}

export function planForUnknownChange(reason: string): Plan {
  return {
    checks: new Map(checkOrder.map((id) => [id, [reason]])),
    everything: [reason],
    tests: { projects: [], related: [] },
    e2eSpecs: undefined,
  };
}
