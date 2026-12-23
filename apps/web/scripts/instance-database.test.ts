import { expect, test, vi } from "vitest";
import {
  instanceDatabase,
  postgresServerIn,
  stoppedIfItFails,
} from "../e2e/instance-database.ts";

const server = "postgres://resolay:p%40ss@postgres:5432/postgres";

test("RESOLAY_E2E_POSTGRES_URL names the Postgres server, and an empty value counts as unset", () => {
  expect(postgresServerIn({ RESOLAY_E2E_POSTGRES_URL: server })).toBe(server);
  expect(postgresServerIn({ RESOLAY_E2E_POSTGRES_URL: "" })).toBeUndefined();
  expect(postgresServerIn({})).toBeUndefined();
});

test("a start that succeeds keeps its database", async () => {
  const stop = vi.fn(async () => {});
  await expect(stoppedIfItFails({ stop }, async () => "started")).resolves.toBe(
    "started",
  );
  expect(stop).not.toHaveBeenCalled();
});

test("a start that fails stops its database once and fails with the start's own error", async () => {
  const stop = vi.fn(async () => {});
  const failure = new Error("the port is taken");
  await expect(
    stoppedIfItFails({ stop }, async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(stop).toHaveBeenCalledTimes(1);
});

test("when the stop fails too, the start's own error is the one thrown and the stop's error is printed", async () => {
  const printed = vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = new Error("the server never became ready");
  const stopFailure = new Error("the database is gone");
  await expect(
    stoppedIfItFails(
      {
        stop: async () => {
          throw stopFailure;
        },
      },
      async () => {
        throw failure;
      },
    ),
  ).rejects.toBe(failure);
  expect(printed).toHaveBeenCalledWith(stopFailure);
  printed.mockRestore();
});

test("each instance gets a database name of its own", () => {
  const names = Array.from({ length: 20 }, () => instanceDatabase(server).name);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) expect(name).toMatch(/^resolay_e2e_[0-9a-f]{16}$/);
});

test("the instance's address keeps the server's credentials, host and port and names the instance's database", () => {
  const { name, url } = instanceDatabase(server);
  expect(url).toBe(`postgres://resolay:p%40ss@postgres:5432/${name}`);
});

test("the statements create and drop exactly the instance's database, and the drop ends connections that are still open", () => {
  const { name, create, drop } = instanceDatabase(server);
  expect(create).toBe(`CREATE DATABASE "${name}"`);
  expect(drop).toBe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
});

test("a name with a double quote stays one quoted identifier in the statements and one path segment in the address", () => {
  const { url, create, drop } = instanceDatabase(server, 'odd"; DROP/name');
  expect(create).toBe('CREATE DATABASE "odd""; DROP/name"');
  expect(drop).toBe('DROP DATABASE IF EXISTS "odd""; DROP/name" WITH (FORCE)');
  expect(new URL(url).pathname).toBe("/odd%22%3B%20DROP%2Fname");
});
