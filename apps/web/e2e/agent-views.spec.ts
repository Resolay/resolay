import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateViewRoute,
  ViewFilter,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

async function setup() {
  const { api } = await workspace();
  const tag = randomBytes(3).toString("hex");
  const key = `B${tag.toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: "Building" },
  });
  const reader = await newReader(api, team);
  const agent = async (displayName: string) => {
    const made = await api.request(createAgentRoute, {
      body: { displayName, handle: `${displayName.toLowerCase()}-${tag}` },
    });
    await api.request(setProjectMemberRoute, {
      params: { key, actorId: made.id },
      body: { role: "member" },
    });
    return made;
  };
  const first = await agent("Elm");
  const second = await agent("Oak");
  const { data } = await api.request(listStatusesRoute, { params: { key } });
  const status = data.find((s) => s.type === "started");
  if (!status) throw new Error("No started status");
  const create = (title: string, holder = first, started = false) =>
    api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title,
        assigneeId: reader.user.id,
        delegateId: holder.id,
        statusId: started ? status.id : undefined,
      },
    });
  const view = (name: string, started = false) =>
    api.request(createViewRoute, {
      body: {
        teamId: team.id,
        name,
        shared: true,
        filter: started
          ? [{ field: "status", operator: "is", values: [status.id] }]
          : [],
      },
    });
  return { api, key, reader, first, second, create, view };
}

test("a saved view filters before paging and follows changes to the view", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { api, key, reader, first, second, create, view } = await setup();
  for (let i = 1; i <= 70; i++) await create(`Release check ${i}`);
  await create("Build roof", first, true);
  await create("Build walls", second, true);
  const other = await api.request(createProjectRoute, {
    body: { key: `W${key.slice(1)}`, name: "Workshop" },
  });
  for (const actorId of [reader.user.id, first.id]) {
    await api.request(setProjectMemberRoute, {
      params: { key: other.key, actorId },
      body: { role: "member" },
    });
  }
  const { data } = await api.request(listStatusesRoute, {
    params: { key: other.key },
  });
  for (const assigneeId of [reader.user.id, first.id]) {
    await api.request(createTaskRoute, {
      body: {
        projectId: other.id,
        title: "Visit workshop",
        assigneeId,
        statusId: data.find((s) => s.type === "started")?.id,
      },
    });
  }
  const building = await view("In progress", true);
  const all = await view("Everything");
  await page.clock.install();
  await stopFollowingChanges(page);
  await signIn(page, reader.credentials);
  const path = `/teams/${key}/views/${building.id}`;
  const main = page.getByRole("main");
  const rows = main.locator("a[data-row]");
  const link = main.getByRole("link", { name: "Agents", exact: true });
  const draft = { version: building.version, filter: [] };
  await page.goto(`${path}?draft=${encodeURIComponent(JSON.stringify(draft))}`);
  await expect(main.getByText("Changed, not saved")).toBeVisible();
  await expect(link).toHaveCount(0);
  await main.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(link).toHaveAttribute("href", `/agents?view=${building.id}`);
  await link.click();
  await expect(main).toContainText(`${key} · In progress`);
  await expect(rows).toHaveText(["Build roof", "Build walls"]);
  await expect(main).toContainText("Waiting for you (1) · All visible teams");
  await expect(main).not.toContainText("No visible open tasks");
  await main.getByRole("link", { name: "Elm", exact: true }).click();
  await expect(rows).toHaveText(["Build roof"]);
  await main.getByRole("link", { name: "All agents" }).click();
  await expect(rows).toHaveText(["Build roof", "Build walls"]);

  await page.goto(`/agents?view=${building.id}&blocked=true`);
  await expect(main.getByText("No agent tasks in this view")).toBeVisible();
  await page.goto(`/agents?view=${all.id}`);
  const more = main.getByRole("button", { name: "Show more" });
  await expect(more).toBeVisible();
  await page.route(
    (url) =>
      url.searchParams.get("view") === all.id && url.searchParams.has("cursor"),
    async (route) => {
      await api.request(updateViewRoute, {
        params: { id: all.id },
        body: { name: "Under way", filter: ViewFilter.parse(building.filter) },
      });
      await route.fallback();
    },
    { times: 1 },
  );
  await more.click();
  await expect(main).toContainText("Under way");
  await expect(rows).toHaveText(["Build roof", "Build walls"]);
  await api.request(updateViewRoute, {
    params: { id: all.id },
    body: { shared: false },
  });
  await page.route(
    `**/api/v1/views/${all.id}`,
    async (route) => {
      await rows.first().hover();
      await route.fallback();
    },
    { times: 1 },
  );
  await page.clock.fastForward(30_000);
  await expect(main.getByText("View unavailable")).toBeVisible();
  await expect(rows).toHaveCount(0);
  await main.getByRole("link", { name: "Clear view" }).click();
  await expect(more).toBeVisible();
});

test("Agents requires a matching view on every task page", async ({ page }) => {
  const { reader, create, view } = await setup();
  await create("Review samples");
  const { id } = await view("Samples");
  await stopFollowingChanges(page);
  await signIn(page, reader.credentials);
  await page.route(
    (url) => url.pathname === "/api/v1/tasks" && url.searchParams.has("view"),
    async (route) => {
      const response = await route.fetch();
      const { data, nextCursor } = await response.json();
      await route.fulfill({ response, json: { data, nextCursor } });
    },
  );
  for (const value of [id, "unknown", "42", ""]) {
    await page.goto(`/agents?view=${value}`);
    await expect(page.getByText("View unavailable")).toBeVisible();
    await expect(page.locator("main a[data-row]")).toHaveCount(0);
  }
});
