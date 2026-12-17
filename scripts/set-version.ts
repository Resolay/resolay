import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const zeroMajorVersion = /^0\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function workspaceManifests(root: string): string[] {
  const workspace = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  const packageList =
    /^packages:[ \t]*\r?\n((?:(?:[ \t].*|[ \t]*|#.*)\r?\n)*)/m.exec(
      workspace,
    )?.[1] ?? "";
  const globs = [
    ...packageList.matchAll(/^[ \t]+-[ \t]*["']?([^"'\s#]+)/gm),
  ].flatMap(([, glob]) => (glob ? [`${glob}/package.json`] : []));
  if (globs.length === 0) {
    throw new Error(`${join(root, "pnpm-workspace.yaml")} lists no packages`);
  }
  return globSync(globs, { cwd: root }).sort();
}

function setVersion(root: string, version: string): void {
  for (const manifest of ["package.json", ...workspaceManifests(root)]) {
    const path = join(root, manifest);
    const contents = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      `${JSON.stringify({ ...contents, version }, null, 2)}\n`,
    );
  }
}

function main([version, ...extra]: string[]): void {
  if (version && extra.length === 0 && zeroMajorVersion.test(version)) {
    setVersion(process.cwd(), version);
    return;
  }
  process.stderr.write(
    "Usage: node scripts/set-version.ts 0.Y.Z, such as 0.2.0. Versions 1.0.0 and later wait until version 1 is announced.\n",
  );
  process.exitCode = 2;
}

if (import.meta.main) main(process.argv.slice(2));
