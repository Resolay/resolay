import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: /\.case\.ts$/,
  globalSetup: "../global-setup.ts",
  workers: 1,
  reporter: "line",
});
