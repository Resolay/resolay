import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TaskDetail } from "@resolay/schema";
import { expect, onTestFinished, test, vi } from "vitest";
import { listen, send } from "./client.ts";
import {
  adminId,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  act,
  listTasks,
  newTask,
  patchTask,
  person,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function team() {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const project = await createProject(workspace, admin, "ENG");
  const writer = await adminId(workspace);
  const statusId = await statusIdOf(workspace, project.key, "unstarted");
  const add = (title: string, fields: Record<string, unknown> = {}) =>
    newTask(workspace, admin, {
      title,
      projectId: project.id,
      statusId,
      ...fields,
    });
  const reviewer = async () => {
    const reader = await person(workspace, "reviewer");
    await setMember(workspace, project.key, reader.id);
    return reader;
  };
  const list = async (flag = "handoffLine=true") =>
    (await listTasks(workspace, admin, `project=${project.key}&${flag}`)).data;
  return { workspace, admin, project, writer, add, list, reviewer };
}

test("only an opted-in task list gives the latest relay change and current status", async () => {
  const { workspace, admin, writer, add, list } = await team();
  const unassigned = await add("Unassigned");
  const assigned = await add("Assigned", { assigneeId: writer });
  const detail = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${assigned.id}?include=relay`,
    { as: admin },
  );
  const change = TaskDetail.parse(detail.body).relay?.at(-1)?.change;
  expect(change).toBeDefined();
  expect(await list()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: unassigned.id, lastHandoff: null }),
      expect.objectContaining({
        id: assigned.id,
        lastHandoff: {
          actorId: writer,
          at: change?.createdAt,
          text: null,
        },
        statusType: "unstarted",
        statusName: expect.any(String),
      }),
    ]),
  );
  for (const flag of ["", "handoffLine=false"]) {
    for (const row of await list(flag)) {
      expect(row).not.toHaveProperty("lastHandoff");
      expect(row).not.toHaveProperty("statusName");
      expect(row).not.toHaveProperty("statusType");
    }
  }
});

test("the newest note reflects edits, and deleting it leaves the hand-off without text", async () => {
  const { workspace, admin, writer, add, list, reviewer } = await team();
  const reader = await reviewer();
  const task = await add("Review", {
    assigneeId: writer,
    handoffNote: "Earlier note",
  });
  const { change } = written(
    await patchTask(workspace, admin, task.id, {
      assigneeId: reader.id,
      handoffNote: "Please review",
    }),
  );
  if (!change?.handoff) throw new Error("Expected a hand-off note");
  const at = change.change.createdAt;
  const path = `/api/v1/comments/${change.handoff.id}`;
  const line = async () => (await list())[0]?.lastHandoff;
  expect(await line()).toEqual({ actorId: writer, at, text: "Please review" });
  await act(workspace, admin, "PATCH", path, {
    body: "<!-- blank -->\n**Ready** for [review](/tasks).\nSecond line.",
  });
  expect(await line()).toEqual({
    actorId: writer,
    at,
    text: "Ready for review.",
  });
  await act(workspace, admin, "PATCH", path, {
    body: `${"😀".repeat(121)}\nSecond line.`,
  });
  expect(await line()).toEqual({
    actorId: writer,
    at,
    text: `${"😀".repeat(119)}…`,
  });
  await act(workspace, admin, "PATCH", path, { body: "<!-- blank -->" });
  expect(await line()).toEqual({ actorId: writer, at, text: null });
  await act(workspace, admin, "PATCH", path, { body: "Final wording" });
  await act(workspace, admin, "DELETE", path);
  expect(await line()).toEqual({ actorId: writer, at, text: null });
});

test("the list reads the latest change and edited note in one statement", async () => {
  const { workspace, admin, writer, add, list } = await team();
  const { change } = written(
    await patchTask(workspace, admin, (await add("Review")).id, {
      assigneeId: writer,
      handoffNote: "Early wording",
    }),
  );
  if (!change?.handoff) throw new Error("Expected a hand-off note");
  await act(
    workspace,
    admin,
    "PATCH",
    `/api/v1/comments/${change.handoff.id}`,
    { body: `Final wording\n${"extra ".repeat(600)}` },
  );
  const queries = vi.spyOn(workspace.pool, "query");
  try {
    expect((await list())[0]?.lastHandoff).toEqual({
      actorId: writer,
      at: change.change.createdAt,
      text: "Final wording",
    });
    const related = queries.mock.calls
      .map(([query]: [string | { text: string }, ...unknown[]]) =>
        typeof query === "string" ? query : query.text,
      )
      .filter((text) => /\b(?:task_change|comment)\b/.test(text));
    expect(related).toEqual([
      expect.stringMatching(
        /left join lateral .*from "task_change".*left join "comment"/i,
      ),
    ]);
  } finally {
    queries.mockRestore();
  }
});

test("ties prefer the greatest change ID and a reopened task keeps its last hand-off", async () => {
  const { workspace, admin, project, writer, add, list, reviewer } =
    await team();
  const reader = await reviewer();
  const task = await add("Follow up", {
    assigneeId: writer,
    handoffNote: "Earlier note",
  });
  written(
    await patchTask(workspace, admin, task.id, {
      assigneeId: reader.id,
      handoffNote: "Keep this note",
    }),
  );
  const at = "2026-01-01T00:00:00.000Z";
  await workspace.pool.query(
    "update task_change set created_at = $1 where task_id = $2",
    [at, task.id],
  );
  for (const type of ["completed", "unstarted"] as const) {
    written(
      await patchTask(workspace, admin, task.id, {
        statusId: await statusIdOf(workspace, project.key, type),
      }),
    );
    expect((await list())[0]).toMatchObject({
      statusType: type,
      lastHandoff: { actorId: writer, at, text: "Keep this note" },
    });
  }
});

test("hand-off lines follow private team access on REST and MCP", {
  timeout: 20_000,
}, async () => {
  const { workspace, admin, project, writer, add, list } = await team();
  const member = await person(workspace, "member");
  const task = await add("Team work", {
    assigneeId: writer,
    handoffNote: "Team note",
  });
  expect(
    (await changeVisibility(workspace, admin, project.key, "public")).status,
  ).toBe(200);
  expect(
    (await listTasks(workspace, member.credentials, "handoffLine=true")).data,
  ).toMatchObject([{ id: task.id, lastHandoff: { text: "Team note" } }]);
  expect(
    (await changeVisibility(workspace, admin, project.key, "private")).status,
  ).toBe(200);
  expect((await list())[0]?.lastHandoff?.text).toBe("Team note");
  expect(
    (await listTasks(workspace, member.credentials, "handoffLine=true")).data,
  ).toEqual([]);

  const url = await listen(workspace.app);
  const cli = fileURLToPath(
    new URL("../../../packages/cli/src/main.ts", import.meta.url),
  );
  for (const credentials of [admin, member.credentials]) {
    const { secret } = await personalToken(workspace, credentials, ["read"]);
    const transports = [
      new StreamableHTTPClientTransport(new URL("/mcp/readonly", url), {
        requestInit: { headers: { authorization: `Bearer ${secret}` } },
      }),
      new StdioClientTransport({
        command: process.execPath,
        args: ["--conditions=@resolay/source", cli, "mcp"],
        env: { RESOLAY_URL: url, RESOLAY_TOKEN: secret },
        stderr: "pipe",
      }),
    ];
    for (const transport of transports) {
      const client = new Client({ name: "test", version: "0.0.0" });
      await client.connect(transport);
      onTestFinished(() => client.close());
      for (const compact of [false, true]) {
        const call = (handoffLine?: boolean) =>
          client.callTool({
            name: "list_tasks",
            arguments: { compact, handoffLine },
          });
        const enriched = await call(true);
        expect(enriched.isError).toBeFalsy();
        if (credentials !== admin) {
          expect(enriched.structuredContent).toEqual({
            data: [],
            nextCursor: null,
          });
          continue;
        }
        const base = (await call()).structuredContent as {
          data: Record<string, unknown>[];
        };
        const enrichedRows = enriched.structuredContent as {
          data: Record<string, unknown>[];
        };
        const row = base.data[0];
        expect(row).not.toHaveProperty("lastHandoff");
        expect(enrichedRows.data).toEqual([
          {
            ...row,
            id: task.id,
            version: task.version,
            holderId: writer,
            assigneeId: writer,
            lastHandoff: {
              actorId: writer,
              at: expect.any(String),
              text: "Team note",
            },
            statusType: "unstarted",
            statusName: expect.any(String),
          },
        ]);
        if (compact) expect(row).not.toHaveProperty("id");
        expect((await call(false)).structuredContent).toEqual(base);
      }
    }
  }
});
