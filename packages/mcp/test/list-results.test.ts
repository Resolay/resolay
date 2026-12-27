import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@resolay/sdk";
import { expect, test } from "vitest";
import { createMcpServer } from "../src/index.ts";

async function connect(api: ReturnType<typeof createClient>) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(api).connect(serverSide);
  const client = new Client({ name: "reader", version: "1" });
  await client.connect(clientSide);
  return client;
}

test("an empty list response with status 204 has no tool content", async () => {
  const client = await connect(
    createClient({
      fetch: async () => new Response(null, { status: 204 }),
    }),
  );
  try {
    const empty = await client.callTool({
      name: "list_templates",
      arguments: { team: "ENG" },
    });
    expect(empty).toEqual({ content: [] });
  } finally {
    await client.close();
  }
});

test("listing reports a skipped status but a lookup needs the whole list", async () => {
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
        data: [
          status,
          {
            ...status,
            id: "0190f6a0-0000-7000-8000-000000000003",
            name: "Planned",
            type: "later",
          },
        ],
        nextCursor: null,
      }),
  });
  const client = await connect(api);
  try {
    const list = await client.callTool({
      name: "list_task_statuses",
      arguments: { project: "ENG" },
    });
    const expected = {
      data: [{ ...status, teamId: status.projectId }],
      unreadableCount: 1,
    };
    expect(list.structuredContent).toEqual(expected);
    expect(list.content).toEqual([
      { type: "text", text: JSON.stringify(list.structuredContent) },
      { type: "text", text: "Could not read 1 item." },
    ]);
    const lookup = await client.callTool({
      name: "get_task_status",
      arguments: { project: "ENG", name: "Working" },
    });
    expect(lookup.isError).toBe(true);
  } finally {
    await client.close();
  }
});
