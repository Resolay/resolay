import { expect, type Page, test } from "./test.ts";

function pngSize(body: Buffer) {
  return `${body.readUInt32BE(16)}x${body.readUInt32BE(20)}`;
}

async function linkedHref(page: Page, rel: string) {
  const href = await page
    .locator(`head link[rel="${rel}"]`)
    .getAttribute("href");
  if (!href) throw new Error(`no link rel="${rel}"`);
  return href;
}

test("the page links a square SVG favicon titled Resolay, served as image/svg+xml", async ({
  page,
}) => {
  await page.goto("/");
  const response = await page.request.get(await linkedHref(page, "icon"));

  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toMatch(/^image\/svg\+xml/);
  const svg = await response.text();
  expect(svg).toContain('viewBox="0 0 512 512"');
  expect(svg).toContain("<title>Broken on purpose</title>");
  expect(svg).not.toContain("prefers-color-scheme");
});

test("the 180x180 apple-touch icon the page links and each icon the web manifest lists are PNGs of the declared size", async ({
  page,
}) => {
  await page.goto("/");
  const manifest = await page.request.get(await linkedHref(page, "manifest"));
  expect(manifest.status()).toBe(200);
  expect(manifest.headers()["content-type"]).toMatch(
    /^application\/manifest\+json/,
  );
  const { icons } = (await manifest.json()) as {
    icons: { src: string; sizes: string; type: string; purpose: string }[];
  };
  expect(
    icons.map(({ purpose, sizes, type }) => `${purpose} ${sizes} ${type}`),
  ).toEqual([
    "any 192x192 image/png",
    "any 512x512 image/png",
    "maskable 512x512 image/png",
  ]);

  const pngs = [
    { src: await linkedHref(page, "apple-touch-icon"), sizes: "180x180" },
    ...icons,
  ];
  for (const { src, sizes } of pngs) {
    const image = await page.request.get(src);
    expect(image.status(), src).toBe(200);
    expect(image.headers()["content-type"], src).toMatch(/^image\/png/);
    expect(pngSize(await image.body()), src).toBe(sizes);
  }
});
