import type { BrowserContext, Route } from "@playwright/test";

const api = "**/api/**";
const offlineWorker = (route: Route) =>
  route.request().serviceWorker()
    ? route.abort("internetdisconnected")
    : route.fallback();

export async function setWorkerOffline(
  context: BrowserContext,
  offline: boolean,
) {
  if (context.browser()?.browserType().name() === "chromium") {
    if (offline) await context.route(api, offlineWorker);
    else await context.unroute(api, offlineWorker);
  }
  await context.setOffline(offline);
}
