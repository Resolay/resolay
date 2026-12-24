import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { publicUrl } from "./client.ts";
import { createDatabase } from "./database.ts";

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

const fillerLength = 4 * 1024 * 1024;

const fillStderr = `data:text/javascript,${encodeURIComponent(`
  import { writeSync } from "node:fs";
  const write = process.stderr.write.bind(process.stderr);
  write("x".repeat(${fillerLength}));
  process.stderr.write = (...args) => {
    const written = write(...args);
    writeSync(3, "written");
    return written;
  };
`)}`;

function createAdmin(databaseUrl: string, preload: string[] = []) {
  return spawn(
    process.execPath,
    [
      "--conditions=@resolay/source",
      ...preload,
      fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
      ...["admin", "create", "--handle", "ada", "--password-stdin"],
      ...["--email", "ada@example.com"],
    ],
    {
      stdio: ["pipe", "ignore", "pipe", "pipe"],
      env: {
        DATABASE_URL: databaseUrl,
        RESOLAY_PUBLIC_URL: publicUrl.href,
        RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
      },
    },
  );
}

async function refusingDatabase(): Promise<string> {
  const { pool, url } = await createDatabase();
  await pool.query(
    "ALTER TABLE app_user ADD CONSTRAINT refuse_users CHECK (false) NOT VALID",
  );
  return url;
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

  test("a failed query is explained in full to a reader that reads a full pipe late", async () => {
    const child = createAdmin(await refusingDatabase(), [
      "--import",
      fillStderr,
    ]);
    const closed = once(child, "close");
    child.stdin?.end("correct horse battery staple");

    await once(child.stdio[3] as Readable, "data");
    const stderr = await text(child.stderr as Readable);
    const [status] = await closed;

    const explanation = stderr.slice(fillerLength);
    expect(explanation).toMatch(/^Failed query: insert into "app_user" /);
    expect(explanation).toContain("\ncode: 23514\nconstraint: refuse_users\n");
    expect(explanation.endsWith("\n")).toBe(true);
    expect(status).toBe(1);
  });

  test.each([
    {
      failure: "a failed query",
      password: "correct horse battery staple",
      exit: 1,
    },
    { failure: "a usage error", password: "short", exit: 2 },
  ])(
    "$failure keeps exit status $exit when the reader has closed stderr",
    async ({ password, exit }) => {
      const child = createAdmin(await refusingDatabase());
      const exited = once(child, "exit");
      child.stderr?.destroy();
      await once(child.stderr as Readable, "close");
      child.stdin?.end(password);

      expect(await exited).toEqual([exit, null]);
    },
  );
});
