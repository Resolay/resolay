import { writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { deprecationPrefix } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { createMcpServer } from "./index.ts";

type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

const keysHoldingSchemasByName = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
]);

function withoutDescriptions(schema: JsonValue): JsonValue {
  if (Array.isArray(schema)) return schema.map(withoutDescriptions);
  if (schema === null || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => key !== "description")
      .map(([key, value]) => [
        key,
        keysHoldingSchemasByName.has(key) &&
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).map(([name, named]) => [
                name,
                withoutDescriptions(named),
              ]),
            )
          : withoutDescriptions(value),
      ]),
  );
}

const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
await createMcpServer(createClient()).connect(serverSide);
const client = new Client({ name: "write-tools", version: "0" });
await client.connect(clientSide);
const { tools } = await client.listTools();
await client.close();

const stableTools = tools
  .map(({ name, description, inputSchema }) => ({
    name,
    ...(description?.startsWith(deprecationPrefix) ? { deprecated: true } : {}),
    inputSchema: withoutDescriptions(inputSchema as JsonValue),
  }))
  .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

writeFileSync(
  new URL("../tools.json", import.meta.url),
  `${JSON.stringify({ tools: stableTools }, null, 2)}\n`,
);
