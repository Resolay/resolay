import type { Pool } from "pg";
import { describe, expect, test } from "vitest";
import { addUser, setUpWorkspace } from "./fixtures.ts";

async function insertHuman(
  pool: Pool,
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

  test("an SSO identity can never belong to the break-glass admin, though a member's can", async () => {
    const workspace = await setUpWorkspace();
    const { pool } = workspace;
    const mia = await addUser(workspace, "mia");
    const { rows: providers } = await pool.query(
      "INSERT INTO identity_provider (slug, display_name, preset, protocol, config, email_trust, jit) VALUES ('corp', 'Corp', 'generic-oidc', 'oidc', '{}', 'claim', '{}') RETURNING id",
    );
    const { rows: roots } = await pool.query(
      "SELECT actor_id FROM app_user WHERE break_glass",
    );
    const link = (userId: string, breakGlass: boolean, subject: string) =>
      pool.query(
        "INSERT INTO user_identity (user_id, break_glass, provider_id, subject) VALUES ($1, $2, $3, $4)",
        [userId, breakGlass, providers[0].id, subject],
      );
    await expect(link(roots[0].actor_id, false, "root")).rejects.toThrow(
      /user_identity_user_not_break_glass/,
    );
    await expect(link(roots[0].actor_id, true, "root")).rejects.toThrow(
      /user_identity_never_break_glass/,
    );
    await expect(link(mia.id, false, "mia")).resolves.toMatchObject({
      rowCount: 1,
    });
    await expect(
      pool.query("UPDATE app_user SET break_glass = false WHERE break_glass"),
    ).resolves.toBeDefined();
    await expect(
      pool.query(
        "UPDATE app_user SET break_glass = true, role = 'admin' WHERE actor_id = $1",
        [mia.id],
      ),
    ).rejects.toThrow(/user_identity_user_not_break_glass/);
  });

  test("the workspace is a single row", async () => {
    const { pool } = await setUpWorkspace();
    await expect(
      pool.query("INSERT INTO workspace (id, name) VALUES (2, 'Other')"),
    ).rejects.toThrow(/workspace_singleton/);
  });
});

async function insertProject(pool: Pool, key: string): Promise<string> {
  const { rows } = await pool.query(
    "INSERT INTO project (key, name) VALUES ($1, $1) RETURNING id",
    [key],
  );
  return rows[0].id;
}

describe("project constraints", () => {
  test.each(["eng", "E", "1ENG", "ENG-1", "ENGINEERING1"])(
    "the project key %s is refused",
    async (key) => {
      const { pool } = await setUpWorkspace();
      await expect(insertProject(pool, key)).rejects.toThrow(
        /project_key_format/,
      );
    },
  );

  test("project keys are unique", async () => {
    const { pool } = await setUpWorkspace();
    await insertProject(pool, "ENG");
    await expect(insertProject(pool, "ENG")).rejects.toThrow(
      /project_key_unique/,
    );
  });

  test("a project member is an admin or a member", async () => {
    const { pool } = await setUpWorkspace();
    const projectId = await insertProject(pool, "ENG");
    const { rows } = await pool.query(
      "SELECT actor_id FROM app_user WHERE break_glass",
    );
    await expect(
      pool.query(
        "INSERT INTO project_member (project_id, actor_id, role) VALUES ($1, $2, 'owner')",
        [projectId, rows[0].actor_id],
      ),
    ).rejects.toThrow(/project_member_role/);
  });

  test("a status name is unique within its project and free across projects", async () => {
    const { pool } = await setUpWorkspace();
    const eng = await insertProject(pool, "ENG");
    const ops = await insertProject(pool, "OPS");
    const insert = (projectId: string) =>
      pool.query(
        "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Doing', 'started', '#f2c94c', 0)",
        [projectId],
      );
    await insert(eng);
    await expect(insert(ops)).resolves.toMatchObject({ rowCount: 1 });
    await expect(insert(eng)).rejects.toThrow(/status_project_name/);
  });

  test("status and label colors are lowercase hex", async () => {
    const { pool } = await setUpWorkspace();
    const eng = await insertProject(pool, "ENG");
    await expect(
      pool.query(
        "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Doing', 'started', '#F2C94C', 0)",
        [eng],
      ),
    ).rejects.toThrow(/status_color_format/);
    await expect(
      pool.query("INSERT INTO label (name, color) VALUES ('bug', 'red')"),
    ).rejects.toThrow(/label_color_format/);
  });

  test("workspace-wide label and group names collide, and a project may reuse them", async () => {
    const { pool } = await setUpWorkspace();
    const eng = await insertProject(pool, "ENG");
    const label = (projectId: string | null) =>
      pool.query(
        "INSERT INTO label (project_id, name, color) VALUES ($1, 'bug', '#eb5757')",
        [projectId],
      );
    const group = (projectId: string | null) =>
      pool.query(
        "INSERT INTO label_group (project_id, name) VALUES ($1, 'Type')",
        [projectId],
      );
    await label(null);
    await group(null);
    await expect(label(null)).rejects.toThrow(/label_scope_name/);
    await expect(group(null)).rejects.toThrow(/label_group_scope_name/);
    await expect(label(eng)).resolves.toMatchObject({ rowCount: 1 });
    await expect(group(eng)).resolves.toMatchObject({ rowCount: 1 });
    await expect(label(eng)).rejects.toThrow(/label_scope_name/);
    await expect(group(eng)).rejects.toThrow(/label_group_scope_name/);
  });
});
