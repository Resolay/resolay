import type { Pool } from "pg";
import { beforeAll, describe, expect, test } from "vitest";
import {
  addAgent,
  addUser,
  createProject,
  setUpWorkspace,
} from "./fixtures.ts";
import { newTask } from "./task-fixtures.ts";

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
      "INSERT INTO app_user (actor_id, email, role, password_hash, break_glass, owner) VALUES ($1, $2, $3, $4, $5, $5)",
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

let untouched: Pool;
beforeAll(async () => {
  ({ pool: untouched } = await setUpWorkspace());
});

describe("database constraints", () => {
  test("at most one break-glass admin exists", async () => {
    await expect(
      insertHuman(untouched, "second", {
        role: "admin",
        breakGlass: true,
        passwordHash: "x",
      }),
    ).rejects.toThrow(/app_user_one_break_glass/);
  });

  test("the break-glass account is an owner, and an owner is an admin", async () => {
    const workspace = await setUpWorkspace();
    const { pool } = workspace;
    const mia = await addUser(workspace, "mia");
    const ada = await addUser(workspace, "ada", "admin");
    await expect(
      pool.query("UPDATE app_user SET owner = false WHERE break_glass"),
    ).rejects.toThrow(/app_user_break_glass_is_owner/);
    await expect(
      pool.query("UPDATE app_user SET owner = true WHERE actor_id = $1", [
        mia.id,
      ]),
    ).rejects.toThrow(/app_user_owner_is_admin/);
    await expect(
      pool.query("UPDATE app_user SET role = 'member' WHERE actor_id = $1", [
        ada.id,
      ]),
    ).rejects.toThrow(/app_user_owner_is_admin/);
  });

  test("the break-glass account is an admin with a password", async () => {
    await expect(
      untouched.query("UPDATE app_user SET role = 'member' WHERE break_glass"),
    ).rejects.toThrow(/app_user_break_glass_is_password_admin/);
    await expect(
      untouched.query(
        "UPDATE app_user SET password_hash = NULL WHERE break_glass",
      ),
    ).rejects.toThrow(/app_user_break_glass_is_password_admin/);
  });

  test("a user row must belong to a human actor", async () => {
    const { rows } = await untouched.query(
      "SELECT id FROM actor WHERE kind = 'system'",
    );
    await expect(
      untouched.query(
        "INSERT INTO app_user (actor_id, email, role) VALUES ($1, 'sys@example.com', 'member')",
        [rows[0].id],
      ),
    ).rejects.toThrow(/app_user_actor/);
  });

  test("only one system actor exists", async () => {
    await expect(
      untouched.query(
        "INSERT INTO actor (kind, handle, display_name) VALUES ('system', 'system2', 'System')",
      ),
    ).rejects.toThrow(/actor_one_system/);
  });

  test("handles are lowercase", async () => {
    await expect(
      insertHuman(untouched, "Upper", {
        role: "member",
        breakGlass: false,
        passwordHash: null,
      }),
    ).rejects.toThrow(/actor_handle_format/);
  });

  test("emails are stored lowercased", async () => {
    await expect(
      untouched.query("UPDATE app_user SET email = 'Root@Example.com'"),
    ).rejects.toThrow(/app_user_email_lowercase/);
  });

  test("tokens carry only known scopes", async () => {
    const { rows } = await untouched.query("SELECT actor_id FROM app_user");
    await expect(
      untouched.query(
        "INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes) VALUES ($1, 'human', 'x', 'x', '\\x00', ARRAY['root'])",
        [rows[0].actor_id],
      ),
    ).rejects.toThrow(/api_token_known_scopes/);
  });

  test("a token's kind is its actor's kind, so a person's token cannot be presented as an agent's", async () => {
    const { rows } = await untouched.query("SELECT actor_id FROM app_user");
    await expect(
      untouched.query(
        "INSERT INTO api_token (actor_id, kind, prefix, hash, scopes, expires_at) VALUES ($1, 'agent', 'x', '\\x00', ARRAY['read'], now())",
        [rows[0].actor_id],
      ),
    ).rejects.toThrow(/api_token_actor_kind/);
  });

  test("a personal token has a name, and an agent's access token has none and always expires", async () => {
    const workspace = await setUpWorkspace();
    const { pool } = workspace;
    const coder = await addAgent(workspace, "coder");
    const { rows } = await pool.query("SELECT actor_id FROM app_user");
    const insert = (
      actorId: string,
      kind: string,
      name: string | null,
      expires: boolean,
    ) =>
      pool.query(
        `INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes, expires_at)
         VALUES ($1, $2, $3, 'x', '\\x00', ARRAY['read'], CASE WHEN $4 THEN now() END)`,
        [actorId, kind, name, expires],
      );
    await expect(insert(rows[0].actor_id, "human", null, true)).rejects.toThrow(
      /api_token_named_only_when_personal/,
    );
    await expect(insert(coder.id, "agent", "ci", true)).rejects.toThrow(
      /api_token_named_only_when_personal/,
    );
    await expect(insert(coder.id, "agent", null, false)).rejects.toThrow(
      /api_token_access_token_expires/,
    );
  });

  test("a person's OAuth access token belongs to a grant, has no name and always expires, and an agent's token does not belong to a person's grant", async () => {
    const workspace = await setUpWorkspace();
    const { pool } = workspace;
    const coder = await addAgent(workspace, "coder");
    const { rows } = await pool.query("SELECT actor_id FROM app_user");
    const person = rows[0].actor_id;
    await pool.query(
      "INSERT INTO oauth_client (id, name, redirect_uris, auth_method, registration, metadata_expires_at) VALUES ('https://client.example.test/metadata.json', 'Test client', '{http://127.0.0.1/callback}', 'none', 'document', now())",
    );
    const {
      rows: [grant],
    } = await pool.query(
      "INSERT INTO oauth_grant (user_id, client_id, resource, scopes) VALUES ($1, 'https://client.example.test/metadata.json', '/mcp', '{read,write}') RETURNING id",
      [person],
    );
    const insert = (
      actorId: string,
      kind: string,
      name: string | null,
      expires: boolean,
    ) =>
      pool.query(
        `INSERT INTO api_token (actor_id, kind, name, prefix, hash, scopes, expires_at, grant_id)
         VALUES ($1, $2, $3, 'x', '\\x00', ARRAY['read'], CASE WHEN $4 THEN now() END, $5)`,
        [actorId, kind, name, expires, grant.id],
      );
    await expect(insert(person, "human", "cli", true)).rejects.toThrow(
      /api_token_named_only_when_personal/,
    );
    await expect(insert(person, "human", null, false)).rejects.toThrow(
      /api_token_access_token_expires/,
    );
    await expect(insert(coder.id, "agent", null, true)).rejects.toThrow(
      /api_token_grant_held_by_subject/,
    );
    await insert(person, "human", null, true);
  });

  test("a person's OAuth access token belongs to a grant of that same person, and deleting the grant deletes the token", async () => {
    const workspace = await setUpWorkspace();
    const { pool } = workspace;
    const mia = await addUser(workspace, "mia");
    const { rows } = await pool.query(
      "SELECT actor_id FROM app_user WHERE actor_id <> $1",
      [mia.id],
    );
    const admin = rows[0].actor_id;
    await pool.query(
      "INSERT INTO oauth_client (id, name, redirect_uris, auth_method, registration, metadata_expires_at) VALUES ('https://client.example.test/metadata.json', 'Test client', '{http://127.0.0.1/callback}', 'none', 'document', now())",
    );
    const {
      rows: [grant],
    } = await pool.query(
      "INSERT INTO oauth_grant (user_id, client_id, resource, scopes) VALUES ($1, 'https://client.example.test/metadata.json', '/mcp', '{read}') RETURNING id",
      [admin],
    );
    const insert = (actorId: string, hash: string) =>
      pool.query(
        `INSERT INTO api_token (actor_id, kind, prefix, hash, scopes, expires_at, grant_id)
         VALUES ($1, 'human', 'x', $2::bytea, ARRAY['read'], now() + interval '1 day', $3)`,
        [actorId, hash, grant.id],
      );
    await expect(insert(mia.id, "\\x01")).rejects.toThrow(
      /api_token_grant_held_by_subject/,
    );
    await insert(admin, "\\x02");
    await pool.query("DELETE FROM oauth_grant WHERE id = $1", [grant.id]);
    const { rows: left } = await pool.query(
      "SELECT 1 FROM api_token WHERE grant_id IS NOT NULL",
    );
    expect(left).toEqual([]);
  });

  test("a grant on /mcp/readonly only reads, a grant's scopes are read or read and write, a public client has no secret and every other client has one, and a metadata document client is public", async () => {
    const { pool } = await setUpWorkspace();
    const { rows } = await pool.query("SELECT actor_id FROM app_user");
    const person = rows[0].actor_id;
    const client = (
      id: string,
      authMethod: string,
      secret: boolean,
      metadataExpires: boolean,
    ) =>
      pool.query(
        `INSERT INTO oauth_client (id, name, redirect_uris, auth_method, secret_hash, registration, metadata_expires_at)
         VALUES ($1, 'Test client', '{https://client.example.test/callback}', $2, CASE WHEN $3 THEN '\\x01'::bytea END, CASE WHEN $4 THEN 'document' ELSE 'dynamic' END, CASE WHEN $4 THEN now() END)`,
        [id, authMethod, secret, metadataExpires],
      );
    await expect(client("a".repeat(32), "none", true, false)).rejects.toThrow(
      /oauth_client_secret_unless_public/,
    );
    await expect(
      client("a".repeat(32), "client_secret_basic", false, false),
    ).rejects.toThrow(/oauth_client_secret_unless_public/);
    await expect(
      client("a".repeat(32), "client_secret_jwt", true, false),
    ).rejects.toThrow(/oauth_client_auth_method/);
    await expect(
      client("a".repeat(32), "client_secret_post", true, true),
    ).rejects.toThrow(/oauth_client_metadata_document_is_public/);
    await client("a".repeat(32), "none", false, false);
    const grant = (resource: string, scopes: string) =>
      pool.query(
        "INSERT INTO oauth_grant (user_id, client_id, resource, scopes) VALUES ($1, $2, $3, $4)",
        [person, "a".repeat(32), resource, scopes],
      );
    await expect(grant("/mcp/readonly", "{read,write}")).rejects.toThrow(
      /oauth_grant_read_only_endpoint_reads/,
    );
    await expect(grant("/mcp", "{write}")).rejects.toThrow(
      /oauth_grant_scopes/,
    );
    await expect(grant("/mcp", "{write,read}")).rejects.toThrow(
      /oauth_grant_scopes/,
    );
    await expect(grant("/api/v1", "{read}")).rejects.toThrow(
      /oauth_grant_resource/,
    );
    await grant("/mcp/readonly", "{read}");
    await grant("/mcp", "{read,write}");
  });

  test("an agent's client ID is 32 lowercase hex digits", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    await expect(
      workspace.pool.query(
        "UPDATE agent SET client_id = repeat('A', 32) WHERE actor_id = $1",
        [coder.id],
      ),
    ).rejects.toThrow(/agent_client_id_format/);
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
        "UPDATE app_user SET break_glass = true, role = 'admin', owner = true WHERE actor_id = $1",
        [mia.id],
      ),
    ).rejects.toThrow(/user_identity_user_not_break_glass/);
  });

  test("the workspace is a single row", async () => {
    await expect(
      untouched.query("INSERT INTO workspace (id, name) VALUES (2, 'Other')"),
    ).rejects.toThrow(/workspace_singleton/);
  });
});

async function insertProject(pool: Pool, key: string): Promise<string> {
  const { rows } = await pool.query("SELECT uuidv7() AS id");
  const id = rows[0].id;
  await pool.query(
    "INSERT INTO project_key (key, project_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [key, id],
  );
  await pool.query("INSERT INTO project (id, key, name) VALUES ($1, $2, $2)", [
    id,
    key,
  ]);
  return id;
}

describe("project constraints", () => {
  test.each(["eng", "E", "1ENG", "ENG-1", "ENGINEERING1"])(
    "the project key %s is refused",
    async (key) => {
      await expect(
        untouched.query(
          `INSERT INTO project_key (key, project_id) VALUES ('${key}', uuidv7());
           INSERT INTO project (id, key, name) SELECT project_id, key, key FROM project_key WHERE key = '${key}'`,
        ),
      ).rejects.toThrow(/project_key_format/);
    },
  );

  test("a project's key is reserved for that project, and no other project can hold it", async () => {
    const { pool } = await setUpWorkspace();
    const eng = await insertProject(pool, "ENG");
    await expect(insertProject(pool, "ENG")).rejects.toThrow(
      /project_key_unique/,
    );
    await expect(
      pool.query("INSERT INTO project (key, name) VALUES ('OPS', 'Ops')"),
    ).rejects.toThrow(/project_current_key_reserved/);
    await pool.query(
      "INSERT INTO project_key (key, project_id) VALUES ('CORE', $1)",
      [eng],
    );
    await pool.query("UPDATE project SET key = 'CORE' WHERE id = $1", [eng]);
    await insertProject(pool, "WEB");
    await expect(
      pool.query("UPDATE project SET key = 'ENG' WHERE key = 'WEB'"),
    ).rejects.toThrow(/project_current_key_reserved/);
  });

  test("a task's place is registered in task_alias, and a place belongs to one task for good", async () => {
    const { pool } = await setUpWorkspace();
    const eng = await insertProject(pool, "ENG");
    const { rows } = await pool.query(
      "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Backlog', 'backlog', '#bec2c8', 0) RETURNING id",
      [eng],
    );
    const creator = await pool.query(
      "SELECT actor_id FROM app_user WHERE break_glass",
    );
    await expect(
      pool.query(
        "INSERT INTO task (project_id, number, title, status_id, creator_id) VALUES ($1, 1, 'Unregistered', $2, $3)",
        [eng, rows[0].id, creator.rows[0].actor_id],
      ),
    ).rejects.toThrow(/task_place_in_alias/);
    await pool.query(
      "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 7, uuidv7())",
      [eng],
    );
    await expect(
      pool.query(
        "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 7, uuidv7())",
        [eng],
      ),
    ).rejects.toThrow(/task_alias_number_held_once/);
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

describe("view preferences constraints", () => {
  async function viewPreferencesSetup() {
    const { pool } = await setUpWorkspace();
    const projectId = await insertProject(pool, "ENG");
    const { rows } = await pool.query(
      "SELECT actor_id FROM app_user WHERE break_glass",
    );
    const insert = (
      type: string,
      viewType: string,
      scope: { projectId?: string; userId?: string },
    ) =>
      pool.query(
        "INSERT INTO view_preferences (type, view_type, project_id, user_id) VALUES ($1, $2, $3, $4)",
        [type, viewType, scope.projectId ?? null, scope.userId ?? null],
      );
    return { insert, projectId, userId: rows[0].actor_id as string };
  }

  test("a user record has its owner and a workspace record has none, each task view of a project has its project and no other view has one, and types and view types are known", async () => {
    const { insert, projectId, userId } = await viewPreferencesSetup();
    await expect(insert("user", "myTasks", {})).rejects.toThrow(
      /view_preferences_owner/,
    );
    await expect(insert("workspace", "myTasks", { userId })).rejects.toThrow(
      /view_preferences_owner/,
    );
    for (const viewType of ["allTasks", "activeTasks", "backlog"]) {
      await expect(insert("workspace", viewType, {})).rejects.toThrow(
        /view_preferences_project/,
      );
      await expect(
        insert("workspace", viewType, { projectId }),
      ).resolves.toMatchObject({ rowCount: 1 });
    }
    await expect(insert("workspace", "myTasks", { projectId })).rejects.toThrow(
      /view_preferences_project/,
    );
    await expect(insert("organization", "myTasks", {})).rejects.toThrow(
      /view_preferences_type/,
    );
    await expect(insert("workspace", "board", {})).rejects.toThrow(
      /view_preferences_view_type/,
    );
  });

  test("one record per person and view, and one shared default per view and scope, even where the scope is null", async () => {
    const { insert, projectId, userId } = await viewPreferencesSetup();
    await insert("workspace", "myTasks", {});
    await expect(insert("workspace", "myTasks", {})).rejects.toThrow(
      /view_preferences_scope/,
    );
    await insert("user", "myTasks", { userId });
    await expect(insert("user", "myTasks", { userId })).rejects.toThrow(
      /view_preferences_scope/,
    );
    await insert("workspace", "allTasks", { projectId });
    await expect(
      insert("workspace", "allTasks", { projectId }),
    ).rejects.toThrow(/view_preferences_scope/);
    await expect(
      insert("user", "allTasks", { projectId, userId }),
    ).resolves.toMatchObject({ rowCount: 1 });
  });
});

async function taskSetup() {
  const workspace = await setUpWorkspace();
  const { pool } = workspace;
  const mia = await addUser(workspace, "mia", "member", "mia@example.test");
  const noah = await addUser(workspace, "noah", "member", "noah@example.test");
  const coder = await addAgent(workspace, "coder");
  const project = await createProject(workspace, mia.credentials, "ENG");
  const other = await createProject(workspace, mia.credentials, "OPS");
  const task = await newTask(workspace, mia.credentials, {
    projectId: project.id,
    title: "Ship it",
  });
  const second = await newTask(workspace, mia.credentials, {
    projectId: project.id,
    title: "Ship it again",
  });
  const changeOf = async (taskId: string) => {
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM task_change WHERE task_id = $1",
      [taskId],
    );
    return rows[0]?.id;
  };
  const insertComment = async (values: {
    taskId?: string;
    authorId?: string;
    authorKind?: string;
    type: string;
    changeId?: string | undefined;
  }) => {
    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO comment (task_id, author_id, author_kind, type, change_id, body) VALUES ($1, $2, $3, $4, $5, 'note') RETURNING id",
      [
        values.taskId ?? task.id,
        values.authorId ?? mia.id,
        values.authorKind ?? "human",
        values.type,
        values.changeId ?? null,
      ],
    );
    return rows[0]?.id;
  };
  return {
    pool,
    mia,
    noah,
    coder,
    other,
    task,
    second,
    changeOf,
    insertComment,
  };
}

describe("task constraints", () => {
  let untouched: Awaited<ReturnType<typeof taskSetup>>;
  beforeAll(async () => {
    untouched = await taskSetup();
  });

  test("a task's delegate is never its assignee", async () => {
    const { pool, task, mia } = untouched;
    await expect(
      pool.query(
        "UPDATE task SET assignee_id = $1, delegate_id = $1 WHERE id = $2",
        [mia.id, task.id],
      ),
    ).rejects.toThrow(/task_delegate_is_not_assignee/);
  });

  test("the holder is the delegate, or else the assignee, and cannot be written", async () => {
    const { pool, task, mia, noah } = await taskSetup();
    const holder = async () => {
      const { rows } = await pool.query<{ holder_id: string | null }>(
        "SELECT holder_id FROM task WHERE id = $1",
        [task.id],
      );
      return rows[0]?.holder_id;
    };
    expect(await holder()).toBeNull();
    await pool.query("UPDATE task SET assignee_id = $1 WHERE id = $2", [
      mia.id,
      task.id,
    ]);
    expect(await holder()).toBe(mia.id);
    await pool.query("UPDATE task SET delegate_id = $1 WHERE id = $2", [
      noah.id,
      task.id,
    ]);
    expect(await holder()).toBe(noah.id);
    await expect(
      pool.query("UPDATE task SET holder_id = $1 WHERE id = $2", [
        mia.id,
        task.id,
      ]),
    ).rejects.toThrow(/holder_id/);
  });

  test("a task's status belongs to the task's project", async () => {
    const { pool, task, other } = untouched;
    await expect(
      pool.query(
        "UPDATE task SET status_id = (SELECT id FROM status WHERE project_id = $1 LIMIT 1) WHERE id = $2",
        [other.id, task.id],
      ),
    ).rejects.toThrow(/task_status_in_project/);
  });

  test("task numbers are unique within a project", async () => {
    const { pool, task, second } = untouched;
    await expect(
      pool.query("UPDATE task SET number = $1 WHERE id = $2", [
        task.number,
        second.id,
      ]),
    ).rejects.toThrow(/task_project_number/);
  });

  test("a task is never its own parent", async () => {
    const { pool, task, second } = await taskSetup();
    await expect(
      pool.query("UPDATE task SET parent_id = id WHERE id = $1", [task.id]),
    ).rejects.toThrow(/task_parent_is_not_self/);
    await expect(
      pool.query("UPDATE task SET parent_id = $1 WHERE id = $2", [
        second.id,
        task.id,
      ]),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  test("a dependency joins two different tasks, at most once per direction", async () => {
    const { pool, task, second, mia } = await taskSetup();
    const link = (blockerId: string, blockedId: string) =>
      pool.query(
        "INSERT INTO dependency (blocker_id, blocked_id, created_by_id) VALUES ($1, $2, $3)",
        [blockerId, blockedId, mia.id],
      );
    await expect(link(task.id, task.id)).rejects.toThrow(
      /dependency_not_on_itself/,
    );
    await link(task.id, second.id);
    await expect(link(task.id, second.id)).rejects.toThrow(
      /dependency_blocker_id_blocked_id_pk/,
    );
    await expect(link(second.id, task.id)).resolves.toMatchObject({
      rowCount: 1,
    });
  });

  test("a history entry names at least one change, and relay marks the assignee and delegate changes", async () => {
    const { pool, task, mia } = await taskSetup();
    const relayOf = async (changes: unknown) => {
      const { rows } = await pool.query<{ relay: boolean }>(
        "INSERT INTO task_change (task_id, actor_id, changes) VALUES ($1, $2, $3) RETURNING relay",
        [task.id, mia.id, JSON.stringify(changes)],
      );
      return rows[0]?.relay;
    };
    await expect(relayOf({})).rejects.toThrow(/task_change_not_empty/);
    await expect(relayOf([])).rejects.toThrow(/task_change_not_empty/);
    expect(await relayOf({ title: { from: "a", to: "b" } })).toBe(false);
    expect(await relayOf({ delegateId: { from: null, to: mia.id } })).toBe(
      true,
    );
    expect(await relayOf({ assigneeId: { from: null, to: mia.id } })).toBe(
      true,
    );
  });

  test("a comment is a handoff exactly when it links a change of its own task, once per change", async () => {
    const { task, second, changeOf, insertComment } = await taskSetup();
    const change = await changeOf(task.id);
    const otherChange = await changeOf(second.id);
    await expect(insertComment({ type: "handoff" })).rejects.toThrow(
      /comment_handoff_has_change/,
    );
    await expect(
      insertComment({ type: "comment", changeId: change }),
    ).rejects.toThrow(/comment_handoff_has_change/);
    await expect(
      insertComment({ type: "handoff", changeId: otherChange }),
    ).rejects.toThrow(/comment_change_same_task/);
    await insertComment({ type: "handoff", changeId: change });
    await expect(
      insertComment({ type: "handoff", changeId: change }),
    ).rejects.toThrow(/comment_change_unique/);
    await expect(insertComment({ type: "comment" })).resolves.toBeDefined();
  });

  test("only agents author agent_progress comments, and the author kind matches the actor", async () => {
    const { coder, mia, insertComment } = await taskSetup();
    await expect(insertComment({ type: "agent_progress" })).rejects.toThrow(
      /comment_agent_progress_by_agent/,
    );
    await expect(
      insertComment({
        type: "agent_progress",
        authorId: mia.id,
        authorKind: "agent",
      }),
    ).rejects.toThrow(/comment_author/);
    await expect(
      insertComment({
        type: "agent_progress",
        authorId: coder.id,
        authorKind: "agent",
      }),
    ).resolves.toBeDefined();
  });

  test("a comment's type and change never change, while its body may", async () => {
    const { pool, task, changeOf, insertComment } = await taskSetup();
    const change = await changeOf(task.id);
    const plain = await insertComment({ type: "comment" });
    const handoff = await insertComment({ type: "handoff", changeId: change });
    await expect(
      pool.query("UPDATE comment SET type = 'agent_progress' WHERE id = $1", [
        plain,
      ]),
    ).rejects.toThrow(/comment_type_and_change_fixed/);
    await expect(
      pool.query(
        "UPDATE comment SET type = 'comment', change_id = NULL WHERE id = $1",
        [handoff],
      ),
    ).rejects.toThrow(/comment_type_and_change_fixed/);
    await expect(
      pool.query(
        "UPDATE comment SET body = 'edited', edited_at = now() WHERE id = $1",
        [handoff],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  test("a reply belongs to the same task as its parent comment", async () => {
    const { pool, mia, second, insertComment } = await taskSetup();
    const parent = await insertComment({ type: "comment" });
    await expect(
      pool.query(
        "INSERT INTO comment (task_id, author_id, author_kind, type, parent_id, body) VALUES ($1, $2, 'human', 'comment', $3, 'reply')",
        [second.id, mia.id, parent],
      ),
    ).rejects.toThrow(/comment_parent_same_task/);
  });

  test("a task carries at most one label per group whatever group_id the insert claims, and ungrouped labels have no limit", async () => {
    const { pool, task } = await taskSetup();
    const { rows: groups } = await pool.query<{ id: string }>(
      "INSERT INTO label_group (name) VALUES ('Size') RETURNING id",
    );
    const groupId = groups[0]?.id ?? null;
    const label = async (name: string, inGroup: boolean) => {
      const { rows } = await pool.query<{ id: string }>(
        "INSERT INTO label (name, color, group_id) VALUES ($1, '#eb5757', $2) RETURNING id",
        [name, inGroup ? groupId : null],
      );
      return rows[0]?.id;
    };
    const small = await label("small", true);
    const large = await label("large", true);
    const bug = await label("bug", false);
    const chore = await label("chore", false);
    const attach = (labelId: string | undefined, claimedGroup: string | null) =>
      pool.query(
        "INSERT INTO task_label (task_id, label_id, group_id) VALUES ($1, $2, $3)",
        [task.id, labelId, claimedGroup],
      );
    await attach(small, null);
    await expect(attach(large, null)).rejects.toThrow(
      /task_label_one_per_group/,
    );
    await attach(bug, null);
    await attach(chore, groupId);
    const { rows } = await pool.query<{ label_id: string; group_id: string }>(
      "SELECT label_id, group_id FROM task_label WHERE task_id = $1",
      [task.id],
    );
    expect(new Map(rows.map((row) => [row.label_id, row.group_id]))).toEqual(
      new Map([
        [small, groupId],
        [bug, null],
        [chore, null],
      ]),
    );
  });
});
