import { test as base } from "@playwright/test";

export { expect } from "@playwright/test";

export const test = base.extend<{ webkitWithoutItsPushManager: undefined }>({
  webkitWithoutItsPushManager: [
    async ({ context, browserName }, use) => {
      if (browserName === "webkit") {
        await context.addInitScript("delete window.PushManager");
      }
      await use(undefined);
    },
    { auto: true },
  ],
});

export const webkitPushManagerNeverAnswers =
  "Playwright's WebKit exposes PushManager without a push service: getSubscription() never returns and blocks the page, so these projects remove PushManager and the page reports push as not available";
