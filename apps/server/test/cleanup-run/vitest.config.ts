import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  resolve: { conditions: ["@resolay/source"] },
  ssr: { resolve: { conditions: ["@resolay/source"] } },
  test: {
    globalSetup: ["test/postgres.global.ts"],
    include: ["test/cleanup-run/run.scenario.ts"],
  },
});
