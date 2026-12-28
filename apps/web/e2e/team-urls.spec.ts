import { createProjectRoute, updateProjectRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { admin, uniqueSuffix } from "./instance.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test("old team links keep their search, resolve earlier keys, and leave Back at the referrer", async ({
  page,
}) => {
  const suffix = uniqueSuffix(4).toUpperCase();
  const oldKey = `OLD${suffix}`;
  const newKey = `NEW${suffix}`;
  const api = await signedInApi(admin);
  const team = await api.request(createProjectRoute, {
    body: { key: oldKey, name: "Old team link" },
  });
  await api.request(updateProjectRoute, {
    params: { key: team.key },
    body: { key: newKey },
  });
  await openSignedIn(page, api, "/my-tasks/assigned");
  await page.evaluate((key) => {
    const link = document.createElement("a");
    link.href = `/projects/${key}?view=board&source=old#board`;
    link.textContent = "Old team";
    document.body.append(link);
    link.click();
  }, oldKey);
  await expect(page).toHaveURL(`/teams/${newKey}?view=board&source=old#board`);
  await expect(
    page.getByRole("heading", { name: "Old team link" }),
  ).toBeVisible();
  await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("/my-tasks/assigned");
  await page.evaluate((key) => {
    const link = document.createElement("a");
    link.href = `/projects/${key}/settings?source=old#settings`;
    link.textContent = "Old settings";
    document.body.append(link);
    link.click();
  }, oldKey);
  await expect(page).toHaveURL(`/teams/${newKey}/settings?source=old#settings`);
  await expect(
    page.getByRole("region", { name: "Name and key" }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("/my-tasks/assigned");
});

test("a link with an earlier key and Teams in capital letters opens the same view of the team", async ({
  page,
}) => {
  const suffix = uniqueSuffix(4).toUpperCase();
  const api = await signedInApi(admin);
  const team = await api.request(createProjectRoute, {
    body: { key: `CAP${suffix}`, name: "Capital letters" },
  });
  const key = `LOW${suffix}`;
  await api.request(updateProjectRoute, {
    params: { key: team.key },
    body: { key },
  });
  await installApiSession(page, api);
  for (const [view, name] of [
    ["", "All"],
    ["/active", "Active"],
    ["/backlog", "Backlog"],
  ] as const) {
    await page.goto(`/Teams/${team.key}${view}?view=list`);
    await expect(page).toHaveURL(`/teams/${key}${view}?view=list`);
    await expect(
      page
        .getByRole("group", { name: "Team views" })
        .getByRole("link", { name, exact: true }),
    ).toHaveAttribute("aria-current", "page");
  }
});
