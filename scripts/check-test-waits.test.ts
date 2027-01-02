import { expect, test } from "vitest";
import { checkTestWaits } from "./check-test-waits.ts";

const message = "Wait for loaded content before its absence.";
const absent = "await expect(row).toHaveCount(0);";
const visible = "await expect(list).toBeVisible();";

test.each([
  ["a navigation", `await page.goto("/teams"); ${absent}`],
  ["a reload", `await page.reload(); await expect(row).toBeHidden();`],
  ["a signed-in page", `await openSignedIn(page, api, "/teams"); ${absent}`],
  [
    "a navigation, before a later wait",
    `await page.goto("/teams"); await expect(row).not.toBeVisible(); ${visible}`,
  ],
])("absence directly after %s is reported", (_, source) => {
  expect(checkTestWaits(source)).toEqual([`1 ${message}`]);
});

test.each([
  ["visible content", `await page.goto("/teams"); ${visible} ${absent}`],
  [
    "a page that waits for its heading",
    `await openSignedIn(page, api); ${absent}`,
  ],
  ["an action", `await button.click(); ${absent}`],
])("absence after %s is accepted", (_, source) => {
  expect(checkTestWaits(source)).toEqual([]);
});
