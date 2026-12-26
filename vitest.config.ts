import { defineConfig } from "vitest/config";
import "./scripts/clean-run-direct.ts";

export default defineConfig({
  test: {
    projects: ["scripts", "packages/*", "apps/*"],
  },
});
