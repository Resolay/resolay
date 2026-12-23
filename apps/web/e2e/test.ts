import {
  type APIResponse,
  type BrowserContext,
  test as base,
  type Route,
} from "@playwright/test";
import { type Own, owned } from "../../server/test/owned.ts";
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
  "Playwright's WebKit has PushManager but no push service: a page that calls PushManager.getSubscription(), as the signed-in app does at start, stops answering script evaluation and navigation. Every WebKit context therefore runs without PushManager, and only there can this state be tested";

export const test = base.extend<{ own: Own }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern
  own: async ({}, use) => {
    const { own, release } = owned();
    await use(own);
    await release();
  },
  context: async ({ context, browserName }, use) => {
    await fromItsOwnAddress(context);
    if (browserName === "webkit") {
      await context.addInitScript("delete window.PushManager");
    }
    await use(context);
  },
});
