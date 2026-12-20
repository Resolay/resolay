import { defineProject } from "vitest/config";

export default defineProject({
  resolve: { conditions: ["@resolay/source"] },
  ssr: { resolve: { conditions: ["@resolay/source"] } },
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    css: { include: /styles\.css/ },
  },
});
