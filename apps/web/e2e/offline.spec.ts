import { expect, type Page, test } from "@playwright/test";
import { serverUrl } from "./instance.ts";

function untilControlled(page: Page) {
  return page.waitForFunction("navigator.serviceWorker.controller !== null");
}

const installIcons = [
  { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
  { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  {
    src: "/icon-maskable-512.png",
    sizes: "512x512",
    type: "image/png",
    purpose: "maskable",
  },
];

test("the production build serves an installable app: a manifest with its icons, and a revalidated service worker that precaches the hashed assets", async ({
  page,
  request,
}) => {
  const manifest = await request.get("/manifest.webmanifest");
  expect(manifest.headers()["content-type"]).toMatch(
    /^application\/manifest\+json/,
  );
  expect(await manifest.json()).toMatchObject({
    name: "Resolay",
    short_name: "Resolay",
    start_url: "/",
    scope: "/",
    display: "standalone",
    icons: installIcons,
  });
  for (const icon of [
    ...installIcons,
    { src: "/apple-touch-icon.png", sizes: "180x180" },
  ]) {
    const png = await (await request.get(icon.src)).body();
    expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(icon.sizes);
  }

  const worker = await request.get("/sw.js");
  expect(worker.headers()["content-type"]).toMatch(/^text\/javascript/);
  expect(worker.headers()["cache-control"]).toBe("no-cache");
  const entry = (await (await request.get("/")).text()).match(
    /\/assets\/index-[\w-]+\.js/,
  )?.[0];
  expect(entry).toBeDefined();
  expect(await worker.text()).toContain(entry);

  await page.goto("/sign-in");
  const chromium = await page.context().newCDPSession(page);
  expect(await chromium.send("Page.getAppManifest", {})).toMatchObject({
    url: new URL("/manifest.webmanifest", serverUrl).href,
    errors: [],
  });
  await untilControlled(page);
  expect(
    await page.evaluate<boolean>(
      `caches.match(${JSON.stringify(entry)}).then((saved) => saved !== undefined)`,
    ),
  ).toBe(true);
});
