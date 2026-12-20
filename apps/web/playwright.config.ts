import { defineConfig, devices } from "@playwright/test";
import { serverUrl } from "./e2e/instance.ts";

const firstRun = /first-run\.spec\.ts$/;
const onEveryBrowser = /\/(inbox|push|offline)\.spec\.ts$/;
const notificationsDenied = 2;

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
    { name: "workspace", testIgnore: firstRun, dependencies: ["first run"] },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
        launchOptions: {
          firefoxUserPrefs: {
            "permissions.default.desktop-notification": notificationsDenied,
          },
        },
      },
      testMatch: onEveryBrowser,
      dependencies: ["first run"],
    },
    {
      name: "webkit",
      use: devices["Desktop Safari"],
      testMatch: onEveryBrowser,
      dependencies: ["first run"],
    },
  ],
});
