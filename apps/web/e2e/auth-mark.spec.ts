import { test } from "@playwright/test";
import { authMarkThemes, expectAuthMark, lookOf } from "./auth-mark.ts";

for (const theme of authMarkThemes) {
  test(`the sign-in page shows the favicon's Keystone mark ${lookOf(theme)} in the ${theme.colorScheme} theme, named Resolay for assistive technology`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme.colorScheme });
    await page.goto("/sign-in");
    await expectAuthMark(page, theme);
  });
}
