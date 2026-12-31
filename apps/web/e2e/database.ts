import { expect } from "@playwright/test";
import EmbeddedPostgres from "embedded-postgres";
import { admin, databaseUrlVariable } from "./instance.ts";

export type TestDatabase = ReturnType<EmbeddedPostgres["getPgClient"]>;

export async function withTestDatabase(
  use: (database: TestDatabase) => Promise<void>,
) {
  const address = process.env[databaseUrlVariable];
  if (!address) throw new Error(`${databaseUrlVariable} is unset`);
  const url = new URL(address);
  const client = new EmbeddedPostgres({
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    port: Number(url.port),
  }).getPgClient(url.pathname.slice(1), url.hostname);
  await client.connect();
  try {
    await use(client);
  } finally {
    await client.end();
  }
}

export async function assertNoSharedPersonalDisplays(database: TestDatabase) {
  const { rows } = await database.query(
    `SELECT view_type, project_id
     FROM view_preferences
     WHERE type = 'user' AND user_id = (SELECT actor_id FROM app_user WHERE email = $1)
     ORDER BY view_type, project_id`,
    [admin.email],
  );
  expect(rows, "Shared account saved a personal display").toEqual([]);
}
