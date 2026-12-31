import {
  type APIResponse,
  type BrowserContext,
  test as base,
  expect,
  type Route,
} from "@playwright/test";
import { meRoute } from "@resolay/schema";
import { admin, forwardedFor, ownAddress, serverUrl } from "./instance.ts";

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
    route.fallback(fromAddress(route, address)),
  );
}

export function fetchFromItsOwnAddress(
  route: Route,
  context: BrowserContext,
): Promise<APIResponse> {
  const address = addresses.get(context);
  return route.fetch(address === undefined ? {} : fromAddress(route, address));
}

export const withoutPushManager = "delete window.PushManager";

const displayWrite =
  /^(POST|PATCH|DELETE) \/api\/v1\/view-preferences(?:\/[^/]+)?$/;

export const test = base.extend<{ resetDelays: undefined }>({
  resetDelays: [
    async ({ browserName: _browserName }, use) => {
      if (process.env.E2E_DELAY_SEED)
        await fetch(new URL("/reset-delays", serverUrl), { method: "POST" });
      await use(undefined);
    },
    { auto: true },
  ],
  context: async ({ context, browserName, serviceWorkers }, use) => {
    await fromItsOwnAddress(context);
    context.on("request", async (request) => {
      const method = request.method();
      const { origin, pathname } = new URL(request.url());
      const write = `${method} ${pathname}`;
      if (origin !== serverUrl.origin || !displayWrite.test(write)) return;
      if (method === "POST" && request.postDataJSON()?.type !== "user") return;
      const cookie = await request
        .headerValue("cookie")
        .catch((error: unknown) => {
          if (
            error instanceof Error &&
            error.message ===
              "request.headerValue: Target page, context or browser has been closed"
          )
            return null;
          throw error;
        });
      if (!cookie) return;
      const person = await fetch(new URL(meRoute.path, serverUrl), {
        headers: { cookie, [forwardedFor]: ownAddress() },
      });
      if (!person.ok || (await person.json()).handle !== admin.handle) return;
      if (method === "PATCH") {
        const response = await request.response();
        if ((await response?.json())?.type !== "user") return;
      }
      expect
        .soft(write, "Shared account wrote a personal display")
        .toBeUndefined();
    });
    const pushLookupsNeverAnswer =
      browserName === "webkit" && serviceWorkers === "allow";
    if (pushLookupsNeverAnswer) {
      await context.addInitScript(withoutPushManager);
    }
    try {
      await use(context);
    } finally {
      await Promise.all([
        context.removeAllListeners("request", { behavior: "wait" }),
        context.unrouteAll({ behavior: "ignoreErrors" }),
        ...context
          .pages()
          .filter((page) => !page.isClosed())
          .map((page) => page.unrouteAll({ behavior: "ignoreErrors" })),
      ]);
    }
  },
});
