import {
  type APIResponse,
  type BrowserContext,
  test as base,
  type Route,
} from "@playwright/test";
import {
  assertNoSharedPersonalDisplays,
  type TestDatabase,
  withTestDatabase,
} from "./database.ts";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";

export * from "@playwright/test";

const addresses = new WeakMap<BrowserContext, string>();

const withoutReadingAgainUnderControl = `navigator.serviceWorker?.addEventListener(
  "controllerchange",
  (event) => event.stopImmediatePropagation(),
)`;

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
  { readsAgainUnderControl = false } = {},
): Promise<void> {
  if (addresses.has(context)) return;
  const address = ownAddress();
  addresses.set(context, address);
  await context.route(countedByTheServer, (route) =>
    route.fallback(fromAddress(route, address)),
  );
  if (!readsAgainUnderControl)
    await context.addInitScript(withoutReadingAgainUnderControl);
}

export function fetchFromItsOwnAddress(
  route: Route,
  context: BrowserContext,
): Promise<APIResponse> {
  const address = addresses.get(context);
  return route.fetch(address === undefined ? {} : fromAddress(route, address));
}

export const withoutPushManager = "delete window.PushManager";

export const test = base.extend<
  {
    readsAgainUnderControl: boolean;
    resetDelays: undefined;
    sharedPersonalDisplays: undefined;
  },
  { displayDatabase: TestDatabase }
>({
  readsAgainUnderControl: [false, { option: true }],
  displayDatabase: [
    async ({ browserName: _browserName }, use) => withTestDatabase(use),
    { scope: "worker" },
  ],
  sharedPersonalDisplays: [
    async ({ displayDatabase }, use) => {
      await use(undefined);
      await assertNoSharedPersonalDisplays(displayDatabase);
    },
    { auto: true },
  ],
  resetDelays: [
    async ({ browserName: _browserName }, use) => {
      if (process.env.E2E_DELAY_SEED)
        await fetch(new URL("/reset-delays", serverUrl), { method: "POST" });
      await use(undefined);
    },
    { auto: true },
  ],
  context: async (
    { context, browserName, serviceWorkers, readsAgainUnderControl },
    use,
  ) => {
    await fromItsOwnAddress(context, { readsAgainUnderControl });
    const pushLookupsNeverAnswer =
      browserName === "webkit" && serviceWorkers === "allow";
    if (pushLookupsNeverAnswer) {
      await context.addInitScript(withoutPushManager);
    }
    try {
      await use(context);
    } finally {
      await Promise.all([
        context.unrouteAll({ behavior: "ignoreErrors" }),
        ...context
          .pages()
          .filter((page) => !page.isClosed())
          .map((page) => page.unrouteAll({ behavior: "ignoreErrors" })),
      ]);
    }
  },
});
