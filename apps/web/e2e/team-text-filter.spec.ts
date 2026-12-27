import {
  createProjectRoute,
  createTaskRoute,
  removeProjectMemberRoute,
  updateProjectRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block", viewport: { width: 390, height: 850 } });

test("text works with a Team filter, follows history, and clears offline", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { name: "Packing benches", key: `P${suffix}`, visibility: "private" },
  });
  const reader = await newReader(api, project);
  for (const [title, priority] of [
    ["Inspect the lantern", 1],
    ["Replace the valve", 1],
    ["Count the seals", 1],
    ["Order a spare lantern", 2],
  ] as const) {
    await api.request(createTaskRoute, {
      body: { projectId: project.id, title, priority },
    });
  }
  const key = `R${suffix}`;
  await api.request(updateProjectRoute, {
    params: { key: project.key },
    body: { key },
  });

  await openSignedIn(page, reader.api);
  await page.goto(`/teams/${project.key}?priority=1&q=Lantern%20OR%20Valve`);
  const main = page.getByRole("main");
  const active = main.getByRole("region", { name: "Active filters" });
  const remove = active.getByRole("button", { name: "Remove Text filter" });
  const title = (text: string) => main.getByText(text, { exact: true });
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === `/teams/${key}` &&
      url.searchParams.get("q") === "Lantern OR Valve",
  );
  await expect(title("Inspect the lantern")).toBeVisible();
  await expect(title("Replace the valve")).toBeVisible();
  await expect(title("Count the seals")).toHaveCount(0);
  await expect(title("Order a spare lantern")).toHaveCount(0);
  await expect(active.getByRole("status")).toHaveText("2 tasks");
  await expectNoHorizontalScroll(page);

  const filter = main.getByRole("button", { name: "Filter", exact: true });
  await page.keyboard.press("f");
  await page.keyboard.press("End");
  await expect(
    page.getByRole("menuitem", { name: "Text", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  const input = page.getByRole("textbox", { name: "Text", exact: true });
  await expect(input).toBeFocused();
  await input.fill("x".repeat(201));
  await input.press("Enter");
  await expect(input).toBeVisible();
  expect(new URL(page.url()).searchParams.get("q")).toBe("Lantern OR Valve");
  await input.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(filter).toBeFocused();
  await expect(active.getByRole("status")).toHaveText("2 tasks");

  const request = (url: URL) =>
    url.pathname === "/api/v1/tasks" && url.searchParams.get("q") === '"seals"';
  const release = Promise.withResolvers<void>();
  await page.route(request, async (route) => {
    await release.promise;
    await route.fallback();
  });
  await filter.click();
  await page.getByRole("menuitem", { name: "Text", exact: true }).click();
  await input.fill('  "seals"  ');
  const sent = page.waitForRequest((r) => request(new URL(r.url())));
  try {
    await input.press("Enter");
    expect((await sent).headers()["resolay-live-only"]).toBe("true");
    await expect(main.getByText("Loading…", { exact: true })).toBeVisible();
    await expect(title("Inspect the lantern")).toHaveCount(0);
    await expect(title("Replace the valve")).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get("q")).toBe('"seals"');
  } finally {
    release.resolve();
  }
  await expect(title("Count the seals")).toBeVisible();
  await page.goBack();
  await expect(title("Replace the valve")).toBeVisible();
  await expect(title("Count the seals")).toHaveCount(0);

  await remove.click();
  await expect(title("Count the seals")).toBeVisible();
  await page.goBack();
  await expect(remove).toBeVisible();
  await setWorkerOffline(context, true);
  await expect(main.getByText("Connect to search")).toBeVisible();
  await expect(title("Replace the valve")).toHaveCount(0);
  await remove.click();
  await expect(remove).toHaveCount(0);
  await expect(active).toContainText("Urgent");
  await expect(title("Count the seals")).toBeVisible();
  await setWorkerOffline(context, false);

  await api.request(removeProjectMemberRoute, {
    params: { key, actorId: reader.user.id },
  });
  await page.reload();
  await expect(main.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(title("Count the seals")).toHaveCount(0);
});
