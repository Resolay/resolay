import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { workspaceManifests } from "./set-version.ts";

const repository = fileURLToPath(new URL("..", import.meta.url));
const setVersionScript = fileURLToPath(
  new URL("set-version.ts", import.meta.url),
);

function versionIn(root: string, manifest: string): unknown {
  return JSON.parse(readFileSync(join(root, manifest), "utf8")).version;
}

test("every workspace package carries the root package's version", () => {
  const rootVersion = versionIn(repository, "package.json");
  const manifests = workspaceManifests(repository);
  expect(
    Object.fromEntries(
      manifests.map((manifest) => [manifest, versionIn(repository, manifest)]),
    ),
  ).toEqual(
    Object.fromEntries(manifests.map((manifest) => [manifest, rootVersion])),
  );
});

function workspaceAt(version: string): Record<string, string> {
  return {
    "pnpm-workspace.yaml": `packages:
  - apps/*

  # shared libraries
  - "packages/*" # published to npm later

allowBuilds:
  esbuild: true
`,
    "package.json": `{
  "name": "resolay",
  "version": "${version}",
  "private": true,
  "engines": {
    "node": ">=26"
  }
}
`,
    "apps/server/package.json": `{
  "name": "@resolay/server",
  "version": "${version}",
  "bin": {
    "resolay-server": "dist/cli/main.js"
  },
  "files": [
    "dist",
    "drizzle"
  ]
}
`,
    "packages/cli/package.json": `{
  "name": "@resolay/cli",
  "version": "${version}"
}
`,
    "prototypes/sketch/package.json": `{
  "name": "sketch",
  "version": "0.0.0"
}
`,
  };
}

function temporaryCopyOf(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "resolay-set-version-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function filesIn(root: string, paths: string[]): Record<string, string> {
  return Object.fromEntries(
    paths.map((path) => [path, readFileSync(join(root, path), "utf8")]),
  );
}

function setVersion(root: string, args: string[]) {
  return spawnSync(process.execPath, [setVersionScript, ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

test("set-version writes the version into the root and every workspace package and leaves everything else as it was", () => {
  const before = workspaceAt("0.1.0");
  const root = temporaryCopyOf(before);

  const ran = setVersion(root, ["0.2.0"]);

  expect(ran.stderr).toBe("");
  expect(ran.status).toBe(0);
  expect(filesIn(root, Object.keys(before))).toEqual(workspaceAt("0.2.0"));
});

test.each([
  [[]],
  [[""]],
  [["0.2"]],
  [["v0.2.0"]],
  [["0.2.0-rc.1"]],
  [["0.2.x"]],
  [["0.02.0"]],
  [["1.0.0"]],
  [["0.2.0", "0.3.0"]],
])(
  "set-version refuses the arguments %j with exit code 2 and changes nothing",
  (args) => {
    const before = workspaceAt("0.1.0");
    const root = temporaryCopyOf(before);

    const ran = setVersion(root, args);

    expect(ran.status).toBe(2);
    expect(ran.stderr).not.toBe("");
    expect(filesIn(root, Object.keys(before))).toEqual(before);
  },
);
