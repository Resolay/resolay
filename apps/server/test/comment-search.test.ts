import type { ListedTask } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { expect, test } from "vitest";
import { commentBodyCondition } from "../src/db/tasks.ts";
import { type Credentials, send } from "./client.ts";
import { createDatabase } from "./database.ts";
import {
  addAgentCreatedBy,
  agentToken,
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import { migrationsFolder, migrationsUpTo } from "./migrations-folder.ts";
import {
  act,
  commentOn,
  listTasks,
  newTask,
  patchTask,
  person,
  refused,
  written,
} from "./task-fixtures.ts";

async function foundIds(
  workspace: Workspace,
  as: Credentials,
  q: string,
  extra = "&comments=true",
): Promise<string[]> {
  const page = await listTasks(
    workspace,
    as,
    `q=${encodeURIComponent(q)}${extra}`,
  );
  return page.data.map((row) => row.id);
}

test("comments=true enforces the same-comment or title-and-description union rule and team access across a member, a public visitor, an agent, a private team, and tasks moved between teams", async () => {
  const workspace = await setUpWorkspace();
  const member = await person(workspace, "mira");
  const visitor = await person(workspace, "visitor");
  const pub = await createProject(workspace, workspace.admin, "PUB");
  const priv = await createProject(workspace, workspace.admin, "PRIV");
  expect(
    (await changeVisibility(workspace, workspace.admin, "PUB", "public"))
      .status,
  ).toBe(200);
  await setMember(workspace, "PUB", member.id);
  await setMember(workspace, "PRIV", member.id);
  const createdAgent = await addAgentCreatedBy(workspace, member, "scribe");
  await setMember(workspace, "PRIV", createdAgent.id);
  const agent = await agentToken(workspace, createdAgent);

  const inTitleAndDesc = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Rotate signing key",
    description: "Keep grace window at 72 hours.",
  });
  const inOneComment = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Audit export job",
  });
  await commentOn(
    workspace,
    member.credentials,
    inOneComment.id,
    "Decided signing grace is 72 hours (72時間で決定, ｶｰﾄ確認).",
  );
  const inHandoff = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Verify token verifier",
    assigneeId: member.id,
  });
  written(
    await patchTask(workspace, workspace.admin, inHandoff.id, {
      delegateId: visitor.id,
      handoffNote: "Check signing grace 72 hours before cutover.",
    }),
  );
  const splitAcrossComments = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Unrelated queue worker",
  });
  await commentOn(
    workspace,
    member.credentials,
    splitAcrossComments.id,
    "Ask about signing grace.",
  );
  await commentOn(
    workspace,
    member.credentials,
    splitAcrossComments.id,
    "Wait 72 hours.",
  );
  const splitTitleAndComment = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Update signing policy",
  });
  await commentOn(
    workspace,
    member.credentials,
    splitTitleAndComment.id,
    "Use 72 hours here.",
  );

  const withDeletedAndResolved = await newTask(workspace, member.credentials, {
    projectId: priv.id,
    title: "Private storage",
  });
  const doomed = await commentOn(
    workspace,
    member.credentials,
    withDeletedAndResolved.id,
    "Temporary signing grace 72 hours draft.",
  );
  await act(
    workspace,
    member.credentials,
    "DELETE",
    `/api/v1/comments/${doomed.id}`,
  );
  await act(
    workspace,
    agent,
    "POST",
    `/api/v1/tasks/${withDeletedAndResolved.id}/comments`,
    {
      type: "agent_progress",
      body: "Checking signing grace 72 hours in progress log.",
    },
  );
  expect(
    new Set(await foundIds(workspace, member.credentials, "signing grace 72")),
  ).toEqual(new Set([inTitleAndDesc.id, inOneComment.id, inHandoff.id]));

  const root = await commentOn(
    workspace,
    member.credentials,
    withDeletedAndResolved.id,
    "Thread about retention.",
  );
  await act(
    workspace,
    member.credentials,
    "POST",
    `/api/v1/tasks/${withDeletedAndResolved.id}/comments`,
    {
      parentId: root.id,
      body: "Confirmed signing grace 72 hours in resolved reply.",
    },
  );
  await act(
    workspace,
    member.credentials,
    "POST",
    `/api/v1/comments/${root.id}/resolve`,
  );

  expect(
    new Set(await foundIds(workspace, member.credentials, "signing grace", "")),
  ).toEqual(new Set([inTitleAndDesc.id]));
  expect(
    new Set(
      await foundIds(
        workspace,
        member.credentials,
        "signing grace",
        "&comments=false",
      ),
    ),
  ).toEqual(new Set([inTitleAndDesc.id]));

  expect(
    new Set(await foundIds(workspace, member.credentials, "signing grace 72")),
  ).toEqual(
    new Set([
      inTitleAndDesc.id,
      inOneComment.id,
      inHandoff.id,
      withDeletedAndResolved.id,
    ]),
  );
  expect(await foundIds(workspace, member.credentials, "決定")).toEqual([
    inOneComment.id,
  ]);
  expect(await foundIds(workspace, member.credentials, "カート")).toEqual([
    inOneComment.id,
  ]);
  expect(
    await foundIds(workspace, member.credentials, '"grace is 72"'),
  ).toEqual([inOneComment.id]);

  const movedToPriv = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Migrate session store",
  });
  await commentOn(
    workspace,
    member.credentials,
    movedToPriv.id,
    "Shared token-marker-omega decision.",
  );
  const movedToPub = await newTask(workspace, member.credentials, {
    projectId: priv.id,
    title: "Publish release notes",
  });
  await commentOn(
    workspace,
    member.credentials,
    movedToPub.id,
    "Private token-marker-omega decision.",
  );

  expect(
    new Set(
      await foundIds(workspace, visitor.credentials, "token-marker-omega"),
    ),
  ).toEqual(new Set([movedToPriv.id]));
  expect(
    new Set(await foundIds(workspace, agent, "token-marker-omega")),
  ).toEqual(new Set([movedToPub.id]));
  expect(
    new Set(
      await foundIds(workspace, member.credentials, "token-marker-omega"),
    ),
  ).toEqual(new Set([movedToPriv.id, movedToPub.id]));

  written(
    await patchTask(workspace, workspace.admin, movedToPriv.id, {
      projectId: priv.id,
    }),
  );
  written(
    await patchTask(workspace, workspace.admin, movedToPub.id, {
      projectId: pub.id,
    }),
  );

  expect(
    new Set(
      await foundIds(workspace, visitor.credentials, "token-marker-omega"),
    ),
  ).toEqual(new Set([movedToPub.id]));
  expect(
    new Set(await foundIds(workspace, agent, "token-marker-omega")),
  ).toEqual(new Set([movedToPriv.id]));
  expect(
    new Set(
      await foundIds(workspace, member.credentials, "token-marker-omega"),
    ),
  ).toEqual(new Set([movedToPriv.id, movedToPub.id]));
});

test("comments=true ranks title before description before comments, keeps sort inside each tier, pages cleanly, and works over MCP list_tasks", async () => {
  const workspace = await setUpWorkspace();
  const member = await person(workspace, "mira");
  const eng = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", member.id);
  const createdAgent = await addAgentCreatedBy(workspace, member, "scribe");
  await setMember(workspace, "ENG", createdAgent.id);
  const agent = await agentToken(workspace, createdAgent);

  const titleOld = await newTask(workspace, member.credentials, {
    projectId: eng.id,
    title: "Configure ferrocyan threshold",
    priority: 3,
  });
  const titleNew = await newTask(workspace, member.credentials, {
    projectId: eng.id,
    title: "Document ferrocyan limits",
    priority: 1,
  });
  const descOld = await newTask(workspace, member.credentials, {
    projectId: eng.id,
    title: "Prepare staging environment",
    description: "Set ferrocyan timeout in config.",
    priority: 4,
  });
  const descNew = await newTask(workspace, member.credentials, {
    projectId: eng.id,
    title: "Check metrics dashboard",
    description: "Alert when ferrocyan queue grows.",
    priority: 2,
  });
  const commentOld = await newTask(workspace, member.credentials, {
    projectId: eng.id,
    title: "Review storage quotas",
    priority: 2,
  });
  const firstComment = await commentOn(
    workspace,
    member.credentials,
    commentOld.id,
    "Initial ferrocyan question.",
  );
  const latestComment = await commentOn(
    workspace,
    member.credentials,
    commentOld.id,
    "## Answer\n\nKeep **ferrocyan** at `72` hours.",
  );
  expect(latestComment.id).not.toBe(firstComment.id);
  const commentNew = await newTask(workspace, member.credentials, {
    projectId: eng.id,
    title: "Inspect backup logs",
    priority: 1,
  });
  const onlyComment = await commentOn(
    workspace,
    member.credentials,
    commentNew.id,
    "Confirmed ferrocyan backup passed.",
  );

  const stamps: [string, string][] = [
    [titleOld.id, "2026-12-01T00:00:00.000Z"],
    [titleNew.id, "2026-12-02T00:00:00.000Z"],
    [descOld.id, "2026-12-03T00:00:00.000Z"],
    [descNew.id, "2026-12-04T00:00:00.000Z"],
    [commentOld.id, "2026-12-05T00:00:00.000Z"],
    [commentNew.id, "2026-12-06T00:00:00.000Z"],
  ];
  for (const [id, at] of stamps) {
    await workspace.pool.query(
      "UPDATE task SET updated_at = $1 WHERE id = $2",
      [at, id],
    );
  }

  const all = await listTasks(
    workspace,
    member.credentials,
    "q=ferrocyan&comments=true",
  );
  expect(all.data.map((row) => row.id)).toEqual([
    titleNew.id,
    titleOld.id,
    descNew.id,
    descOld.id,
    commentNew.id,
    commentOld.id,
  ]);
  expect(all.data.slice(0, 4).map((row) => row.matchedComment)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(all.data[4]?.matchedComment).toEqual({
    id: onlyComment.id,
    excerpt: "Confirmed ferrocyan backup passed.",
  });
  expect(all.data[5]?.matchedComment).toEqual({
    id: latestComment.id,
    excerpt: "Answer Keep ferrocyan at 72 hours.",
  });

  const byPriority = await listTasks(
    workspace,
    member.credentials,
    "q=ferrocyan&comments=true&sort=priority",
  );
  expect(byPriority.data.map((row) => row.id)).toEqual([
    titleNew.id,
    titleOld.id,
    descNew.id,
    descOld.id,
    commentNew.id,
    commentOld.id,
  ]);

  const manual = "q=ferrocyan&comments=true&team=ENG&sort=manual&limit=5";
  const first = await listTasks(workspace, member.credentials, manual);
  expect(first.data.map((row) => row.id)).toEqual([
    titleOld.id,
    titleNew.id,
    descOld.id,
    descNew.id,
    commentOld.id,
  ]);
  const second = await listTasks(
    workspace,
    member.credentials,
    `${manual}&cursor=${first.nextCursor}`,
  );
  expect(second.data.map((row) => row.id)).toEqual([commentNew.id]);
  expect(second.nextCursor).toBeNull();

  const paged: ListedTask[] = [];
  let cursor: string | null = null;
  do {
    const query = `q=ferrocyan&comments=true&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const step = await listTasks(workspace, member.credentials, query);
    if (cursor === null && step.nextCursor) {
      refused(
        await send(
          workspace.app,
          "GET",
          `/api/v1/tasks?q=ferrocyan&limit=2&cursor=${encodeURIComponent(step.nextCursor)}`,
          { as: member.credentials },
        ),
        "validation",
      );
    }
    paged.push(...step.data);
    cursor = step.nextCursor;
  } while (cursor !== null);
  expect(paged.map((row) => row.id)).toEqual(all.data.map((row) => row.id));

  const toolsResponse = await postMcp(workspace.app, "/mcp", agent, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  expect(toolsResponse.status).toBe(200);
  const toolsBody = (await toolsResponse.json()) as {
    result: { tools: { name: string; description: string }[] };
  };
  const listTasksTool = toolsBody.result.tools.find(
    (tool) => tool.name === "list_tasks",
  );
  expect(listTasksTool?.description).toContain(
    "Before you ask a person, pass `q` with `comments` true to search earlier tasks and comments.",
  );

  const mcpSearch = await postMcp(
    workspace.app,
    "/mcp",
    agent,
    toolCall("list_tasks", { q: "ferrocyan", comments: true, compact: true }),
  );
  expect(mcpSearch.status).toBe(200);
  const mcpBody = (await mcpSearch.json()) as {
    result: {
      structuredContent: {
        data: {
          identifier: string;
          matchedComment?: { id: string; excerpt: string };
        }[];
      };
    };
  };
  expect(
    mcpBody.result.structuredContent.data.map((row) => [
      row.identifier,
      row.matchedComment?.id,
    ]),
  ).toEqual([
    [titleNew.identifier, undefined],
    [titleOld.identifier, undefined],
    [descNew.identifier, undefined],
    [descOld.identifier, undefined],
    [commentNew.identifier, onlyComment.id],
    [commentOld.identifier, latestComment.id],
  ]);
});

test("migration 0073 indexes existing comments without rewriting tables and keeps previous-release comment writes working", async () => {
  const testDb = await createDatabase("empty");
  const { pool } = testDb;
  const db = drizzle({ client: pool });
  await migrate(db, {
    migrationsFolder: migrationsUpTo("0072_task_manual_order"),
  });

  const {
    rows: [ada],
  } = await pool.query<{ id: string }>(
    "INSERT INTO actor (kind, handle, display_name) VALUES ('human', 'ada', 'Ada') RETURNING id",
  );
  const {
    rows: [team],
  } = await pool.query<{ id: string }>(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7()) RETURNING project_id AS id",
  );
  await pool.query(
    "INSERT INTO project (id, key, name, visibility, next_number) VALUES ($1, 'ENG', 'Eng', 'public', 2)",
    [team?.id],
  );
  const {
    rows: [status],
  } = await pool.query<{ id: string }>(
    "INSERT INTO status (project_id, name, type, color, position) VALUES ($1, 'Todo', 'unstarted', '#82868e', 0) RETURNING id",
    [team?.id],
  );
  const {
    rows: [place],
  } = await pool.query<{ id: string }>(
    "INSERT INTO task_alias (project_id, number, task_id) VALUES ($1, 1, uuidv7()) RETURNING task_id AS id",
    [team?.id],
  );
  await pool.query(
    "INSERT INTO task (id, project_id, number, title, status_id, creator_id) VALUES ($1, $2, 1, 'Check keys', $3, $4)",
    [place?.id, team?.id, status?.id, ada?.id],
  );
  const {
    rows: [beforeComment],
  } = await pool.query<{ id: string }>(
    "INSERT INTO comment (task_id, author_id, author_kind, type, body) VALUES ($1, $2, 'human', 'comment', 'ｶｰﾄ72時間で決定') RETURNING id",
    [place?.id, ada?.id],
  );

  const relfilenodes = async () =>
    (
      await pool.query(
        "SELECT relname, relfilenode FROM pg_class WHERE relname IN ('comment', 'task') ORDER BY relname",
      )
    ).rows;
  const beforeNodes = await relfilenodes();

  await migrate(db, { migrationsFolder });

  expect(await relfilenodes()).toEqual(beforeNodes);
  expect(
    (
      await pool.query(
        "SELECT indexname FROM pg_indexes WHERE indexname IN ('comment_search_grams', 'comment_search_words', 'task_search_words') ORDER BY indexname",
      )
    ).rows,
  ).toEqual([
    { indexname: "comment_search_grams" },
    { indexname: "comment_search_words" },
    { indexname: "task_search_words" },
  ]);

  const {
    rows: [legacyWritten],
  } = await pool.query<{ id: string }>(
    "INSERT INTO comment (task_id, author_id, author_kind, type, body) VALUES ($1, $2, 'human', 'comment', 'Legacy release write heliotrope') RETURNING id",
    [place?.id, ada?.id],
  );
  expect(beforeComment?.id).toBeDefined();
  expect(legacyWritten?.id).toBeDefined();

  const workspace = await setUpWorkspace(testDb);
  const foundPre = await listTasks(
    workspace,
    workspace.admin,
    `q=${encodeURIComponent("カート")}&comments=true`,
  );
  expect(foundPre.data.map((row) => row.matchedComment?.id)).toEqual([
    beforeComment?.id,
  ]);

  const foundLegacy = await listTasks(
    workspace,
    workspace.admin,
    "q=heliotrope&comments=true",
  );
  expect(foundLegacy.data.map((row) => row.matchedComment?.id)).toEqual([
    legacyWritten?.id,
  ]);

  await pool.query("UPDATE comment SET deleted_at = now() WHERE id = $1", [
    legacyWritten?.id,
  ]);
  const afterDelete = await listTasks(
    workspace,
    workspace.admin,
    "q=heliotrope&comments=true",
  );
  expect(afterDelete.data).toEqual([]);
});

test("indexed comment search matches plain evaluation of the text condition across Unicode normalization, operators, punctuation, emoji, and one- or two-character queries", async () => {
  const workspace = await setUpWorkspace();
  const eng = await createProject(workspace, workspace.admin, "PROP");
  const bodies = [
    "foo only here",
    "def only here",
    "Ａカ\u3099 combined voiced mark",
    "Ａガ precomposed",
    "日々是好日",
    "72時間で決定しました",
    "ｶｰﾄとｶﾞｲﾄﾞとﾊﾟｽﾜｰﾄﾞ",
    "カートとガイドとパスワード",
    "か\u3099き\u3099ぱ\u309A",
    "ＡＢＣ１２３ fullwidth",
    "İstanbul straße ﬁle ﬁnish",
    "istanbul strasse file finish",
    "Rate 100% on sync_token at C:\\work\\dir",
    "Rate 1000 on synctoken at C:/work/dir",
    "Line one\nLine two\r\nLine three",
    "Ship 🧪🚀 today",
    "Single 🧪 token",
    "Embedded a🧪b emoji",
    "z",
    "zy",
    `For this release, ${"some details. ".repeat(10)}Use cobalt.`,
    `Release notes. ${"some details. ".repeat(10)}Open the release window.`,
  ];

  const ids: string[] = [];
  for (const [index, body] of bodies.entries()) {
    const created = await newTask(workspace, workspace.admin, {
      projectId: eng.id,
      title: `Case ${index + 1}`,
    });
    ids.push(created.id);
    await commentOn(workspace, workspace.admin, created.id, body);
  }

  const queries = [
    '"foo"OR bar',
    '"abc" OR"def"',
    "foo OR def",
    "Ａカ",
    "aガ",
    "日々",
    "々々",
    "決定",
    "ｶﾞｲﾄﾞ",
    "ガイド",
    "ﾊﾟｽ",
    "か\u3099",
    "İ",
    "İstanbul",
    "ß",
    "straße",
    "ﬁ",
    "ﬁle",
    "file",
    "100%",
    "%",
    "sync_token",
    "_",
    "C:\\work",
    "\\",
    "one Line",
    "one\nLine",
    "sync_token 100%",
    "🧪 token",
    "d f",
    "🧪🚀",
    "🧪",
    "z",
    "zy",
    "日",
    "-foo",
    "-foo -def",
    '-"only here"',
    "foo -only",
    "violet OR cobalt",
    '"release window"',
  ];

  const db = drizzle({ client: workspace.pool });
  for (const q of queries) {
    const indexedPage = await listTasks(
      workspace,
      workspace.admin,
      `q=${encodeURIComponent(q)}&comments=true&limit=200`,
    );
    const indexedIds = new Set(indexedPage.data.map((row) => row.id));

    const plainIds = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_indexscan = off`);
      await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      const { rows } = await tx.execute<{ task_id: string }>(
        sql`SELECT DISTINCT task_id FROM comment AS searched WHERE ${commentBodyCondition(q)}`,
      );
      return new Set(rows.map((r) => r.task_id));
    });

    const titleMatchedIds = new Set(
      (
        await listTasks(
          workspace,
          workspace.admin,
          `q=${encodeURIComponent(q)}&limit=200`,
        )
      ).data.map((row) => row.id),
    );
    const expectedUnion = new Set([...titleMatchedIds, ...plainIds]);
    expect(indexedIds, `query=${q}`).toEqual(expectedUnion);
  }

  const excludedTitleTask = await newTask(workspace, workspace.admin, {
    projectId: eng.id,
    title: "foo blocks match",
  });
  await commentOn(
    workspace,
    workspace.admin,
    excludedTitleTask.id,
    "bar comment body",
  );

  for (const skipped of ["z", "İ", "ß", "%", "_", "\\"]) {
    expect(
      await foundIds(workspace, workspace.admin, skipped),
      skipped,
    ).toEqual([]);
  }
  expect(await foundIds(workspace, workspace.admin, "日")).toEqual([ids[4]]);
  expect(new Set(await foundIds(workspace, workspace.admin, "-foo"))).toEqual(
    new Set(ids),
  );
  expect(
    new Set(await foundIds(workspace, workspace.admin, "-foo OR bar")),
  ).toEqual(new Set([...ids, excludedTitleTask.id]));
  expect(
    new Set(await foundIds(workspace, workspace.admin, "-foo OR -blocks")),
  ).toEqual(new Set(ids));
  expect(
    new Set(await foundIds(workspace, workspace.admin, '"foo"OR bar')),
  ).toEqual(new Set([ids[0], excludedTitleTask.id]));
  expect(await foundIds(workspace, workspace.admin, '"abc" OR"def"')).toEqual([
    ids[1],
  ]);
  expect(await foundIds(workspace, workspace.admin, "Ａカ")).toEqual([ids[2]]);
  expect(await foundIds(workspace, workspace.admin, "日々")).toEqual([ids[4]]);
  expect(new Set(await foundIds(workspace, workspace.admin, "ﬁ"))).toEqual(
    new Set([ids[10], ids[11]]),
  );

  const orRows = (
    await listTasks(
      workspace,
      workspace.admin,
      `q=${encodeURIComponent("violet OR cobalt")}&comments=true`,
    )
  ).data;
  expect(orRows.map((task) => task.id)).toEqual([ids[20]]);
  expect(orRows[0]?.matchedComment?.excerpt).toContain("Use cobalt.");

  const phraseRows = (
    await listTasks(
      workspace,
      workspace.admin,
      `q=${encodeURIComponent('"release window"')}&comments=true`,
    )
  ).data;
  expect(phraseRows.map((task) => task.id)).toEqual([ids[21]]);
  expect(phraseRows[0]?.matchedComment?.excerpt).toContain(
    "Open the release window.",
  );
}, 30_000);

test("single Han character searches comments with NFKC forms, private-team visibility, ranking, and limit while excluding single non-Han characters", async () => {
  const workspace = await setUpWorkspace();
  const member = await person(workspace, "hana");
  const visitor = await person(workspace, "guest");
  const pub = await createProject(workspace, workspace.admin, "PUBH");
  const priv = await createProject(workspace, workspace.admin, "PRIVH");
  expect(
    (await changeVisibility(workspace, workspace.admin, "PUBH", "public"))
      .status,
  ).toBe(200);
  await setMember(workspace, "PUBH", member.id);
  await setMember(workspace, "PRIVH", member.id);
  const createdAgent = await addAgentCreatedBy(workspace, member, "hanbot");
  await setMember(workspace, "PUBH", createdAgent.id);
  const agent = await agentToken(workspace, createdAgent);

  const inCommentOnly = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Invoice layout",
    description: "Adjust footer margins.",
  });
  const sealComment = await commentOn(
    workspace,
    member.credentials,
    inCommentOnly.id,
    "請求書PDFの右上に角印の透過PNGを重ねる。あアｶ7!z",
  );
  const inDescription = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "PDF export",
    description: "角印の位置を右上に固定する。",
  });
  const inTitle = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "角印テンプレート",
  });
  const inPrivateComment = await newTask(workspace, member.credentials, {
    projectId: priv.id,
    title: "Internal audit",
  });
  await commentOn(
    workspace,
    member.credentials,
    inPrivateComment.id,
    "機密の印を確認しました。",
  );
  const deletedAndProgress = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Noise task",
  });
  const deleted = await commentOn(
    workspace,
    member.credentials,
    deletedAndProgress.id,
    "削除する印のコメント。",
  );
  await act(
    workspace,
    member.credentials,
    "DELETE",
    `/api/v1/comments/${deleted.id}`,
  );
  await act(
    workspace,
    agent,
    "POST",
    `/api/v1/tasks/${deletedAndProgress.id}/comments`,
    {
      type: "agent_progress",
      body: "進捗ログの印。",
    },
  );
  const nfkcCircled = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Circled form",
  });
  await commentOn(
    workspace,
    member.credentials,
    nfkcCircled.id,
    "㊞を右下に配置。",
  );
  const nfkcCompat = await newTask(workspace, member.credentials, {
    projectId: pub.id,
    title: "Compat form",
  });
  await commentOn(
    workspace,
    member.credentials,
    nfkcCompat.id,
    "入力欄と㈱と𠮷野を確認。",
  );

  const page1 = await listTasks(
    workspace,
    visitor.credentials,
    `q=${encodeURIComponent("印")}&comments=true&limit=2`,
  );
  expect(page1.data.map((row) => row.id)).toEqual([
    inTitle.id,
    inDescription.id,
  ]);
  expect(page1.nextCursor).not.toBeNull();

  const page2 = await listTasks(
    workspace,
    visitor.credentials,
    `q=${encodeURIComponent("印")}&comments=true&limit=2&cursor=${encodeURIComponent(page1.nextCursor ?? "")}`,
  );
  expect(new Set(page2.data.map((row) => row.id))).toEqual(
    new Set([inCommentOnly.id, nfkcCircled.id]),
  );
  const commentRow = page2.data.find((row) => row.id === inCommentOnly.id);
  expect(commentRow?.matchedComment?.id).toBe(sealComment.id);
  expect(commentRow?.matchedComment?.excerpt).toContain("角印");
  expect(page2.nextCursor).toBeNull();

  const memberIds = new Set(
    await foundIds(workspace, member.credentials, "印"),
  );
  expect(memberIds).toEqual(
    new Set([
      inTitle.id,
      inDescription.id,
      inCommentOnly.id,
      nfkcCircled.id,
      inPrivateComment.id,
    ]),
  );
  const visitorIds = new Set(
    await foundIds(workspace, visitor.credentials, "印"),
  );
  expect(visitorIds.has(inPrivateComment.id)).toBe(false);

  expect(new Set(await foundIds(workspace, visitor.credentials, "㊞"))).toEqual(
    new Set([inTitle.id, inDescription.id, inCommentOnly.id, nfkcCircled.id]),
  );
  expect(await foundIds(workspace, visitor.credentials, "欄")).toEqual([
    nfkcCompat.id,
  ]);
  expect(await foundIds(workspace, visitor.credentials, "欄")).toEqual([
    nfkcCompat.id,
  ]);
  expect(await foundIds(workspace, visitor.credentials, "株")).toEqual([
    nfkcCompat.id,
  ]);
  expect(await foundIds(workspace, visitor.credentials, "𠮷")).toEqual([
    nfkcCompat.id,
  ]);

  for (const excluded of ["z", "Ｚ", "あ", "ア", "ｶ", "7", "!"]) {
    expect(
      await foundIds(workspace, visitor.credentials, excluded),
      excluded,
    ).toEqual([]);
  }
}, 15_000);
