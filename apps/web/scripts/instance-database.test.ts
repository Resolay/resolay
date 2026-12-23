import { expect, test } from "vitest";
import { instanceDatabase } from "../e2e/instance-database.ts";

const server = "postgres://resolay:p%40ss@postgres:5432/postgres";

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
