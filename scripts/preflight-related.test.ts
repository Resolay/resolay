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
import { commandsFor } from "./preflight.ts";
import {
  type Change,
  formalPullRequestPaths,
  narrowServerTests,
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
    "apps/server/src/http/app.ts": `
import { caller } from "./caller.ts";
import { registerViews } from "./routes/views.ts";
export { caller, registerViews };
`,
    "apps/server/src/http/caller.ts": `export const caller = () => {};`,
    "apps/server/src/http/routes/views.ts": `
import { getViewRoute } from "@resolay/schema";
import { readView } from "../../db/views.ts";
export { getViewRoute, readView };
`,
    "apps/server/src/db/views.ts": `export const readView = () => 1;`,
    "apps/server/test/client.ts": `import "../src/http/app.ts"; export const send = () => {};`,
    "apps/server/test/views.test.ts": `
import { send } from "./client.ts";
send("/api/v1/views/42");
`,
    "apps/server/test/other.test.ts": `
import { send } from "./client.ts";
send("/api/v1/other");
`,
  });

  expect(
    narrowServerTests(dir, new Set(["apps/server/src/db/views.ts"])),
  ).toEqual(["apps/server/test/views.test.ts"]);
  expect(
    narrowServerTests(dir, new Set(["apps/server/src/http/caller.ts"])),
  ).toBeUndefined();
});
