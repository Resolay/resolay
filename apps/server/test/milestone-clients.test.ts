import { Milestone, replayNotice, visibleWorkNotice } from "@resolay/schema";
import { expect, test } from "vitest";
import { listen } from "./client.ts";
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
