import { createHmac, hkdfSync } from "node:crypto";
import { meRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { admin, secretKeyVariable } from "./instance.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

const categories = [
  "Assignments",
  "Mentions",
  "Comments and replies",
  "Status changes",
  "Pull requests",
];

async function serveInstanceWithEmail(page: Page, emailConfigured: boolean) {
  await page.route("**/api/v1/instance", async (route) => {
    const response = await fetchFromItsOwnAddress(route, page.context());
    await route.fulfill({
      response,
      json: { ...(await response.json()), emailConfigured },
    });
  });
}

function unsubscribeTokenFor(userId: string): string {
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(process.env[secretKeyVariable] ?? "", "base64"),
      Buffer.alloc(0),
      "resolay email unsubscribe token",
      32,
    ),
  );
  return `${userId}.${createHmac("sha256", key).update(userId).digest("base64url")}`;
}

function isUnsubscribeCall(url: string): boolean {
  return new URL(url).pathname === "/api/v1/email-unsubscribe";
}

async function adminId(): Promise<string> {
  return (await (await signedInApi(admin)).request(meRoute)).id;
}

test("Settings > Notifications shows no email column while the server has no email configured", async ({
  page,
}) => {
  await serveInstanceWithEmail(page, false);
  await signIn(page, admin);
  await page.goto("/settings/account/notifications");

  const grid = page.getByRole("region", {
    name: "Desktop and mobile",
    exact: true,
  });
  await expect(grid.getByRole("switch")).toHaveText(["Desktop", "Mobile"]);
  await expect(grid.getByText(/email/i)).toHaveCount(0);
  await expect(grid.getByRole("checkbox")).toHaveCount(10);
});

test("Settings > Notifications shows the Email switch and a cell per category when email is configured", async ({
  page,
}) => {
  await serveInstanceWithEmail(page, true);
  await signIn(page, admin);
  await page.goto("/settings/account/notifications");

  const grid = page.getByRole("region", { name: "Desktop, mobile, and email" });
  await expect(grid).toContainText(
    "Your Inbox always gets every notification.",
  );
  await expect(grid.getByRole("switch")).toHaveText([
    "Desktop",
    "Mobile",
    "Email",
  ]);
  await expect(grid.getByRole("switch", { name: "Email" })).not.toBeChecked();
  for (const category of categories) {
    const cell = grid.getByRole("checkbox", { name: `${category} on Email` });
    await expect(cell).toBeVisible();
    await expect(cell).toBeDisabled();
  }
});

test("the unsubscribe page changes nothing until Unsubscribe is pressed, then says notification emails are off", async ({
  page,
}) => {
  const calls: string[] = [];
  page.on("request", (request) => {
    if (isUnsubscribeCall(request.url())) calls.push(request.method());
  });
  const token = unsubscribeTokenFor(await adminId());
  await page.goto(`/email-unsubscribe?${new URLSearchParams({ token })}`);

  const unsubscribe = page.getByRole("button", { name: "Unsubscribe" });
  await expect(unsubscribe).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(calls).toEqual([]);

  const answer = page.waitForResponse((response) =>
    isUnsubscribeCall(response.url()),
  );
  await unsubscribe.click();
  expect((await answer).status()).toBe(204);
  await expect(
    page.getByRole("heading", { name: "Notification emails are off" }),
  ).toBeVisible();
  await expect(page.getByRole("main")).toContainText(
    "switch on Email in Settings > Notifications",
  );
  await expect(unsubscribe).toHaveCount(0);
  expect(calls).toEqual(["POST"]);
});

test("the unsubscribe page says a link with a bad token is not valid", async ({
  page,
}) => {
  const token = `${await adminId()}.not-the-signature`;
  await page.goto(`/email-unsubscribe?${new URLSearchParams({ token })}`);

  const answer = page.waitForResponse((response) =>
    isUnsubscribeCall(response.url()),
  );
  await page.getByRole("button", { name: "Unsubscribe" }).click();
  expect((await answer).status()).toBe(403);
  await expect(
    page.getByRole("heading", { name: "This unsubscribe link is not valid" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Unsubscribe" })).toHaveCount(
    0,
  );
});

test("the unsubscribe page without a token says the link is not valid and has no Unsubscribe button", async ({
  page,
}) => {
  await page.goto("/email-unsubscribe");

  await expect(
    page.getByRole("heading", { name: "This unsubscribe link is not valid" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Unsubscribe" })).toHaveCount(
    0,
  );
});
