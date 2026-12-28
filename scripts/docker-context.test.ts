import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { expect, test } from "vitest";
import { matchesWorkflowPaths } from "./preflight-rules.ts";

const root = new URL("..", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
const clean = (path: string) => posix.resolve("/", path).slice(1);
const copy = /^[ \t]*COPY[ \t]+((?:--\S+[ \t]+)*)(.+)$/gim;
const trivia = /^[ \t]*#[^\n]*\n|\\\r?\n/gm;

test.for([
  ["docker/e2e.Dockerfile", "docker/e2e.Dockerfile.dockerignore"],
  ["docker/Dockerfile", ".dockerignore"],
] as const)("%s can copy its sources with %s", ([dockerfile, ignorefile]) => {
  const patterns = read(ignorefile)
    .split("\n")
    .flatMap((line) => {
      if (line.startsWith("#")) return [];
      const rule = line.trim();
      const negation = rule.startsWith("!") ? "!" : "";
      const path = clean(rule.slice(negation.length).trim());
      return path ? [`${negation}${path}`, `${negation}${path}/**`] : [];
    });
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
