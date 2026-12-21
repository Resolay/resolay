import { writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@resolay/sdk";
import { createMcpServer } from "./index.ts";
import { type JsonValue, stableToolList } from "./tool-list.ts";

const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
await createMcpServer(createClient()).connect(serverSide);
const client = new Client({ name: "write-tools", version: "0" });
await client.connect(clientSide);
const { tools } = await client.listTools();
await client.close();

writeFileSync(
  process.argv[2] ?? new URL("../tools.json", import.meta.url),
  `${JSON.stringify(
    stableToolList(
      tools.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema: inputSchema as JsonValue,
      })),
    ),
    null,
    2,
  )}\n`,
);
