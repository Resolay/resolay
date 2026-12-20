import { spawnSync } from "node:child_process";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import type pg from "pg";
import { describe, expect, inject, onTestFinished, test, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import {
  connectWithRetry,
  type DatabaseConnectRetry,
} from "../src/db/startup-connection.ts";
import { createTestPool } from "./database.ts";

const credentials = ["startup-user", "s3cret-pa55word", "application_name"];
const refusingUrl =
  "postgres://startup-user:s3cret-pa55word@127.0.0.1:1/resolay?application_name=probe";
const requiredEnvironment = {
  DATABASE_URL: "postgres://resolay@db.example.test:5432/resolay",
  RESOLAY_PUBLIC_URL: "https://resolay.example.test",
  RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
};

function expectNoCredentials(output: string) {
  for (const credential of credentials) {
    expect(output).not.toContain(credential);
  }
}

const quickRetry = (attempts: number): DatabaseConnectRetry => ({
  attempts,
  waitSeconds: 0,
});

function poolFor(url: string, options: pg.PoolConfig = {}): pg.Pool {
  return createTestPool(url, { max: 1, ...options });
}

function countingConnects(connect: (call: number) => Promise<pg.PoolClient>) {
  const connector = {
    calls: 0,
    connect: () => connect(++connector.calls),
  };
  return connector;
}

function capturedStderr(): () => string[] {
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => write.mockRestore());
  return () =>
    write.mock.calls.map(([chunk]) => String(chunk).replace(/\n$/, ""));
}

function failingWith(error: Error) {
  return countingConnects(() => Promise.reject(error));
}

function errorWithCode(code: string, message = `failed with ${code}`) {
  return Object.assign(new Error(message), { code });
}

describe("connecting to the database at startup", () => {
  test("startup connects once the database stops refusing connections", async () => {
    const url = inject("postgresAdminUrl");
    const { port } = new URL(url);
    const refusing = poolFor(refusingUrl);
    const database = poolFor(url);
    const lines = capturedStderr();
    const connector = countingConnects((call) =>
      call <= 3 ? refusing.connect() : database.connect(),
    );

    await connectWithRetry(connector, url, quickRetry(5));

    expect(connector.calls).toBe(4);
    expect(lines()).toEqual(
      [1, 2, 3].map(
        (attempt) =>
          `Database localhost:${port}/postgres not reachable (attempt ${attempt} of 5): ECONNREFUSED, retrying in 0s`,
      ),
    );
  });

  test("a wrong password ends startup at the first attempt", async () => {
    const wrongPassword = new URL(inject("postgresAdminUrl"));
    wrongPassword.password = "not-the-password";
    const pool = poolFor(wrongPassword.toString());
    const lines = capturedStderr();
    const connector = countingConnects(() => pool.connect());

    await expect(
      connectWithRetry(connector, wrongPassword.toString(), quickRetry(5)),
    ).rejects.toMatchObject({ code: "28P01" });
    expect(connector.calls).toBe(1);
    expect(lines()).toEqual([]);
  });

  test.each([1, 4])(
    "startup gives up after exactly %i attempts when configured so",
    async (attempts) => {
      const refusing = poolFor(refusingUrl);
      const lines = capturedStderr();
      const connector = countingConnects(() => refusing.connect());

      await expect(
        connectWithRetry(connector, refusingUrl, quickRetry(attempts)),
      ).rejects.toThrow(
        `Database 127.0.0.1:1/resolay not reachable after ${attempts} attempts: ECONNREFUSED`,
      );
      expect(connector.calls).toBe(attempts);
      expect(lines()).toHaveLength(attempts - 1);
    },
  );

  test("resolay-server serve logs each refused attempt without credentials and exits non-zero after the last", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--conditions=@resolay/source",
        fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
        "serve",
      ],
      {
        encoding: "utf8",
        env: {
          ...requiredEnvironment,
          DATABASE_URL: refusingUrl,
          RESOLAY_DATABASE_CONNECT_ATTEMPTS: "2",
          RESOLAY_DATABASE_CONNECT_WAIT_SECONDS: "0.01",
        },
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "Database 127.0.0.1:1/resolay not reachable (attempt 1 of 2): ECONNREFUSED, retrying in 0.01s",
    );
    expect(result.stderr).toContain(
      "Database 127.0.0.1:1/resolay not reachable after 2 attempts: ECONNREFUSED",
    );
    expect(result.stdout).not.toContain("Listening");
    expectNoCredentials(result.stderr);
  }, 20_000);

  test("the final error leaves out the database's message, which can name the role", async () => {
    const tooManyForRole = errorWithCode(
      "53300",
      'too many connections for role "startup-user"',
    );

    const failure = await connectWithRetry(
      failingWith(tooManyForRole),
      refusingUrl,
      quickRetry(1),
    ).catch((error: unknown) => error);

    expectNoCredentials(inspect(failure));
  });

  test("a database that accepts the socket but never answers is retried as a connect timeout", async () => {
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) =>
      silent.listen(0, "127.0.0.1", resolve),
    );
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          silent.close(() => resolve());
          for (const socket of sockets) socket.destroy();
        }),
    );
    const url = `postgres://startup-user:s3cret-pa55word@127.0.0.1:${(silent.address() as AddressInfo).port}/resolay`;
    const pool = poolFor(url, { connectionTimeoutMillis: 20 });
    const lines = capturedStderr();
    const connector = countingConnects(() => pool.connect());

    await expect(
      connectWithRetry(connector, url, quickRetry(2)),
    ).rejects.toThrow("after 2 attempts: connect timeout");
    expect(connector.calls).toBe(2);
    expect(lines()).toHaveLength(1);
  });

  const retriedCodes = [
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNRESET",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "57P03",
    "53300",
  ];
  const addressFamilyFallback = Object.assign(
    new AggregateError([
      errorWithCode("EADDRNOTAVAIL"),
      errorWithCode("ECONNREFUSED"),
    ]),
    { code: "EADDRNOTAVAIL" },
  );

  test.each<[string, Error]>([
    ...retriedCodes.map((code): [string, Error] => [code, errorWithCode(code)]),
    ["connect timeout", new Error("timeout exceeded when trying to connect")],
    ["ECONNREFUSED", addressFamilyFallback],
  ])("%s is retried until the limit", async (reason, error) => {
    const lines = capturedStderr();
    const connector = failingWith(error);

    await expect(
      connectWithRetry(connector, refusingUrl, quickRetry(3)),
    ).rejects.toThrow(`after 3 attempts: ${reason}`);
    expect(connector.calls).toBe(3);
    expect(lines()).toHaveLength(2);
  });

  test.each([
    ["28P01 invalid password", errorWithCode("28P01")],
    ["28000 invalid authorization", errorWithCode("28000")],
    ["3D000 missing database", errorWithCode("3D000")],
    ["a self-signed certificate", errorWithCode("DEPTH_ZERO_SELF_SIGNED_CERT")],
    ["an error without a code", new Error("The server does not support SSL")],
  ])("%s fails at once", async (_, error) => {
    const lines = capturedStderr();
    const connector = failingWith(error);

    await expect(
      connectWithRetry(connector, refusingUrl, quickRetry(5)),
    ).rejects.toBe(error);
    expect(connector.calls).toBe(1);
    expect(lines()).toEqual([]);
  });
});

describe("startup retry configuration", () => {
  const retryOf = (environment: Record<string, string>) =>
    parseConfig({ ...requiredEnvironment, ...environment })
      .databaseConnectRetry;

  test("defaults to 10 attempts 2 seconds apart", () => {
    expect(retryOf({})).toEqual({ attempts: 10, waitSeconds: 2 });
    expect(
      retryOf({
        RESOLAY_DATABASE_CONNECT_ATTEMPTS: "",
        RESOLAY_DATABASE_CONNECT_WAIT_SECONDS: "",
      }),
    ).toEqual({ attempts: 10, waitSeconds: 2 });
  });

  test("accepts 1 attempt, fractional waits, and the upper bounds", () => {
    expect(
      retryOf({
        RESOLAY_DATABASE_CONNECT_ATTEMPTS: "1",
        RESOLAY_DATABASE_CONNECT_WAIT_SECONDS: "0.5",
      }),
    ).toEqual({ attempts: 1, waitSeconds: 0.5 });
    expect(
      retryOf({
        RESOLAY_DATABASE_CONNECT_ATTEMPTS: "100",
        RESOLAY_DATABASE_CONNECT_WAIT_SECONDS: "60",
      }),
    ).toEqual({ attempts: 100, waitSeconds: 60 });
  });

  test.each([
    ["RESOLAY_DATABASE_CONNECT_ATTEMPTS", "0"],
    ["RESOLAY_DATABASE_CONNECT_ATTEMPTS", "101"],
    ["RESOLAY_DATABASE_CONNECT_ATTEMPTS", "2.5"],
    ["RESOLAY_DATABASE_CONNECT_ATTEMPTS", "many"],
    ["RESOLAY_DATABASE_CONNECT_WAIT_SECONDS", "-1"],
    ["RESOLAY_DATABASE_CONNECT_WAIT_SECONDS", "61"],
    ["RESOLAY_DATABASE_CONNECT_WAIT_SECONDS", "2s"],
  ])("rejects %s=%s", (name, value) => {
    expect(() => retryOf({ [name]: value })).toThrow(
      /Invalid configuration:[\s\S]*RESOLAY_DATABASE_CONNECT_/,
    );
  });
});
