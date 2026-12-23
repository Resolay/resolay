import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: /run\.scenario\.ts$/,
  globalSetup: "../global-setup.ts",
  workers: 1,
  reporter: "list",
});
