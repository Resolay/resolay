import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(join(root, ".github/workflows/docs.yml"), "utf8");

test("the assets-only Worker serves the custom domain and VitePress output", () => {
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
});

test("the deploy job checks release commits before work and gates each deploy step", () => {
  expect(workflow).toContain(
    "    if: (github.event_name == 'push' && github.ref == 'refs/heads/main') || github.event_name == 'release'",
  );
  const deploy = workflow.split("\n  deploy:\n")[1] ?? "";
  expect(deploy).toContain(
    "    steps:\n      - uses: actions/checkout@v7\n        with:\n          persist-credentials: false\n          fetch-depth: 0\n      - name: A release deploys only while its commit is the tip of main\n        id: release-check",
  );
  expect(deploy).toContain("git fetch --no-tags origin main");
  expect(deploy).toContain('"$(git rev-parse FETCH_HEAD)" != "$GITHUB_SHA"');
  expect(deploy).toContain("::notice::");
  const steps = deploy.split("\n      - ").slice(1);
  const releaseCheckIndex = steps.findIndex((step) =>
    step.startsWith(
      "name: A release deploys only while its commit is the tip of main",
    ),
  );
  expect(releaseCheckIndex).toBe(1);
  const deployStepNames = steps
    .slice(releaseCheckIndex + 1)
    .map((step) => step.split("\n")[0]);
  expect(deployStepNames).toEqual([
    "uses: actions/setup-node@v7",
    "run: npm install --global pnpm@12.26.0",
    "run: pnpm install --frozen-lockfile",
    "uses: actions/download-artifact@v7",
    "name: Deploy documentation",
  ]);
  for (const step of steps.slice(releaseCheckIndex + 1)) {
    expect(step).toContain("if: steps.release-check.outputs.deploy == 'true'");
  }
});

test("the build job dry-runs Wrangler without secrets", () => {
  const build = workflow.split("\n  deploy:\n")[0] ?? "";
  expect(build).toContain(
    "pnpm exec wrangler deploy --dry-run --config docs/wrangler.jsonc",
  );
  expect(build).not.toContain("secrets.");
});

function filesUnder(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const file = join(path, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

test("Cloudflare secrets appear only in the deploy step environment", () => {
  const deployStep =
    workflow.split("      - name: Deploy documentation\n")[1] ?? "";
  const expected = [
    `          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}`,
    `          CLOUDFLARE_ACCOUNT_ID: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}`,
  ];
  for (const line of expected) expect(deployStep).toContain(line);
  const references = filesUnder(join(root, ".github")).flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => /secrets\.CLOUDFLARE_(API_TOKEN|ACCOUNT_ID)/.test(line))
      .map((line) => [file, line]),
  );
  expect(references).toEqual(
    expected.map((line) => [join(root, ".github/workflows/docs.yml"), line]),
  );
});
