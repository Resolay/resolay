import { type BrowserContext, test as base } from "@playwright/test";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";

export * from "@playwright/test";

const withAnAddress = new WeakSet<BrowserContext>();

function countedByTheServer(url: URL): boolean {
  return (
    url.origin === serverUrl.origin && /^\/(api|oauth)\//.test(url.pathname)
  );
}

export async function fromItsOwnAddress(
  context: BrowserContext,
): Promise<void> {
  if (withAnAddress.has(context)) return;
  withAnAddress.add(context);
  const address = ownAddress();
  await context.route(countedByTheServer, (route) =>
    route.continue({
      headers: { ...route.request().headers(), [forwardedFor]: address },
    }),
  );
}

export const test = base.extend({
  context: async ({ context }, use) => {
    await fromItsOwnAddress(context);
    await use(context);
  },
});
