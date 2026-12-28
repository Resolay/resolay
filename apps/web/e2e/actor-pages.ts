import type { listActorsRoute } from "@resolay/schema";
import type { ResponseBody } from "@resolay/sdk";
import { expect, fetchFromItsOwnAddress, type Page } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const actorPage = (url: URL) =>
  url.pathname === "/api/v1/actors" &&
  url.searchParams.get("includeDeactivated") === "true";
const firstPage = (url: URL) =>
  actorPage(url) && !url.searchParams.has("cursor");
const laterPage = (url: URL) =>
  actorPage(url) && url.searchParams.has("cursor");

export async function goOfflineDuringActorRead(
  page: Page,
  showScreen: () => Promise<void>,
) {
  const context = page.context();
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await context.route(
    firstPage,
    async (route) => {
      const response = await fetchFromItsOwnAddress(route, context);
      const body: ResponseBody<typeof listActorsRoute> = await response.json();
      const last = body.data.at(-1);
      if (!last)
        throw new Error("Expected at least one actor on the first page.");
      const nextCursor =
        body.nextCursor ?? Buffer.from(last.id).toString("base64");
      await route.fulfill({ response, json: { ...body, nextCursor } });
    },
    { times: 1 },
  );
  await context.route(
    laterPage,
    async (route) => {
      requested.resolve();
      await release.promise;
      await route.abort("internetdisconnected");
    },
    { times: 1 },
  );
  try {
    await showScreen();
    await requested.promise;
    const failed = context.waitForEvent("requestfailed", (request) =>
      laterPage(new URL(request.url())),
    );
    await setWorkerOffline(context, true);
    release.resolve();
    await failed;
    await expect(
      page.getByRole("status").filter({ hasText: "You're offline" }),
    ).toBeVisible();
  } finally {
    release.resolve();
  }
}
