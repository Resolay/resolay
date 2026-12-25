import type { Locator } from "@playwright/test";

export async function confirmConversion(field: Locator) {
  await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await field.dispatchEvent("keydown", {
    key: "Enter",
    isComposing: false,
    keyCode: 229,
  });
}
