import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@resolay/sdk";
import { expect, test } from "vitest";
import { createMcpServer } from "../src/index.ts";

test("status tools report how many entries they could not read", async () => {
  const status = {
    id: "0190f6a0-0000-7000-8000-000000000001",
    projectId: "0190f6a0-0000-7000-8000-000000000002",
    name: "Working",
    color: "#123456",
    type: "started",
    position: 0,
  };
  const api = createClient({
    fetch: async () =>
      Response.json({
        data: [status, { ...status, type: "later" }],
        nextCursor: null,
      }),
  });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(api).connect(serverSide);
  const client = new Client({ name: "reader", version: "1" });
  await client.connect(clientSide);
  try {
    for (const name of ["list_task_statuses", "get_task_status"]) {
      const args =
        name === "list_task_statuses"
          ? { project: "ENG" }
          : { project: "ENG", name: "Working" };
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      expect(result.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining("Working") }),
        { type: "text", text: "Could not read 1 item." },
      ]);
    }
  } finally {
    await client.close();
  }
});
