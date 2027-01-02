import { defineProject } from "vitest/config";
import "../../scripts/clean-run-direct.ts";

export default defineProject({
  resolve: { conditions: ["@resolay/source"] },
  ssr: { resolve: { conditions: ["@resolay/source"] } },
  test: {
    globalSetup: ["test/postgres.global.ts", "test/cli.global.ts"],
    setupFiles: ["test/database.setup.ts", "test/password-cost.setup.ts"],
    include: ["test/**/*.test.ts"],
  },
});
