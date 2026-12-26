import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { expect, inject, test } from "vitest";

test("the test database lies in the folder of its run", async () => {
  const client = new pg.Client(inject("postgresAdminUrl"));
  await client.connect();
  const { rows } = await client.query("show data_directory");
  await client.end();
  const runFolders = process.env.EXPECTED_RUN_FOLDERS;
  expect(rows[0].data_directory).toContain(
    join(runFolders ?? tmpdir(), runFolders ? "resolay-" : "resolay-test-"),
  );
});
