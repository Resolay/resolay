import {
  type APIResponse,
  type BrowserContext,
  test as base,
  type Route,
} from "@playwright/test";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";

export * from "@playwright/test";

const addresses = new WeakMap<BrowserContext, string>();

function countedByTheServer(url: URL): boolean {
  return (
    url.origin === serverUrl.origin && /^\/(api|oauth)\//.test(url.pathname)
  );
}

function fromAddress(route: Route, address: string) {
  return { headers: { ...route.request().headers(), [forwardedFor]: address } };
}

export async function fromItsOwnAddress(
  context: BrowserContext,
): Promise<void> {
  if (addresses.has(context)) return;
  const address = ownAddress();
  addresses.set(context, address);
  await context.route(countedByTheServer, (route) =>
    route.continue(fromAddress(route, address)),
  );
}

export function fetchFromItsOwnAddress(
  route: Route,
  context: BrowserContext,
): Promise<APIResponse> {
  const address = addresses.get(context);
  return route.fetch(address === undefined ? {} : fromAddress(route, address));
}

export const webkitPushManagerNeverAnswers =
  "Playwright's WebKit exposes PushManager without a push service: getSubscription() never returns and blocks the page, so every WebKit context removes PushManager and the page reports push as not available";

export const test = base.extend({
  context: async ({ context, browserName }, use) => {
    await fromItsOwnAddress(context);
    if (browserName === "webkit") {
      await context.addInitScript("delete window.PushManager");
    }
    await use(context);
  },
});
