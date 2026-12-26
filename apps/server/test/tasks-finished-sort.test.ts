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

test("paging by -finishedAt returns unchanged tasks once while other tasks finish or reopen", async () => {
  const { workspace, ada, statuses, create } = await setUpTeam();
  const oldest = await create("Oldest", statuses.done);
  const middle = await create("Middle", statuses.done);
  const newest = await create("Newest", statuses.done);
  const staysOpen = await create("Stays open");
  const finishesDuring = await create("Finishes during");

  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-01T10:00:00.000Z' WHERE id = $1",
    [oldest.id],
  );
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-02T10:00:00.000Z' WHERE id = $1",
    [middle.id],
  );
  await workspace.pool.query(
    "UPDATE task SET completed_at = '2026-12-03T10:00:00.000Z' WHERE id = $1",
    [newest.id],
  );

  const seen = await allPages(
    workspace,
    ada.credentials,
    "project=ENG&sort=-finishedAt&limit=1",
    async (pageIndex) => {
      if (pageIndex === 0) {
        await patchTask(workspace, ada.credentials, finishesDuring.id, {
          statusId: statuses.done,
        });
        await patchTask(workspace, ada.credentials, oldest.id, {
          title: "Oldest edited",
        });
      }
    },
  );
  const ids = seen.map((t) => t.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const unchanged of [newest.id, middle.id, oldest.id, staysOpen.id]) {
    expect(ids.filter((id) => id === unchanged)).toHaveLength(1);
  }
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
