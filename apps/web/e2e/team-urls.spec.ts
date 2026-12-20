import { createProjectRoute, updateProjectRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { admin } from "./instance.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test("old team links keep their search, resolve earlier keys, and leave Back at the referrer", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const team = await api.request(createProjectRoute, {
    body: { key: "OLDTO", name: "Old team link" },
  });
  await api.request(updateProjectRoute, {
    params: { key: team.key },
    body: { key: "NEWTO" },
  });
  await signIn(page, admin);
  await page.goto("/my-tasks/assigned");
  await page.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/projects/OLDTO?view=board&source=old";
    link.textContent = "Old team";
    document.body.append(link);
    link.click();
  });
  await expect(page).toHaveURL("/teams/NEWTO?view=board&source=old");
  await expect(
    page.getByRole("heading", { name: "Old team link" }),
  ).toBeVisible();
  await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("/my-tasks/assigned");
  await page.goto("/projects/OLDTO/settings?source=old");
  await expect(page).toHaveURL("/teams/NEWTO/settings?source=old");
});
