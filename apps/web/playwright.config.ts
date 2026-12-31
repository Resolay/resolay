import { defineConfig, devices } from "@playwright/test";
import { serverUrl } from "./e2e/instance.ts";
import { unrecorded } from "./e2e/unrecorded.ts";
import "../../scripts/clean-run-direct.ts";

const firstRun = /first-run\.spec\.ts$/;
const onEveryBrowser =
  /\/(inbox|push|offline|board-card-drag|wide-markdown|writes-survive-reload)\.spec\.ts$/;
const notificationsDenied = 2;

const acceptance = /(accessibility|acceptance-layout|keyboard-only)\.spec\.ts$/;

const captures = /captures\.spec\.ts$/;

const authentikChecklist = /authentik-checklist\.spec\.ts$/;

const workspaceSetup = /workspace\.setup\.ts$/;

export default defineConfig({
  testDir: "e2e",
  build: {
    external:
      process.env.CI && process.env.E2E_VOLUME === "1"
        ? ["**/e2e/**/*.spec.ts"]
        : [],
  },
  globalSetup: "./e2e/global-setup.ts",
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: [["list"], ["./scripts/shard.ts"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: serverUrl.origin,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "first run", testMatch: firstRun },
    {
      name: "workspace setup",
      testMatch: workspaceSetup,
      default: false,
    },
    {
      name: "workspace",
      testIgnore: [firstRun, acceptance, captures, authentikChecklist],
      dependencies: ["workspace setup"],
    },
    {
      name: "acceptance",
      testMatch: acceptance,
      dependencies: ["workspace setup"],
      use: unrecorded,
    },
    {
      name: "captures",
      testMatch: captures,
      dependencies: ["workspace setup"],
      default: false,
      use: { channel: "chromium", ...unrecorded },
    },
    {
      name: "authentik checklist",
      testMatch: authentikChecklist,
      default: false,
    },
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
      testMatch: [
        onEveryBrowser,
        /\/(editor-paste|manual-order-pointer)\.spec\.ts$/,
      ],
      dependencies: ["workspace setup"],
    },
    {
      name: "webkit",
      use: devices["Desktop Safari"],
      testMatch: onEveryBrowser,
      dependencies: ["workspace setup"],
    },
  ],
});
