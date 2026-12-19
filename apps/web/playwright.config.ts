import { defineConfig, devices } from "@playwright/test";
import { serverUrl } from "./e2e/instance.ts";

const firstRun = /first-run\.spec\.ts$/;

const captures = /captures\.spec\.ts$/;

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: serverUrl.origin,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "first run", testMatch: firstRun },
    {
      name: "workspace",
      testIgnore: [firstRun, captures],
      dependencies: ["first run"],
    },
    {
      name: "captures",
      testMatch: captures,
      dependencies: ["first run"],
      default: false,
      use: { channel: "chromium" },
    },
  ],
});
