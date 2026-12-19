import { test } from "@playwright/test";
import { admin } from "../instance.ts";
import { signIn } from "../sign-in.ts";

test.setTimeout(240_000);

test("probe: offline and the worker", async ({
  page,
  context,
  browserName,
}) => {
  await page.goto("/sign-in");
  await page.waitForFunction("navigator.serviceWorker.controller !== null");
  await signIn(page, admin);
  await page.evaluate(`(() => {
    window.seen = [];
    addEventListener("online", () => window.seen.push("online"));
    addEventListener("offline", () => window.seen.push("offline"));
  })()`);
  const attempt = (path: string) =>
    page.evaluate(
      `fetch(${JSON.stringify(path)}, { cache: "no-store" }).then((r) => "status " + r.status, (e) => "error " + e.message)`,
    );
  const report: Record<string, unknown> = { browserName };
  report.onlineBefore = await page.evaluate("navigator.onLine");
  await context.setOffline(true);
  report.onLineOffline = await page.evaluate("navigator.onLine");
  report.readyzOffline = await attempt("/readyz");
  report.workerHandledUncachedOffline = await attempt(
    "/api/v1/tasks?limit=7&probe=1",
  );
  report.workerHandledMeOffline = await attempt("/api/v1/me");
  await context.setOffline(false);
  report.onLineBack = await page.evaluate("navigator.onLine");
  await page.waitForTimeout(1000);
  report.events = await page.evaluate("window.seen");
  report.onLineBackLater = await page.evaluate("navigator.onLine");

  await context.setOffline(true);
  await page.goto("/");
  report.afterOfflineNavigation = await page.evaluate("navigator.onLine");
  await page.evaluate(`(() => {
    window.seen = [];
    addEventListener("online", () => window.seen.push("online"));
  })()`);
  await context.setOffline(false);
  await page.waitForTimeout(1000);
  report.afterOfflineNavigationBack = await page.evaluate("navigator.onLine");
  report.afterOfflineNavigationEvents = await page.evaluate("window.seen");
  console.log(`PROBE ${JSON.stringify(report)}`);
});

const pushProbe = `(async () => {
  const report = {
    pushManager: "PushManager" in window,
    notification: "Notification" in window,
    permission: "Notification" in window ? Notification.permission : null,
  };
  if ("Notification" in window) {
    report.requested = await Promise.race([
      Notification.requestPermission(),
      new Promise((resolve) => setTimeout(() => resolve("never settled in 5s"), 5000)),
    ]).catch((e) => "threw " + e.message);
  }
  const registration = await navigator.serviceWorker.ready;
  report.registrationPushManager = registration.pushManager !== undefined;
  if (registration.pushManager) {
    report.permissionState = await registration.pushManager
      .permissionState({ userVisibleOnly: true })
      .catch((e) => "threw " + e.message);
    report.subscribe = await Promise.race([
      registration.pushManager.subscribe({ userVisibleOnly: true }).then(
        (s) => "subscribed " + new URL(s.endpoint).host,
        (e) => "threw " + e.name + " " + e.message,
      ),
      new Promise((resolve) => setTimeout(() => resolve("never settled in 10s"), 10000)),
    ]);
  }
  return report;
})()`;

test("probe: push without a grant", async ({ page, browserName }) => {
  await page.goto("/sign-in");
  await page.getByLabel("Email").click();
  console.log(
    `PROBE ${JSON.stringify({ browserName, grant: false, ...(await page.evaluate<object>(pushProbe)) })}`,
  );
});

test.describe("granted", () => {
  test("probe: push with a grant", async ({ page, context, browserName }) => {
    const grant = await context.grantPermissions(["notifications"]).then(
      () => "granted",
      (e: Error) => `grantPermissions threw ${e.message}`,
    );
    await page.goto("/sign-in");
    await page.getByLabel("Email").click();
    console.log(
      `PROBE ${JSON.stringify({ browserName, grant, ...(await page.evaluate<object>(pushProbe)) })}`,
    );
  });
});

test("probe: keys", async ({ page, browserName }) => {
  await page.goto("/sign-in");
  await page.evaluate(`(() => {
    window.keys = [];
    addEventListener("keydown", (e) => window.keys.push([e.code, e.key, e.altKey, e.shiftKey, e.metaKey, e.ctrlKey].join(",")));
  })()`);
  await page.keyboard.press("Alt+KeyU");
  await page.keyboard.press("Shift+Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ControlOrMeta+Enter");
  console.log(
    `PROBE ${JSON.stringify({ browserName, keys: await page.evaluate("window.keys") })}`,
  );
});
