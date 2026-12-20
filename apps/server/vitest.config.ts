import { defineProject } from "vitest/config";

export default defineProject({
  resolve: { conditions: ["@resolay/source"] },
  ssr: { resolve: { conditions: ["@resolay/source"] } },
  test: {
    globalSetup: ["test/postgres.global.ts"],
    setupFiles: ["test/database.setup.ts"],
    include: ["test/**/*.test.ts"],
  },
});
