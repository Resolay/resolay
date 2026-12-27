import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  getViewRoute,
  listTasksRoute,
  updateViewRoute,
  ViewId,
} from "@resolay/schema";
import { admin, serverUrl } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

test("a shared view preserves text in a save and draft, and a stale save keeps the original", async ({
  page,
  browser,
  context,
}) => {
  const { api } = await workspace();
  const key = `V${randomBytes(3).toString("hex").toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { name: "Equipment inventory", key },
  });
  const reader = await newReader(api, project);
  const q = "!Lantern, Bracket";
  for (const [title, description, priority] of [
    ["Sort the steel fittings", `${q} steel`, 1],
    ["Sort the brass fittings", `${q} brass`, 1],
    ["Inspect the pressure valve", "valve", 1],
    ["Count the spare fittings", `${q} steel`, 2],
  ] as const) {
    await api.request(createTaskRoute, {
      body: { projectId: project.id, title, description, priority },
    });
  }
  await signIn(page, admin);
  await page.goto(`/teams/${key}?priority=1&q=${encodeURIComponent(q)}`);
  const steel = page.getByText("Sort the steel fittings", { exact: true });
  const valve = page.getByText("Inspect the pressure valve", { exact: true });
  await expect(steel).toBeVisible();
  const match = page.getByRole("link", {
    name: `${key}-1 Sort the steel fittings`,
    exact: true,
  });
  await expect(match.getByText(`${q} steel`, { exact: true })).toBeVisible();
  await expect(match).toHaveAccessibleDescription(/!Lantern, Bracket steel/);
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Save view" });
  await form.getByLabel("Name").fill("Fittings for review");
  await form.getByLabel("Who can see it").selectOption("true");
  await form.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Fittings for review" }),
  ).toBeVisible();
  const path = new URL(page.url()).pathname;
  const id = ViewId.parse(path.split("/").at(-1));
  const params = { id };
  const saved = await reader.api.request(getViewRoute, { params });
  expect(saved.filter).toContainEqual({
    field: "text",
    operator: "is",
    values: [q],
  });
  const both = await reader.api.request(listTasksRoute, {
    query: { view: id, q: "steel", limit: 1 },
  });
  expect(both.data.map(({ title }) => title)).toEqual([
    "Sort the steel fittings",
  ]);
  expect(both.nextCursor).toBeNull();

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Text", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Text", exact: true });
  await editor.fill("valve");
  await editor.press("Enter");
  await expect(valve).toBeVisible();
  await expect(steel).toHaveCount(0);
  const link = page.url();
  expect(
    JSON.parse(new URL(link).searchParams.get("draft") ?? ""),
  ).toMatchObject({
    version: saved.version,
    filter: expect.arrayContaining([
      { field: "text", operator: "is", values: ["valve"] },
    ]),
  });

  const other = await browser.newPage({
    baseURL: serverUrl.origin,
    serviceWorkers: "block",
  });
  try {
    await signIn(other, reader.credentials);
    await other.goto(link);
    await expect(
      other.getByText("Inspect the pressure valve", { exact: true }),
    ).toBeVisible();
    await expect(
      other.getByText("Sort the steel fittings", { exact: true }),
    ).toHaveCount(0);
  } finally {
    await other.close();
  }

  await api.request(updateViewRoute, {
    params,
    headers: { "if-match": `"${saved.version}"` },
    body: { name: "Fittings awaiting review" },
  });
  const conflict = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/v1/views/${id}`) &&
      r.request().method() === "PATCH" &&
      r.status() === 412,
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await conflict).request().headers()["if-match"]).toBe(
    `"${saved.version}"`,
  );
  await expect(
    page.getByRole("button", { name: "Replace", exact: true }),
  ).toBeVisible();
  expect((await api.request(getViewRoute, { params })).filter).toEqual(
    saved.filter,
  );

  await page.route(`**/api/v1/views/${id}`, async (route) => {
    const response = await fetchFromItsOwnAddress(route, context);
    const view = await response.json();
    await route.fulfill({
      response,
      json: {
        ...view,
        filter: [{ field: "future", operator: "is", values: ["valve"] }],
      },
    });
  });
  await page.goto(path);
  await expect(page.getByText("Reload to use this view.")).toBeVisible();
  await expect(steel).toHaveCount(0);
  await expect(valve).toHaveCount(0);
});
