import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createInviteRoute, updateAuthPolicyRoute } from "@resolay/schema";
import { answered } from "./api.ts";
import { admin } from "./instance.ts";
import { workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { openSettings } from "./workspace-menu.ts";

test("an admin limits password sign-in to admins, after which a member's invite asks for single sign-on while an admin's invite keeps the password form", async ({
  page,
  browser,
}) => {
  const { api } = await workspace();
  try {
    await signIn(page, admin);
    const nav = await openSettings(page);
    await nav.getByRole("link", { name: "Security", exact: true }).click();
    const section = page.getByRole("region", { name: "Login methods" });
    const choices = section.getByRole("group", { name: "Password sign-in" });
    await expect(
      choices.getByRole("radio", { name: /^Everyone/ }),
    ).toBeChecked();

    const adminsOnly = choices.getByRole("radio", { name: /^Admins only/ });
    const saved = answered(page, "PATCH", /^\/api\/v1\/admin\/auth-policy$/);
    await adminsOnly.check();
    const response = await saved;
    expect([response.status(), await response.json()]).toEqual([
      200,
      { localLogin: "admins" },
    ]);
    await page.reload();
    await expect(adminsOnly).toBeChecked();

    const suffix = randomBytes(4).toString("hex");
    for (const [role, passwordAllowed] of [
      ["member", false],
      ["admin", true],
    ] as const) {
      const invite = await api.request(createInviteRoute, {
        body: { email: `${role}-${suffix}@example.test`, role },
      });
      const visitor = await browser.newPage();
      try {
        await visitor.goto(invite.url);
        await expect(
          visitor.getByRole("heading", { name: /^Join / }),
        ).toBeVisible();
        await expect(
          visitor.getByText(
            "Sign in with single sign-on to accept this invite.",
          ),
        ).toHaveCount(passwordAllowed ? 0 : 1);
        await expect(
          visitor.getByRole("button", { name: "Create account" }),
        ).toHaveCount(passwordAllowed ? 1 : 0);
      } finally {
        await visitor.close();
      }
    }
  } finally {
    await api.request(updateAuthPolicyRoute, { body: { localLogin: "all" } });
  }
});
