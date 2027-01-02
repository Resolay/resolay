import { expect, test } from "vitest";
import { checkTestWaits } from "./check-test-waits.ts";

const message = "Wait for loaded content before its absence.";
const absent = "await expect(row).toHaveCount(0);";
const visible = "await expect(list).toBeVisible();";

test.each([
  ["a navigation", `await page.goto("/teams"); ${absent}`],
  ["a reload", `await page.reload(); await expect(row).toBeHidden();`],
  ["a signed-in page", `await openSignedIn(page, api, "/teams"); ${absent}`],
  ["openSignedIn without a path", `await openSignedIn(page, api); ${absent}`],
  [
    "openWithoutChanges without a path",
    `await openWithoutChanges(page, api); ${absent}`,
  ],
  [
    "a navigation and its address",
    `await page.goto("/teams"); await expect(page).toHaveURL("/teams"); ${absent}`,
  ],
  [
    "a navigation and its title",
    `await page.goto("/teams"); await expect(page).toHaveTitle("Teams"); ${absent}`,
  ],
  [
    "a navigation and a new viewport",
    `await page.goto("/teams"); await page.setViewportSize(phone); ${absent}`,
  ],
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
    "the address and visible content",
    `await openSignedIn(page, api); await expect(page).toHaveURL("/"); ${visible} ${absent}`,
  ],
  ["an action", `await button.click(); ${absent}`],
])("absence after %s is accepted", (_, source) => {
  expect(checkTestWaits(source)).toEqual([]);
});
