import { defineConfig, devices } from "@playwright/test";
import { serverUrl } from "./e2e/instance.ts";

const firstRun = /first-run\.spec\.ts$/;

const acceptance = /(accessibility|acceptance-layout|keyboard-only)\.spec\.ts$/;

const captures = /captures\.spec\.ts$/;

const capturesOutput = /captures\.setup\.ts$/;

const unrecorded = { trace: "off", screenshot: "off", video: "off" } as const;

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
      testIgnore: [firstRun, acceptance, captures],
      dependencies: ["first run"],
    },
    {
      name: "acceptance",
      testMatch: acceptance,
      dependencies: ["first run"],
      use: unrecorded,
    },
    {
      name: "captures output",
      testMatch: capturesOutput,
      default: false,
    },
    {
      name: "captures",
      testMatch: captures,
      dependencies: ["first run", "captures output"],
      default: false,
      use: { channel: "chromium", ...unrecorded },
    },
  ],
});
