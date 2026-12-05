import { describe, expect, test } from "vitest";
import { setUpWorkspace } from "./fixtures.ts";

async function insertHuman(
  pool: import("pg").Pool,
  handle: string,
  user: { role: string; breakGlass: boolean; passwordHash: string | null },
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "INSERT INTO actor (kind, handle, display_name) VALUES ('human', $1, $1) RETURNING id",
      [handle],
    );
    await client.query(
      "INSERT INTO app_user (actor_id, email, role, password_hash, break_glass) VALUES ($1, $2, $3, $4, $5)",
      [
        rows[0].id,
        `${handle}@example.com`,
        user.role,
        user.passwordHash,
        user.breakGlass,
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

describe("database constraints", () => {
  test("at most one break-glass admin exists", async () => {
    const { pool } = await setUpWorkspace();
    await expect(
      insertHuman(pool, "second", {
        role: "admin",
        breakGlass: true,
        passwordHash: "x",
      }),
    ).rejects.toThrow(/app_user_one_break_glass/);
  });

  test("the break-glass account is an admin with a password", async () => {
    const { pool } = await setUpWorkspace();
    await expect(
      pool.query("UPDATE app_user SET role = 'member' WHERE break_glass"),
    ).rejects.toThrow(/app_user_break_glass_is_password_admin/);
    await expect(
      pool.query("UPDATE app_user SET password_hash = NULL WHERE break_glass"),
    ).rejects.toThrow(/app_user_break_glass_is_password_admin/);
  });

  test("a user row must belong to a human actor", async () => {
    const { pool } = await setUpWorkspace();
    const { rows } = await pool.query(
      "SELECT id FROM actor WHERE kind = 'system'",
    );
    await expect(
      pool.query(
        "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'sys@example.com', 'member')",
        [rows[0].id],
      ),
    ).rejects.toThrow(/app_user_actor/);
  });

  test("only one system actor exists", async () => {
    const { pool } = await setUpWorkspace();
    await expect(
      pool.query(
        "INSERT INTO actor (kind, handle, display_name) VALUES ('system', 'system2', 'System')",
      ),
    ).rejects.toThrow(/actor_one_system/);
  });

  test("handles are lowercase", async () => {
    const { pool } = await setUpWorkspace();
    await expect(
      insertHuman(pool, "Upper", {
        role: "member",
        breakGlass: false,
        passwordHash: null,
      }),
    ).rejects.toThrow(/actor_handle_format/);
  });

  test("emails are stored lowercased", async () => {
    const { pool } = await setUpWorkspace();
    await expect(
      pool.query("UPDATE app_user SET email = 'Root@Example.com'"),
    ).rejects.toThrow(/app_user_email_lowercase/);
  });

  test("tokens carry only known scopes", async () => {
    const { pool } = await setUpWorkspace();
    const { rows } = await pool.query("SELECT actor_id FROM app_user");
    await expect(
      pool.query(
        "INSERT INTO api_token (actor_id, name, prefix, hash, scopes) VALUES ($1, 'x', 'x', '\\x00', ARRAY['root'])",
        [rows[0].actor_id],
      ),
    ).rejects.toThrow(/api_token_known_scopes/);
  });

  test("the workspace is a single row", async () => {
    const { pool } = await setUpWorkspace();
    await expect(
      pool.query("INSERT INTO workspace (id, name) VALUES (2, 'Other')"),
    ).rejects.toThrow(/workspace_singleton/);
  });
});
