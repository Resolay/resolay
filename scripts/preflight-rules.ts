import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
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

export const playwrightTest = [
  ...pnpmIn("@resolay/web"),
  "exec",
  "playwright",
  "test",
];

export const browserRun = (browser: string) => [
  ...playwrightTest,
  `--project=${browser}`,
];

const productSources = ["apps/server/src/**", "apps/web/**", "packages/**"];
const migrationFiles = "apps/server/drizzle/**";
const browserSetup = "scripts/install-browsers-without-root.sh";
const failureArtifacts = "apps/web/scripts/failure-artifacts.ts";
const ciScopeDecision = [
  "scripts/ci-scope.ts",
  "scripts/preflight.ts",
  "scripts/preflight-rules.ts",
  "scripts/api-check.ts",
  ".github/workflows/ci.yml",
];
const agentRuns = [
  ...productSources,
  migrationFiles,
  ...ciScopeDecision,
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
    ciCommands: ["node scripts/ci-scope.ts run tests"],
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
    ciCommands: ["node scripts/ci-scope.ts run e2e"],
    local: [["pnpm", "e2e"]],
    inputs: [
      migrationFiles,
      browserSetup,
      failureArtifacts,
      "scripts/authentik-checklist*.ts",
      ...ciScopeDecision,
    ],
    needs: builtApp,
  },
  captures: {
    cost: "heavy",
    ciCommands: ["node scripts/ci-scope.ts run captures"],
    local: [[...pnpmIn("@resolay/web"), "captures"]],
    inputs: [migrationFiles, browserSetup, ...ciScopeDecision],
    needs: builtApp,
  },
  "e2e-browsers": {
    cost: "heavy",
    ciCommands: ["node scripts/ci-scope.ts run e2e-browsers"],
    local: [browserRun("firefox"), browserRun("webkit")],
    inputs: [
      migrationFiles,
      browserSetup,
      failureArtifacts,
      ...ciScopeDecision,
    ],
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
      ...ciScopeDecision,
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
      ...ciScopeDecision,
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

const ciScope = ["check", "e2e", "e2e-browsers", "image"].flatMap((job) => [
  `node scripts/ci-scope.ts decide ${job}`,
  `node scripts/ci-scope.ts report ${job}`,
]);

export const ciCommandsPreflightLeavesToCi: readonly string[] = [
  ...ciScope,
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
];
const markdownLinks = "scripts/markdown-links.test.ts";
const testsThatReadWebSourcesAsText = ["apps/web/scripts/team-labels.test.ts"];
const testsOfTheSpecTable = "scripts/ci-scope.test.ts";

const webSources = (...names: string[]) =>
  names.map((name) => `apps/web/src/${name}`);
const specFiles = (...names: string[]) =>
  names.map((name) => `apps/web/e2e/${name}.spec.ts`);

type WebScreen = { sources: string[]; specs: string[] };

export const webScreens: Record<string, WebScreen> = {
  activity: {
    sources: webSources("screens/activity.tsx", "activity.ts"),
    specs: specFiles("activity"),
  },
  agents: {
    sources: webSources("screens/agents.tsx"),
    specs: specFiles("agents", "settings", "webhooks"),
  },
  "api-keys": {
    sources: webSources("screens/api-keys.tsx", "personal-api-keys.ts"),
    specs: specFiles("personal-api-keys", "settings"),
  },
  "audit-log": {
    sources: webSources("screens/audit-log.tsx"),
    specs: specFiles("audit-log", "settings"),
  },
  "email-unsubscribe": {
    sources: webSources("screens/email-unsubscribe.tsx"),
    specs: specFiles("email"),
  },
  inbox: {
    sources: webSources("screens/inbox.tsx"),
    specs: specFiles(
      "inbox",
      "compose-and-commands",
      "first-run",
      "offline",
      "shell",
      "task-detail",
      "two-factor",
    ),
  },
  invite: {
    sources: webSources("screens/invite.tsx"),
    specs: specFiles("login-methods", "members", "relay"),
  },
  members: {
    sources: webSources("screens/members.tsx", "members.ts"),
    specs: specFiles(
      "members",
      "settings",
      "two-factor",
      "authentik-checklist",
    ),
  },
  notifications: {
    sources: webSources(
      "screens/notifications.tsx",
      "screens/chat-channels.tsx",
    ),
    specs: specFiles(
      "chat-channels",
      "email",
      "inbox",
      "push",
      "settings",
      "shell",
    ),
  },
  "oauth-clients": {
    sources: webSources(
      "screens/oauth-clients.tsx",
      "screens/oauth-client-approval.tsx",
      "screens/oauth-client-details.tsx",
    ),
    specs: specFiles("oauth-clients", "settings"),
  },
  "oauth-consent": {
    sources: webSources(
      "screens/oauth-consent.tsx",
      "oauth-consent.ts",
      "oauth-access.ts",
    ),
    specs: specFiles(
      "authorized-applications",
      "oauth-clients",
      "oauth-sign-in",
    ),
  },
  outcome: {
    sources: webSources("screens/outcome.tsx"),
    specs: specFiles("project-visibility", "projects", "task-outcome-field"),
  },
  "security-and-access": {
    sources: webSources(
      "screens/security-and-access.tsx",
      "sign-in-methods.ts",
      "oauth-access.ts",
    ),
    specs: specFiles(
      "authorized-applications",
      "first-run",
      "oauth-clients",
      "personal-api-keys",
      "settings",
      "sign-in-methods",
      "two-factor",
      "authentik-checklist",
    ),
  },
  setup: {
    sources: webSources("screens/setup.tsx"),
    specs: specFiles("first-run"),
  },
  "sign-in-link": {
    sources: webSources("screens/sign-in-link.tsx"),
    specs: specFiles("login-methods", "authentik-checklist"),
  },
  task: {
    sources: webSources(
      "screens/task.tsx",
      "screens/task-description.tsx",
      "changes.ts",
      "description-draft.ts",
      "timeline.ts",
    ),
    specs: specFiles(
      "activity",
      "agents",
      "compose-and-commands",
      "first-run",
      "identifiers",
      "inbox",
      "markdown",
      "my-tasks",
      "offline",
      "projects",
      "relay",
      "shell",
      "task-detail",
      "task-outcome-field",
      "task-views",
    ),
  },
  team: {
    sources: webSources("screens/team.tsx"),
    specs: specFiles(
      "accent",
      "compose-and-commands",
      "identifiers",
      "relay",
      "settings",
      "shell",
      "statuses",
      "task-detail",
      "task-key-column",
      "task-outcome-field",
      "task-views",
      "team-create",
      "team-urls",
      "two-factor",
    ),
  },
  "team-settings": {
    sources: webSources(
      "screens/team-settings.tsx",
      "screens/chat-channels.tsx",
    ),
    specs: specFiles(
      "chat-channels",
      "identifiers",
      "relay",
      "settings",
      "statuses",
      "team-create",
      "team-urls",
    ),
  },
  webhooks: {
    sources: webSources("screens/webhooks.tsx"),
    specs: specFiles("webhooks", "settings"),
  },
  "workspace-security": {
    sources: webSources(
      "screens/workspace-security.tsx",
      "identity-providers.ts",
    ),
    specs: specFiles(
      "identity-providers",
      "login-methods",
      "settings",
      "authentik-checklist",
    ),
  },
  "workspace-settings": {
    sources: webSources("screens/workspace-settings.tsx"),
    specs: specFiles("workspace-settings", "settings"),
  },
};

export const specsOfEveryScreen = specFiles(
  "accessibility",
  "acceptance-layout",
  "keyboard-only",
);
export const specOnEveryBrowser = /\/(inbox|push|offline)\.spec\.ts$/;
export const specOfTheCapturesProject = /captures\.spec\.ts$/;
export const webUnitTests = ["apps/web/src/**/*.test.ts"];
export const e2eProjects = ["first run", "workspace", "acceptance"];
const e2eDirectory = "apps/web/e2e";
const specFile = /^apps\/web\/e2e\/.+\.spec\.ts$/s;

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
  { paths: ciScopeDecision, checks: [] },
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
    tests: {
      projects: ["@resolay/web"],
      related: true,
      pinned: [...testsThatReadWebSourcesAsText, testsOfTheSpecTable],
    },
  },
  {
    paths: ["apps/web/e2e/**"],
    checks: ["tests", ...browserChecks],
    tests: { projects: [], pinned: [testsOfTheSpecTable] },
  },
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
      projects: ["@resolay/mcp", "@resolay/schema", "@resolay/server"],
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

export type ProjectTests = { projects: Project[]; pinned: string[] };

export const projectRoots: Record<Project, string> = {
  scripts: "scripts",
  "@resolay/server": "apps/server",
  "@resolay/web": "apps/web",
  "@resolay/schema": "packages/schema",
  "@resolay/sdk": "packages/sdk",
  "@resolay/mcp": "packages/mcp",
};

export function projectOf(testFile: string): Project | undefined {
  return (Object.keys(projectRoots) as Project[]).find((project) =>
    testFile.startsWith(`${projectRoots[project]}/`),
  );
}

const projectOfTheLayoutTests: Project = "scripts";
const testsOfTheLayout = [
  testsOfTheSpecTable,
  "scripts/docs-deploy.test.ts",
  markdownLinks,
  "scripts/preflight.test.ts",
];
const filesTheImageNeverHolds = [
  "apps/web/e2e/**/*.spec.ts",
  "apps/web/src/**/*.test.ts",
  "apps/web/scripts/**/*.test.ts",
  "apps/server/test/**/*.test.ts",
  "packages/*/test/**/*.test.ts",
  "scripts/**/*.test.ts",
];

type SpecSelection = { whole: string[] } | { specs: Map<string, string[]> };

export type Plan = {
  checks: Map<CheckId, string[]>;
  everything: string[];
  tests: TestScope;
  projectTests: ProjectTests;
  specs: SpecSelection;
};

export function specFilesIn(root: string): string[] {
  const directory = join(root, e2eDirectory);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .map((name) => `${e2eDirectory}/${name.split(sep).join("/")}`)
    .filter((path) => specFile.test(path))
    .sort();
}

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

type SpecEffect = "whole suite" | { specs: string[]; changesAScreen: boolean };

function specEffectOf(
  { path, kind }: Change,
  inRepository: ReadonlySet<string>,
): SpecEffect {
  if (kind !== "added" && kind !== "modified") return "whole suite";
  if (matchesAny(path, webUnitTests)) {
    return { specs: [], changesAScreen: false };
  }
  if (specFile.test(path)) {
    return !specOfTheCapturesProject.test(path) && inRepository.has(path)
      ? { specs: [path], changesAScreen: false }
      : "whole suite";
  }
  const screens = Object.values(webScreens).filter(({ sources }) =>
    sources.includes(path),
  );
  const specs = [
    ...new Set([
      ...screens.flatMap((screen) => screen.specs),
      ...specsOfEveryScreen,
    ]),
  ];
  return screens.length > 0 && specs.every((spec) => inRepository.has(spec))
    ? { specs, changesAScreen: true }
    : "whole suite";
}

export type SpecRun = "e2e" | "e2e-browsers";

export function runsIn(id: SpecRun, spec: string): boolean {
  return id === "e2e"
    ? !specOfTheCapturesProject.test(spec)
    : specOnEveryBrowser.test(spec);
}

export function specsOf(id: SpecRun, { specs }: Plan): string[] | "every spec" {
  return "whole" in specs
    ? "every spec"
    : [...specs.specs.keys()].filter((spec) => runsIn(id, spec));
}

export function specsThatRun(
  id: SpecRun,
  inRepository: readonly string[],
): string[] {
  return inRepository.filter((spec) => runsIn(id, spec));
}

export function playwrightFileFilter(spec: string): string {
  const fromWebPackage = spec.slice("apps/web/".length);
  return `(^|/)${fromWebPackage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

const narrowable = /\.(?:ts|tsx)$/;

export function plan(
  changes: readonly Change[],
  formalPaths: FormalPaths,
  specsInRepository: readonly string[] = specFilesIn(repositoryRoot),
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
  const wholeProjects = new Set<Project>();
  const pinnedTests = new Set<string>();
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
    const selectForItsRules = matchesAny(path, filesTheImageNeverHolds)
      ? (id: CheckId) => {
          if (!ciOnlyChecks.includes(id)) select(id, path);
        }
      : (id: CheckId) => select(id, path);
    for (const id of checkOrder) {
      if (matchesAny(path, checks[id].inputs)) selectForItsRules(id);
    }
    const everyPathMatched = everyPath.filter((area) => inArea(path, area));
    for (const area of [...everyPathMatched, ...matched]) {
      for (const id of area.checks) selectForItsRules(id);
      const rule = area.tests;
      if (rule === undefined) continue;
      for (const pinned of rule.pinned ?? []) {
        related.add(pinned);
        pinnedTests.add(pinned);
      }
      for (const project of rule.projects) wholeProjects.add(project);
      const editedSource =
        rule.related &&
        narrowable.test(path) &&
        (kind === "modified" || (kind === "added" && !somethingDeleted));
      if (editedSource) related.add(path);
      else for (const project of rule.projects) projects.add(project);
    }
    if (kind === "deleted" || kind === "renamed") {
      select("tests", path);
      for (const test of testsOfTheLayout) {
        related.add(test);
        pinnedTests.add(test);
      }
    }
    if (
      "unreadable" in formalPaths ||
      matchesWorkflowPaths(path, formalPaths)
    ) {
      select("formal", path);
    }
  }
  if (selected.has("tests")) wholeProjects.add(projectOfTheLayoutTests);

  const selectsABrowserCheck = (path: string) =>
    browserChecks.some((id) => selected.get(id)?.has(path));
  const inRepository = new Set(specsInRepository);
  const wholeSuite: string[] = [];
  const specWhy = new Map<string, string[]>();
  const screenChanges: string[] = [];
  for (const change of changes) {
    if (!selectsABrowserCheck(change.path)) continue;
    const effect = specEffectOf(change, inRepository);
    if (effect === "whole suite") {
      wholeSuite.push(change.path);
      continue;
    }
    if (effect.changesAScreen) screenChanges.push(change.path);
    for (const spec of effect.specs) {
      specWhy.set(spec, [...(specWhy.get(spec) ?? []), change.path]);
    }
  }
  const specs: SpecSelection =
    wholeSuite.length > 0 ? { whole: wholeSuite } : { specs: specWhy };
  if ("specs" in specs) {
    const whyOf = (id: SpecRun) =>
      new Set(
        [...specWhy].flatMap(([spec, why]) => (runsIn(id, spec) ? why : [])),
      );
    const narrowed: [CheckId, Set<string>][] = [
      ["e2e", whyOf("e2e")],
      ["captures", new Set(screenChanges)],
      ["e2e-browsers", whyOf("e2e-browsers")],
    ];
    for (const [id, why] of narrowed) {
      if (why.size === 0) selected.delete(id);
      else if (selected.has(id)) selected.set(id, why);
    }
  }

  for (const id of checkOrder) {
    const needs = checks[id].needs;
    const why = selected.get(id);
    if (needs !== undefined && why !== undefined) {
      for (const path of why) select(needs.check, path);
    }
  }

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
    projectTests: {
      projects: [...wholeProjects].sort(),
      pinned: [...pinnedTests].sort(),
    },
    specs,
  };
}

export function planForUnknownChange(reason: string): Plan {
  return {
    checks: new Map(checkOrder.map((id) => [id, [reason]])),
    everything: [reason],
    tests: { projects: [], related: [] },
    projectTests: { projects: [], pinned: [] },
    specs: { whole: [reason] },
  };
}
