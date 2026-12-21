import { writeFileSync } from "node:fs";
import { openApiDocument } from "./openapi.ts";

writeFileSync(
  process.argv[2] ?? new URL("../openapi.json", import.meta.url),
  `${JSON.stringify(openApiDocument(), null, 2)}\n`,
);
