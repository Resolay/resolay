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
] as const;

export type CheckId = (typeof checkOrder)[number];

export type Cost = "fast" | "heavy" | "ci-only";

export type Check = {
  cost: Cost;
  ciCommands: string[];
  local: string[][];
  needs?: { check: CheckId; because: string };
};

export const vitestOptions = ["--maxWorkers=3"];

const builtApp = {
  check: "build",
  because: "the browser tests serve the built app",
} as const;

const browserRun = (browser: string) => [
  "pnpm",
  "--filter",
  "@resolay/web",
  "exec",
  "playwright",
  "test",
  "--project",
  browser,
];

export const checks: Record<CheckId, Check> = {
  lint: {
    cost: "fast",
    ciCommands: ["pnpm lint"],
    local: [["pnpm", "lint"]],
  },
  typecheck: {
    cost: "fast",
    ciCommands: ["pnpm typecheck"],
    local: [["pnpm", "typecheck"]],
  },
  migrations: {
    cost: "fast",
    ciCommands: ["pnpm --filter @resolay/server db:generate"],
    local: [],
    needs: {
      check: "typecheck",
      because: "it builds the packages' dist that drizzle-kit imports",
    },
  },
  openapi: {
    cost: "fast",
    ciCommands: ["pnpm --filter @resolay/schema openapi"],
    local: [["pnpm", "--filter", "@resolay/schema", "openapi"]],
  },
  "mcp-tools": {
    cost: "fast",
    ciCommands: ["pnpm --filter @resolay/mcp tools"],
    local: [["pnpm", "--filter", "@resolay/mcp", "tools"]],
  },
  "api-check": {
    cost: "fast",
    ciCommands: ["pnpm api:check"],
    local: [["pnpm", "api:check"]],
  },
  tests: {
    cost: "fast",
    ciCommands: ["pnpm test --maxWorkers=3"],
    local: [["pnpm", "test", ...vitestOptions]],
  },
  docs: {
    cost: "fast",
    ciCommands: ["pnpm docs:build"],
    local: [["pnpm", "docs:build"]],
  },
  build: {
    cost: "heavy",
    ciCommands: ["pnpm build"],
    local: [["pnpm", "build"]],
  },
  e2e: {
    cost: "heavy",
    ciCommands: ["pnpm e2e"],
    local: [["pnpm", "e2e"]],
    needs: builtApp,
  },
  captures: {
    cost: "heavy",
    ciCommands: ["pnpm --filter @resolay/web captures"],
    local: [["pnpm", "--filter", "@resolay/web", "captures"]],
    needs: builtApp,
  },
  "e2e-browsers": {
    cost: "heavy",
    ciCommands: [
      `pnpm --filter @resolay/web exec playwright test --project \${{ matrix.browser }}`,
    ],
    local: [browserRun("firefox"), browserRun("webkit")],
    needs: builtApp,
  },
  formal: {
    cost: "heavy",
    ciCommands: ["pnpm formal"],
    local: [["pnpm", "formal"]],
  },
  image: {
    cost: "ci-only",
    local: [],
    ciCommands: [
      "scripts/install-cosign.sh",
      "cosign version",
      "[[ $(docker buildx imagetools inspect node:26-slim --format '{{ .Manifest.Digest }}') =~ ^sha256:[0-9a-f]{64}$ ]]",
      "scripts/image-layout.sh ghcr.io/resolay/resolay:latest resolay:linux-arm64",
      "arm64=(docker run --rm --platform linux/arm64)",
      "job_config=$RUNNER_TEMP/upgrade-docker-config",
      "config=$UPGRADE_DOCKER_CONFIG/config.json",
      "bash scripts/upgrade-test.sh",
      'docker --config "$UPGRADE_DOCKER_CONFIG" logout ghcr.io || true',
      'docker image rm "resolay-upgrade:under-test-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" || true',
    ],
  },
  "compose-smoke": {
    cost: "ci-only",
    ciCommands: ["scripts/compose-smoke.sh"],
    local: [],
  },
  "agent-e2e": {
    cost: "ci-only",
    ciCommands: ["bash scripts/agent-e2e.sh"],
    local: [],
  },
  "agent-outage": {
    cost: "ci-only",
    ciCommands: ["bash scripts/agent-outage.sh"],
    local: [],
  },
};

export const ciCommandsPreflightLeavesToCi: Record<string, string> = {
  "npm install --global pnpm@12.26.0": "prepares the CI runner",
  "pnpm install --frozen-lockfile": "prepares the CI runner",
  "pnpm --filter @resolay/web exec playwright install --with-deps chromium":
    "installs browsers on the CI runner",
  'scripts/install-browsers-without-root.sh "$RUNNER_TEMP/browser-libraries" chromium':
    "installs browsers on the CI runner",
  "pnpm --filter @resolay/web exec playwright install --with-deps chromium ${{ matrix.browser }}":
    "installs browsers on the CI runner",
  'scripts/install-browsers-without-root.sh "$RUNNER_TEMP/browser-libraries" chromium ${{ matrix.browser }}':
    "installs browsers on the CI runner",
  "if [ -d apps/web/test-results ]; then find apps/web/test-results -name error-context.md -delete; fi":
    "screens failure files before CI uploads them",
  "pnpm exec wrangler deploy --dry-run --config docs/wrangler.jsonc":
    "bundles the documentation deploy; the docs check builds the same site",
  "bash scripts/deploy-docs.sh": "deploys the documentation site",
};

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
];
const markdownLinks = "scripts/markdown-links.test.ts";

export const crossCutting: Area = {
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
  ],
  except: ["**/*.test.ts"],
  checks: [],
};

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
    paths: ["apps/server/drizzle/**", "apps/server/drizzle.config.ts"],
    checks: ["migrations", "tests"],
    tests: { projects: ["@resolay/server"] },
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
      "apps/web/playwright.config.ts",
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
    checks: [...generatedFiles, "tests"],
    tests: { projects: ["@resolay/mcp", "@resolay/server"], related: true },
  },
  {
    paths: ["packages/cli/**"],
    checks: ["tests"],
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
      pinned: ["scripts/authentik-checklist-config.test.ts"],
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
  const pattern = new RegExp(`^${source}$`);
  compiledGlobs.set(glob, pattern);
  return pattern;
}

function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => globPattern(glob).test(path));
}

export function inArea(path: string, area: Area): boolean {
  return matchesAny(path, area.paths) && !matchesAny(path, area.except ?? []);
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
const e2eSpec = /^apps\/web\/e2e\/.+\.spec\.ts$/;
const everyCheckButFormal = checkOrder.filter((id) => id !== "formal");

export function plan(
  changes: readonly Change[],
  formalPaths: readonly string[],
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

  for (const { path, kind } of changes) {
    const matched = areas.filter((area) => inArea(path, area));
    if (inArea(path, crossCutting) || matched.length === 0) {
      everything.push(path);
      for (const id of everyCheckButFormal) select(id, path);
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
        (kind === "added" || kind === "modified");
      if (editedSource) related.add(path);
      else for (const project of rule.projects) projects.add(project);
    }
    if (matchesWorkflowPaths(path, formalPaths)) select("formal", path);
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
    e2eWhy.every((path) => e2eSpec.test(path)) &&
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
