import type { Task } from "@resolay/schema";
import { expect, test } from "vitest";
import { send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  listTasks,
  newTask,
  patchTask,
  person,
  statusIdOf,
} from "./task-fixtures.ts";

async function setUpTeam() {
  const workspace = await setUpWorkspace();
  const ada = await person(workspace, "ada");
  const eng = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", ada.id);
  const statuses = {
    todo: await statusIdOf(workspace, "ENG", "unstarted"),
    done: await statusIdOf(workspace, "ENG", "completed"),
    canceled: await statusIdOf(workspace, "ENG", "canceled"),
  };
  const create = (title: string, statusId = statuses.todo) =>
    newTask(workspace, ada.credentials, {
      projectId: eng.id,
      title,
      statusId,
    });
  return { workspace, ada, eng, statuses, create };
}

async function allPages(
  workspace: Awaited<ReturnType<typeof setUpTeam>>["workspace"],
  as: Awaited<ReturnType<typeof setUpTeam>>["ada"]["credentials"],
  query: string,
  onPage?: (pageIndex: number) => Promise<void>,
): Promise<Task[]> {
  const collected: Task[] = [];
  let cursor: string | null = null;
  for (let i = 0; ; i++) {
    const page = await listTasks(
      workspace,
      as,
      `${query}${cursor ? `&cursor=${cursor}` : ""}`,
    );
    collected.push(...page.data);
    if (onPage) await onPage(i);
    if (page.nextCursor === null) return collected;
    cursor = page.nextCursor;
  }
}

test("finishedAt and -finishedAt order completed and canceled tasks by finish time with unfinished last and ID as tie-breaker", async () => {
  const { workspace, ada, statuses, create } = await setUpTeam();
  const openA = await create("Open A");
  const doneOld = await create("Done old", statuses.done);
  const tiedDone = await create("Tied done", statuses.done);
  const tiedCanceled = await create("Tied canceled", statuses.canceled);
  const canceledNew = await create("Canceled new", statuses.canceled);
  const openB = await create("Open B");

  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-01T10:00:00.000Z' WHERE id = $1",
    [doneOld.id],
  );
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-02T10:00:00.000Z' WHERE id = $1",
    [tiedDone.id],
  );
  await workspace.pool.query(
    "UPDATE task SET canceled_at = '2026-12-02T10:00:00.000Z' WHERE id = $1",
    [tiedCanceled.id],
  );
  await workspace.pool.query(
    "UPDATE task SET canceled_at = '2026-12-03T10:00:00.000Z' WHERE id = $1",
    [canceledNew.id],
  );

  const tiedDesc = [tiedDone.id, tiedCanceled.id].toSorted().toReversed();
  const openDesc = [openA.id, openB.id].toSorted().toReversed();
  const expectedDesc = [canceledNew.id, ...tiedDesc, doneOld.id, ...openDesc];
  const expectedAsc = [
    doneOld.id,
    ...tiedDesc.toReversed(),
    canceledNew.id,
    ...openDesc.toReversed(),
  ];

  const descAll = await listTasks(
    workspace,
    ada.credentials,
    "project=ENG&sort=-finishedAt",
  );
  expect(descAll.data.map((t) => t.id)).toEqual(expectedDesc);

  const ascAll = await listTasks(
    workspace,
    ada.credentials,
    "project=ENG&sort=finishedAt",
  );
  expect(ascAll.data.map((t) => t.id)).toEqual(expectedAsc);

  const descPaged = await allPages(
    workspace,
    ada.credentials,
    "project=ENG&sort=-finishedAt&limit=1",
  );
  expect(descPaged.map((t) => t.id)).toEqual(expectedDesc);

  const ascPaged = await allPages(
    workspace,
    ada.credentials,
    "project=ENG&sort=finishedAt&limit=1",
  );
  expect(ascPaged.map((t) => t.id)).toEqual(expectedAsc);

  const firstDesc = await listTasks(
    workspace,
    ada.credentials,
    "project=ENG&sort=-finishedAt&limit=1",
  );
  const wrongSort = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks?project=ENG&sort=finishedAt&limit=1&cursor=${firstDesc.nextCursor}`,
    { as: ada.credentials },
  );
  expect(wrongSort.status).toBe(400);
});

test("finishedAt and -finishedAt page one by one over sub-millisecond finish times and multiple unfinished tasks", async () => {
  const { workspace, ada, statuses, create } = await setUpTeam();
  const first = await create("First task", statuses.done);
  const second = await create("Second task", statuses.canceled);
  const openFirst = await create("Open 1");
  const openSecond = await create("Open 2");

  const [lowId, highId] = [first.id, second.id].toSorted();
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-01T10:00:00.000900Z', canceled_at = NULL WHERE id = $1",
    [lowId],
  );
  await workspace.pool.query(
    "UPDATE task SET completed_at = NULL, canceled_at = '2026-12-01T10:00:00.000100Z' WHERE id = $1",
    [highId],
  );

  const openAsc = [openFirst.id, openSecond.id].toSorted();
  const openDesc = openAsc.toReversed();

  const collectWithCursors = async (sort: "finishedAt" | "-finishedAt") => {
    const ids: string[] = [];
    const keys: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i++) {
      const page = await listTasks(
        workspace,
        ada.credentials,
        `project=ENG&sort=${sort}&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
      );
      ids.push(...page.data.map((t) => t.id));
      if (page.nextCursor === null) return { ids, keys };
      const decoded = JSON.parse(
        Buffer.from(page.nextCursor, "base64url").toString("utf8"),
      ) as { key: string };
      keys.push(decoded.key);
      cursor = page.nextCursor;
    }
    throw new Error("Cursor continued past the fourth task");
  };

  expect(await collectWithCursors("-finishedAt")).toEqual({
    ids: [lowId, highId, ...openDesc],
    keys: [
      "2026-12-01T10:00:00.000900Z",
      "2026-12-01T10:00:00.000100Z",
      "-infinity",
    ],
  });
  expect(await collectWithCursors("finishedAt")).toEqual({
    ids: [highId, lowId, ...openAsc],
    keys: [
      "2026-12-01T10:00:00.000100Z",
      "2026-12-01T10:00:00.000900Z",
      "infinity",
    ],
  });
});

test("paging by -finishedAt handles tasks reopened and refinished between pages", async () => {
  const { workspace, ada, statuses, create } = await setUpTeam();
  const oldest = await create("Oldest", statuses.done);
  const reopened = await create("Reopened", statuses.done);
  const refinished = await create("Refinished", statuses.done);
  const newest = await create("Newest", statuses.done);
  const staysOpen = await create("Stays open");

  await workspace.pool.query(
    "UPDATE task SET completed_at = '2000-12-01T10:00:00.000Z' WHERE id = $1",
    [oldest.id],
  );
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2000-12-02T10:00:00.000Z' WHERE id = $1",
    [reopened.id],
  );
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2000-12-03T10:00:00.000Z' WHERE id = $1",
    [refinished.id],
  );
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2000-12-04T10:00:00.000Z' WHERE id = $1",
    [newest.id],
  );

  const seen = await allPages(
    workspace,
    ada.credentials,
    "project=ENG&sort=-finishedAt&limit=1",
    async (pageIndex) => {
      if (pageIndex === 0) {
        await patchTask(workspace, ada.credentials, reopened.id, {
          statusId: statuses.todo,
        });
        await patchTask(workspace, ada.credentials, refinished.id, {
          statusId: statuses.todo,
        });
        await patchTask(workspace, ada.credentials, refinished.id, {
          statusId: statuses.done,
        });
      }
    },
  );
  const ids = seen.map((t) => t.id);
  const openDesc = [reopened.id, staysOpen.id].toSorted().toReversed();
  expect(ids).toEqual([newest.id, oldest.id, ...openDesc]);
});

test("MCP list_tasks accepts finishedAt and -finishedAt", async () => {
  const { workspace, statuses, create } = await setUpTeam();
  const agent = await addAgent(workspace, "sorter");
  await setMember(workspace, "ENG", agent.id);
  const credentials = await agentToken(workspace, agent);

  const open = await create("Open");
  const first = await create("First done", statuses.done);
  const second = await create("Second canceled", statuses.canceled);
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-01T10:00:00.000Z' WHERE id = $1",
    [first.id],
  );
  await workspace.pool.query(
    "UPDATE task SET canceled_at = '2026-12-02T10:00:00.000Z' WHERE id = $1",
    [second.id],
  );

  const callList = async (sort: string) => {
    const res = await postMcp(
      workspace.app,
      "/mcp",
      credentials,
      toolCall("list_tasks", { team: "ENG", sort }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { structuredContent: { data: Task[] } };
    };
    return body.result.structuredContent.data;
  };

  expect((await callList("-finishedAt")).map((t) => t.id)).toEqual([
    second.id,
    first.id,
    open.id,
  ]);
  expect((await callList("finishedAt")).map((t) => t.id)).toEqual([
    first.id,
    second.id,
    open.id,
  ]);
});
