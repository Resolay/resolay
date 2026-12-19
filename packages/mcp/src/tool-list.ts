import { deprecationPrefix } from "@resolay/schema";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

type ListedTool = {
  name: string;
  description?: string | undefined;
  inputSchema: JsonValue;
};

export type StableTool = {
  name: string;
  deprecated?: true;
  inputSchema: JsonValue;
};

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

export function stableToolList(tools: ListedTool[]): { tools: StableTool[] } {
  return {
    tools: tools
      .map(
        ({ name, description, inputSchema }): StableTool => ({
          name,
          ...(description?.startsWith(deprecationPrefix)
            ? { deprecated: true }
            : {}),
          inputSchema: withoutDescriptions(inputSchema),
        }),
      )
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  };
}
