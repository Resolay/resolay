import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["scripts", "packages/*", "apps/*"],
  },
});
