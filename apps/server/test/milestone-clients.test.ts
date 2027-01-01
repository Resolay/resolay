import {
  Milestone,
  MilestoneTask,
  replayNotice,
  visibleWorkNotice,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { listen, send } from "./client.ts";
import { personalToken } from "./fixtures.ts";
import { milestoneOf, milestoneWorld } from "./milestone-fixtures.ts";
import { clientsOf, resourceAnswer, toolAnswer } from "./planning-clients.ts";

test("REST, the CLI, the MCP tools and the MCP resources give the same milestones and remaining tasks", {
  timeout: 60_000,
}, async () => {
  const w = await milestoneWorld();
  const scopes = ["read", "tasks:write"];
  const as = await personalToken(w.workspace, w.mia, scopes);
  const url = await listen(w.workspace.app);
  const { cli, connect } = clientsOf(url, as.secret, "milestone");
  const [stdio, http, readonly] = await Promise.all([
    connect("stdio"),
    connect("/mcp"),
    connect("/mcp/readonly"),
  ]);
  const { sign, mail } = w.tasks;
  const write = (key: string, etag: string) => [
    ...["--idempotency-key", key, "--if-match", etag],
  ];
  const tag = await w.setTag(as);
  const create = () =>
    cli(["create", "--project", w.home, ...write("cli", tag)], {
      ...w.body,
      taskIds: [sign],
    });
  const byCli = Milestone.parse(await create());
  expect(await create()).toEqual({ ...byCli, notice: replayNotice });
  const call = {
    ...{ ...w.body, outcomeId: w.home, name: "From a tool", taskIds: [mail] },
    ...{ idempotencyKey: "tool", ifMatch: await w.setTag(as) },
  };
  const byTool = Milestone.parse(
    await toolAnswer(stdio, "save_milestone", call),
  );
  expect(await toolAnswer(http, "save_milestone", call)).toEqual({
    ...byTool,
    notice: replayNotice,
  });
  const renamed = Milestone.parse(
    await cli(["update", byCli.id, ...write("cli-edit", byCli.etag)], {
      name: "Renamed",
    }),
  );
  const moved = await toolAnswer(http, "save_milestone", {
    ...{ id: byCli.id, targetOn: "2027-04-30" },
    ...{ idempotencyKey: "tool-edit", ifMatch: renamed.etag },
  });
  const item = milestoneOf(await w.get(as, byCli.id), 200);
  expect(item).toMatchObject({ name: "Renamed", targetOn: "2027-04-30" });
  expect(moved).toEqual(item);

  const list = (await w.list(as)).body;
  expect(list).toMatchObject({ data: [byTool, item] });
  const left = await w.tasksOf(as, item.id);
  expect(left).toMatchObject({
    notice: visibleWorkNotice,
    counts: { initial: 1, remaining: 1 },
    data: [{ id: sign }],
  });
  const narrow = { bucket: "remaining", teamId: w.eng.id, limit: 1 };
  const query = `?bucket=remaining&teamId=${w.eng.id}&limit=1`;
  const narrowed = await w.tasksOf(as, item.id, query);
  expect(await cli(["list", "--project", w.home])).toEqual(list);
  expect(await cli(["get", item.id])).toEqual(item);
  expect(await cli(["tasks", item.id])).toEqual(left);
  const filters = ["--bucket", "remaining", "--team", w.eng.id, "--limit", "1"];
  expect(await cli(["tasks", item.id, ...filters])).toEqual(narrowed);
  for (const mcp of [stdio, http, readonly]) {
    const tool = (name: string, input: object) => toolAnswer(mcp, name, input);
    const milestoneId = item.id;
    expect(await tool("list_milestones", { outcomeId: w.home })).toEqual(list);
    expect(await tool("get_milestone", { id: item.id })).toEqual(item);
    expect(await tool("list_milestone_tasks", { milestoneId })).toEqual(left);
    expect(
      await tool("list_milestone_tasks", { milestoneId, ...narrow }),
    ).toEqual(narrowed);
    for (const [uri, expected] of [
      [`outcomes/${w.home}/milestones`, list],
      [`milestones/${item.id}`, item],
      [`milestones/${item.id}/tasks`, left],
    ] as const)
      expect(await resourceAnswer(mcp, `resolay://${uri}`)).toEqual(expected);
  }
  const { tools } = await readonly.listTools();
  expect(tools.map(({ name }) => name)).not.toContain("save_milestone");
});

test("REST, the CLI and the MCP tools change, move and give the same task of a milestone", {
  timeout: 60_000,
}, async () => {
  const w = await milestoneWorld();
  const as = await personalToken(w.workspace, w.mia, ["read", "tasks:write"]);
  const url = await listen(w.workspace.app);
  const { cli, connect } = clientsOf(url, as.secret, "milestone");
  const [stdio, http] = await Promise.all([connect("stdio"), connect("/mcp")]);
  const { sign: taskId, mail } = w.tasks;
  const from = await w.created({ taskIds: [taskId] });
  const to = await w.created({ taskIds: [mail] });
  const agreed = async ({ id }: Milestone) => {
    const path = `/api/v1/milestones/${id}/tasks/${taskId}`;
    const { body } = await send(w.workspace.app, "GET", path, { as });
    expect(await cli(["task", id, taskId])).toEqual(body);
    const target = { milestoneId: id, taskId };
    for (const mcp of [stdio, http])
      expect(await toolAnswer(mcp, "get_milestone_task", target)).toEqual(body);
    return MilestoneTask.parse(body);
  };
  const first = await agreed(from);
  const byCli = ["--idempotency-key", "cli", "--if-match", first.etag];
  const exclude = () => cli(["exclude", from.id, taskId, ...byCli]);
  const excluded = await exclude();
  expect(excluded).toEqual({ ...(await agreed(from)), included: false });
  const replayed = { notice: replayNotice };
  expect(await exclude()).toEqual({ ...Object(excluded), ...replayed });
  const { etag: ifMatch } = MilestoneTask.parse(excluded);
  const restored = await toolAnswer(stdio, "save_milestone_task", {
    ...{ milestoneId: from.id, taskId, included: true },
    ...{ idempotencyKey: "restore", ifMatch },
  });
  expect(restored).toEqual({ ...first, etag: (await agreed(from)).etag });

  const old = await agreed(from);
  const call = {
    ...{ milestoneId: to.id, taskId, included: true },
    from: { milestoneId: from.id, etag: old.etag },
    ...{ idempotencyKey: "move", ifMatch: (await agreed(to)).etag },
  };
  const moved = await toolAnswer(http, "save_milestone_task", call);
  expect(moved).toEqual(await agreed(to));
  expect(moved).toMatchObject({ origin: "added", included: true });
  const back = await cli([
    ...["include", from.id, taskId, "--idempotency-key", "back"],
    ...["--if-match", (await agreed(from)).etag],
    ...["--from", to.id, "--from-if-match", MilestoneTask.parse(moved).etag],
  ]);
  expect(back).toEqual(await agreed(from));
  expect(back).toMatchObject({ origin: "initial", included: true });
  expect((await agreed(to)).included).toBe(false);
});
