import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["@resolay/source"] },
  ssr: { resolve: { conditions: ["@resolay/source"] } },
  test: {
    globalSetup: ["test/postgres.global.ts"],
    setupFiles: ["test/database.setup.ts"],
    include: ["test/teardown/*.case.ts"],
  },
});
