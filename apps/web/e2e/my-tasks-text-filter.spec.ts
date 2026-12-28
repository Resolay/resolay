import {
  createProjectRoute,
  createTaskRoute,
  subscribeToTaskRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

test("text applies to every My tasks tab, both Assigned reads, and later pages", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const key = `M${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { name: "Workshop stock", key },
  });
  const reader = await newReader(api, project);
  const other = await newReader(api, project);
  const created = async (title: string) =>
    (
      await reader.api.request(createTaskRoute, {
        body: { projectId: project.id, title },
      })
    ).task;
  const first = await created("Lantern ledger");
  const outside = await created("Check the shutters");
  for (const { identifier: ref } of [first, outside]) {
    await reader.api.request(subscribeToTaskRoute, {
      params: { ref, userId: reader.user.id },
    });
  }
  for (let i = 0; i < 200; i += 1)
    await created(`Count lantern stock ${i + 1}`);
  for (const [title, assigneeId, delegateId] of [
    ["Receive the lantern", other.user.id, reader.user.id],
    ["Send the lantern", reader.user.id, other.user.id],
    ["Check the roof", reader.user.id, undefined],
  ] as const) {
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title,
        assigneeId,
        ...(delegateId && { delegateId }),
      },
    });
  }

  await openSignedIn(page, reader.api);
  const main = page.getByRole("main");
  const byTitle = (title: string) => main.getByText(title, { exact: true });
  await expect(byTitle("Check the roof")).toBeVisible();
  const requests = (field: string, extra?: string) =>
    page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        url.pathname === "/api/v1/tasks" &&
        url.searchParams.get("q") === "lantern" &&
        url.searchParams.has(field) &&
        (!extra || url.searchParams.has(extra))
      );
    });
  const filtered = Promise.all(
    ["assignee", "delegate", "holder"].map((field) => requests(field)),
  );
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Text"]);
  await page.getByRole("menuitem", { name: "Text" }).click();
  const input = page.getByRole("textbox", { name: "Text", exact: true });
  await input.fill("lantern");
  await input.press("Enter");
  for (const request of await filtered) {
    expect(request.headers()["resolay-live-only"]).toBe("true");
  }
  await expect(byTitle("Receive the lantern")).toBeVisible();
  await expect(byTitle("Send the lantern")).toBeVisible();
  await expect(byTitle("Check the roof")).toHaveCount(0);
  const holder = main.getByRole("switch", { name: "Only what I hold" });
  await holder.click();
  await expect(holder).toHaveAttribute("aria-checked", "true");
  await expect(byTitle("Send the lantern")).toHaveCount(0);
  await expect(byTitle("Receive the lantern")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("q")).toBe("lantern");

  const tabs = main.getByRole("navigation", { name: "My tasks" });
  const second = requests("creator", "cursor");
  await tabs.getByRole("link", { name: "Created" }).click();
  await second;
  await expect(byTitle(first.title)).toBeVisible();
  await expect(byTitle(outside.title)).toHaveCount(0);
  for (const [tab, field] of [
    ["Subscribed", "subscriber"],
    ["Activity", "activity"],
  ] as const) {
    const read = requests(field);
    await tabs.getByRole("link", { name: tab }).click();
    await read;
    await expect(byTitle(first.title)).toBeVisible();
    await expect(byTitle(outside.title)).toHaveCount(0);
  }
  await tabs.getByRole("link", { name: "Assigned" }).click();
  await expect(byTitle("Receive the lantern")).toBeVisible();
  await setWorkerOffline(context, true);
  await expect(main.getByText("Connect to search")).toBeVisible();
  await expect(byTitle("Receive the lantern")).toHaveCount(0);
  await main.getByRole("button", { name: "Remove Text filter" }).click();
  await expect(byTitle("Check the roof")).toBeVisible();
  await setWorkerOffline(context, false);

  await page.goto("/my-tasks/assigned?holder=me&q=astrolabe");
  await expect(byTitle("No tasks match these filters")).toBeVisible();
});
