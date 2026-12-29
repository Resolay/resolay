import { globSync, readFileSync, statSync } from "node:fs";
import { posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { expect, test } from "vitest";
import { matchesWorkflowPaths } from "./preflight-rules.ts";

const root = new URL("..", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
const clean = (path: string) => posix.resolve("/", path).slice(1);
const copy = /^[ \t]*COPY[ \t]+((?:--\S+[ \t]+)*)(.+)$/gim;
const trivia = /^[ \t]*#[^\n]*\n|\\\r?\n/gm;
const e2eIgnorefile = "docker/e2e.Dockerfile.dockerignore";

function ignorePatterns(ignorefile: string) {
  return read(ignorefile)
    .split("\n")
    .flatMap((line) => {
      if (line.startsWith("#")) return [];
      const rule = line.trim();
      const negation = rule.startsWith("!") ? "!" : "";
      const path = clean(rule.slice(negation.length).trim());
      return path ? [`${negation}${path}`, `${negation}${path}/**`] : [];
    });
}

test.for([
  ["docker/e2e.Dockerfile", e2eIgnorefile],
  ["docker/Dockerfile", ".dockerignore"],
] as const)("%s can copy its sources with %s", ([dockerfile, ignorefile]) => {
  const patterns = ignorePatterns(ignorefile);
  const instructions = read(dockerfile).replace(trivia, "");
  for (const [, flags = "", args = ""] of instructions.matchAll(copy)) {
    if (flags.includes("--from=")) continue;
    const paths: string[] =
      args[0] === "[" ? JSON.parse(args) : args.trim().split(/\s+/);
    for (const source of paths.slice(0, -1)) {
      const path = clean(source);
      if (!path) continue;
      const included = globSync(path, { cwd: root }).some(
        (candidate) => !matchesWorkflowPaths(candidate, patterns),
      );
      expect(included, source).toBe(true);
    }
  }
});

test("the e2e image includes relative imports that leave apps/web", () => {
  const patterns = ignorePatterns(e2eIgnorefile);
  const sources = globSync("apps/web/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", {
    cwd: root,
    exclude: ["**/node_modules", "**/dist"],
  });
  const directory = fileURLToPath(root);
  const missing: string[] = [];
  for (const file of sources) {
    const source = file.split(sep).join("/");
    if (matchesWorkflowPaths(source, patterns)) continue;
    const { importedFiles } = ts.preProcessFile(read(source), true, true);
    for (const { fileName } of importedFiles) {
      if (!/^\.\.?\//.test(fileName)) continue;
      const path = posix.join(posix.dirname(source), fileName);
      if (path.startsWith("apps/web/")) continue;
      const resolved = ts.resolveModuleName(
        fileName,
        fileURLToPath(new URL(source, root)),
        { moduleResolution: ts.ModuleResolutionKind.Bundler },
        ts.sys,
      ).resolvedModule?.resolvedFileName;
      const target = resolved
        ? relative(directory, resolved).split(sep).join("/")
        : path;
      const exists = statSync(new URL(target, root), {
        throwIfNoEntry: false,
      })?.isFile();
      if (!exists || matchesWorkflowPaths(target, patterns))
        missing.push(`${source} imports ${target}`);
    }
  }
  expect(missing, e2eIgnorefile).toEqual([]);
});
