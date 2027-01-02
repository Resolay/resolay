import { deprecationReason } from "@resolay/schema";
import { expect, test } from "vitest";
import { stableToolList } from "../src/tool-list.ts";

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
