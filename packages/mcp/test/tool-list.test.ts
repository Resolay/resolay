import { deprecationReason } from "@resolay/schema";
import { expect, test } from "vitest";
import { stableToolList } from "../src/tool-list.ts";

test("the tool list drops every description but keeps an input property named description", () => {
  expect(
    stableToolList([
      {
        name: "create_task",
        description: "Creates a task.",
        inputSchema: {
          type: "object",
          description: "The task to create.",
          properties: {
            title: { type: "string", description: "The title." },
            description: {
              type: "string",
              description: "The body, as Markdown.",
            },
            labels: {
              type: "array",
              items: { type: "string", description: "A label name." },
            },
          },
          required: ["title"],
        },
      },
    ]),
  ).toEqual({
    tools: [
      {
        name: "create_task",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            labels: { type: "array", items: { type: "string" } },
          },
          required: ["title"],
        },
      },
    ],
  });
});

test("a tool whose description starts with the deprecation reason is marked deprecated, and no other tool is", () => {
  expect(
    stableToolList([
      {
        name: "create_label",
        description: `${deprecationReason("save_label")} Creates a label.`,
        inputSchema: {},
      },
      {
        name: "save_label",
        description:
          "Saves a label. Deprecated: create_label is the older tool.",
        inputSchema: {},
      },
      { name: "whoami", inputSchema: {} },
    ]),
  ).toEqual({
    tools: [
      { name: "create_label", deprecated: true, inputSchema: {} },
      { name: "save_label", inputSchema: {} },
      { name: "whoami", inputSchema: {} },
    ],
  });
});

test("the tool list is sorted by tool name", () => {
  expect(
    stableToolList(
      ["whoami", "get_task", "list_tasks"].map((name) => ({
        name,
        inputSchema: {},
      })),
    ).tools.map(({ name }) => name),
  ).toEqual(["get_task", "list_tasks", "whoami"]);
});
