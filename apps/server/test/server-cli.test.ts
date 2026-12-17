import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const { version: releaseVersion } = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
) as { version: string };

function resolayServer(args: string[], env: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    [
      "--conditions=@resolay/source",
      fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
      ...args,
    ],
    { encoding: "utf8", env },
  );
}

describe("resolay-server", { timeout: 20_000 }, () => {
  test("version prints the release version and nothing else", () => {
    const ran = resolayServer(["version"]);

    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
    expect(ran.stdout).toBe(`${releaseVersion}\n`);
  });

  test("the usage lists the version command", () => {
    const ran = resolayServer([]);

    expect(ran.status).toBe(2);
    expect(ran.stderr).toContain("resolay-server version\n");
  });

  test("serve names the release version on its first line, even when it refuses its configuration", () => {
    const ran = resolayServer(["serve"]);

    expect(ran.status).not.toBe(0);
    expect(ran.stdout.split("\n")[0]).toBe(`Resolay ${releaseVersion}`);
  });
});
