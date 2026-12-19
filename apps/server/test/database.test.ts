import { afterAll, beforeAll, expect, test } from "vitest";
import { createDatabase, type TestDatabase } from "./database.ts";

let shared: TestDatabase;
let perTest: TestDatabase;

beforeAll(async () => {
  shared = await createDatabase();
  await shared.pool.query("SELECT 1");
});

afterAll(async () => {
  expect(perTest.pool.ended).toBe(true);
  await shared.pool.query("SELECT 1");
});

test("keeps a test database available through test cleanup", async ({
  onTestFinished,
}) => {
  perTest = await createDatabase();
  await perTest.pool.query("SELECT 1");
  onTestFinished(async () => {
    await perTest.pool.query("SELECT 1");
  });
});
