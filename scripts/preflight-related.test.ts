import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { commandsFor, renderPlan } from "./preflight.ts";
import { narrowE2eSpecs, narrowServerTests } from "./preflight-related.ts";
import {
  type Change,
  formalPullRequestPaths,
  plan,
} from "./preflight-rules.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const formalPaths = formalPullRequestPaths(root);
const modified = (...paths: string[]): Change[] =>
  paths.map((path) => ({ path, kind: "modified" }));

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "resolay-preflight-related-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

test("a focused web screen narrows e2e to the specs opening its routes, including Settings nav links", () => {
  const agents = plan(
    modified("apps/web/src/screens/agents.tsx"),
    formalPaths,
    root,
  );
  expect(agents.e2eSpecs).toContain("e2e/agents.spec.ts");
  expect(agents.e2eSpecs?.length).toBeLessThanOrEqual(8);
  expect(agents.e2eAllReason).toBeUndefined();

  const security = plan(
    modified("apps/web/src/screens/workspace-security.tsx"),
    formalPaths,
    root,
  );
  expect(security.e2eSpecs).toContain("e2e/identity-providers.spec.ts");
  expect(security.e2eSpecs?.length).toBeLessThanOrEqual(8);
});

test("a web file reaching more than eight specs or the shared shell falls back to all with a one-line reason", () => {
  const task = plan(
    modified("apps/web/src/screens/task.tsx"),
    formalPaths,
    root,
  );
  expect(task.e2eSpecs).toBeUndefined();
  expect(task.e2eAllReason).toMatch(/matches \d+ specs \(limit 8\)/);
  const rendered = renderPlan(
    { source: "arguments", changes: modified("apps/web/src/screens/task.tsx") },
    task,
    (p) => existsSync(join(root, p)),
  );
  expect(rendered).toMatch(/^\s+all: matches \d+ specs \(limit 8\)$/m);

  const api = plan(modified("apps/web/src/api.ts"), formalPaths, root);
  expect(api.e2eSpecs).toBeUndefined();
  expect(api.e2eAllReason).toMatch(/shared/);
});

test("web narrowing follows transitive imports and enforces the eight-spec limit", () => {
  const dir = fixture({
    "apps/web/src/main.tsx": `import "./router.tsx";`,
    "apps/web/src/router.tsx": `
import { AlphaScreen } from "./screens/alpha.tsx";
import { BetaScreen } from "./screens/beta.tsx";
const alphaRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/alpha/$id",
  component: AlphaScreen,
});
const betaRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/beta",
  component: BetaScreen,
});
`,
    "apps/web/src/screens/alpha.tsx": `import { helper } from "../ui/helper.ts"; export const AlphaScreen = helper;`,
    "apps/web/src/screens/beta.tsx": `export const BetaScreen = () => null;`,
    "apps/web/src/ui/helper.ts": `export const helper = () => null;`,
    "apps/web/src/ui/unused.ts": `export const unused = 1;`,
    "apps/web/e2e/alpha.spec.ts": `await page.goto(\`/alpha/\${id}\`);`,
    ...Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [
        `apps/web/e2e/beta-${i}.spec.ts`,
        `await page.goto("/beta");`,
      ]),
    ),
  });

  expect(narrowE2eSpecs(dir, ["apps/web/src/ui/helper.ts"])).toEqual({
    specs: ["e2e/alpha.spec.ts"],
  });
  expect(narrowE2eSpecs(dir, ["apps/web/src/screens/beta.tsx"])).toEqual({
    reason: "matches 9 specs (limit 8)",
  });
  expect(narrowE2eSpecs(dir, ["apps/web/src/ui/unused.ts"])).toEqual({
    reason: "no route imports apps/web/src/ui/unused.ts",
  });
});

test("a focused server route narrows @resolay/server tests and excludes @resolay/server from vitest related", () => {
  const selection = plan(
    modified("apps/server/src/http/routes/views.ts"),
    formalPaths,
    root,
  );
  expect(selection.tests.serverTests).toContain(
    "apps/server/test/views.test.ts",
  );
  expect(selection.tests.serverTests).toContain(
    "apps/server/test/server-cli.test.ts",
  );
  expect(selection.tests.serverTests?.length).toBeLessThan(30);

  const commands = commandsFor("tests", selection, (p) =>
    existsSync(join(root, p)),
  );
  expect(commands[0]?.slice(0, 5)).toEqual([
    "pnpm",
    "exec",
    "vitest",
    "run",
    "--project=@resolay/server",
  ]);
  expect(commands[0]).toContain("apps/server/test/views.test.ts");
  expect(commands[1]).toContain("--project=!@resolay/server");
});

test("core server files and schema-combined changes do not narrow server tests, while direct unit tests match", () => {
  expect(
    plan(modified("apps/server/src/http/app.ts"), formalPaths, root).tests
      .serverTests,
  ).toBeUndefined();
  expect(
    plan(modified("apps/server/src/http/caller.ts"), formalPaths, root).tests
      .serverTests,
  ).toBeUndefined();
  expect(
    plan(
      modified(
        "apps/server/src/http/routes/views.ts",
        "packages/schema/src/views.ts",
      ),
      formalPaths,
      root,
    ).tests.serverTests,
  ).toBeUndefined();

  const excerpt = plan(
    modified("apps/server/src/domain/excerpt.ts"),
    formalPaths,
    root,
  );
  expect(excerpt.tests.serverTests).toContain(
    "apps/server/test/excerpts.test.ts",
  );
});

test("server narrowing maps db files through routes to API paths without picking unrelated client.ts tests", () => {
  const dir = fixture({
    "packages/schema/src/widgets.ts": `
export const listWidgetsRoute = createRoute({
  method: "get",
  path: "/api/v1/widgets/{id}",
});
`,
    "apps/server/src/http/app.ts": `
import { caller } from "./caller.ts";
import { registerWidgets } from "./routes/widgets.ts";
export { caller, registerWidgets };
`,
    "apps/server/src/http/caller.ts": `export const caller = () => {};`,
    "apps/server/src/http/routes/widgets.ts": `
import { listWidgetsRoute } from "@resolay/schema";
import { readWidget } from "../../db/widgets.ts";
export { listWidgetsRoute, readWidget };
`,
    "apps/server/src/db/widgets.ts": `export const readWidget = () => 1;`,
    "apps/server/test/client.ts": `import "../src/http/app.ts"; export const send = () => {};`,
    "apps/server/test/widgets.test.ts": `
import { send } from "./client.ts";
send("/api/v1/widgets/42");
`,
    "apps/server/test/other.test.ts": `
import { send } from "./client.ts";
send("/api/v1/other");
`,
  });

  expect(narrowServerTests(dir, ["apps/server/src/db/widgets.ts"])).toEqual([
    "apps/server/test/widgets.test.ts",
  ]);
  expect(
    narrowServerTests(dir, ["apps/server/src/http/caller.ts"]),
  ).toBeUndefined();
});
