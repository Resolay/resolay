import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const publicDir = new URL("../public/", import.meta.url);
const favicon = readFileSync(new URL("favicon.svg", publicDir), "utf8");
const roundedCorners = / rx="[\d.]+"/;
if (!roundedCorners.test(favicon)) {
  throw new Error("favicon.svg has no rounded rect to square off");
}
const squareFavicon = favicon.replace(roundedCorners, "");

const icons = [
  { fileName: "icon-192.png", svg: favicon, size: 192 },
  { fileName: "icon-512.png", svg: favicon, size: 512 },
  { fileName: "icon-maskable-512.png", svg: squareFavicon, size: 512 },
  { fileName: "apple-touch-icon.png", svg: squareFavicon, size: 180 },
];

const browser = await chromium.launch();
const page = await browser.newPage();
for (const { fileName, svg, size } of icons) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<style>body { margin: 0 } svg { display: block; width: ${size}px; height: ${size}px }</style>${svg}`,
  );
  await page.screenshot({
    path: fileURLToPath(new URL(fileName, publicDir)),
    omitBackground: true,
  });
}
await browser.close();
