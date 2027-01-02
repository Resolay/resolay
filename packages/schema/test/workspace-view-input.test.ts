import { expect, test } from "vitest";
import { openApiDocument } from "../src/openapi.ts";
import {
  createWorkspaceViewRoute,
  updateWorkspaceViewRoute,
} from "../src/views.ts";

const CreateWorkspaceView =
  createWorkspaceViewRoute.request.body.content["application/json"].schema;
const UpdateWorkspaceView =
  updateWorkspaceViewRoute.request.body.content["application/json"].schema;
const standard = CreateWorkspaceView.parse({ name: "Open" }).display;
const project = { taskGrouping: "none", groupByProject: true };
const noGrouping = { taskGrouping: "none", groupByProject: false };

test.each([
  [{}, standard],
  [{ fieldPriority: false }, { ...standard, fieldPriority: false }],
  [{ taskGrouping: "none" }, { ...standard, taskGrouping: "none" }],
  [project, { ...standard, ...project }],
  [noGrouping, { ...standard, ...noGrouping }],
  [{ taskGrouping: "team" }, { ...standard, taskGrouping: "team" }],
])(
  "the display %j is filled in once, and reading the result again changes nothing",
  (display, filled) => {
    for (const input of [
      CreateWorkspaceView.safeParse({ name: "Open", display }),
      UpdateWorkspaceView.safeParse({ display }),
    ]) {
      expect(input.data?.display).toEqual(filled);
      expect(
        UpdateWorkspaceView.parse({ display: input.data?.display }),
      ).toEqual({ display: filled });
    }
  },
);

test.each([
  { groupByProject: true },
  { groupByProject: false },
  { fieldPriority: false, groupByProject: false },
  { taskGrouping: "team", groupByProject: true },
])("the choices %j are refused before a grouping is filled in", (choices) => {
  for (const { error } of [
    CreateWorkspaceView.safeParse({ name: "Open", display: choices }),
    UpdateWorkspaceView.safeParse({ display: choices }),
    UpdateWorkspaceView.safeParse({ personalDisplay: choices }),
  ])
    expect(error?.issues).toMatchObject([
      { path: [expect.stringMatching(/isplay$/), "groupByProject"] },
    ]);
});

test("the API description names the grouping that is filled in", () => {
  const described = JSON.stringify(openApiDocument().components?.schemas);
  const { taskGrouping } =
    JSON.parse(described).UpdateWorkspaceView.properties.display.properties;
  expect(taskGrouping.default).toBe(standard.taskGrouping);
});
