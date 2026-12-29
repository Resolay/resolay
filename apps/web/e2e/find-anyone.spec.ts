import {
  type ActorSummary,
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  setProjectMemberRoute,
  updateAgentRoute,
  updateTaskRoute,
  updateUserRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

test("command menu finds active and suspended people and agents by name and handle from any page", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const core = await api.request(createProjectRoute, {
    body: {
      name: `Core ${tag}`,
      key: `C${tag.toUpperCase()}`,
      visibility: "private",
    },
  });
  const ops = await api.request(createProjectRoute, {
    body: {
      name: `Ops ${tag}`,
      key: `O${tag.toUpperCase()}`,
      visibility: "public",
    },
  });
  const reader = await newReader(api, core, `Reader ${tag}`);
  const suspendedPerson = await newReader(api, ops, `Kenji ${tag}`);
  const activeAgent = await api.request(createAgentRoute, {
    body: { displayName: `Koda ${tag}`, handle: `koda-${tag}` },
  });
  const suspendedAgent = await api.request(createAgentRoute, {
    body: { displayName: `Haru ${tag}`, handle: `haru-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: core.key, actorId: activeAgent.id },
    body: { role: "member" },
  });
  const opsTask = (
    await suspendedPerson.api.request(createTaskRoute, {
      body: { projectId: ops.id, title: `Check ledger ${tag}` },
    })
  ).task;
  await api.request(updateUserRoute, {
    params: { id: suspendedPerson.user.id },
    body: { deactivated: true },
  });
  await api.request(updateAgentRoute, {
    params: { id: suspendedAgent.id },
    body: { deactivated: true },
  });

  let actorRequests = 0;
  await page.route("**/api/v1/actors*", async (route) => {
    actorRequests += 1;
    const response = await route.fetch();
    const json = (await response.json()) as {
      data: ActorSummary[];
      nextCursor: string | null;
    };
    const extra: ActorSummary[] = Array.from({ length: 200 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1000).padStart(12, "0")}` as ActorSummary["id"],
      kind: "human",
      displayName: `Crowd Member ${i}`,
      handle: `crowd-${i}` as ActorSummary["handle"],
      deactivatedAt: null,
      ownerId: null,
    }));
    await route.fulfill({
      response,
      json: { ...json, data: [...json.data, ...extra] },
    });
  });

  await openSignedIn(page, reader.api, "/settings/account/preferences");
  await expect(
    page.getByRole("heading", { name: "Preferences", level: 1 }),
  ).toBeVisible();
  expect(actorRequests).toBe(0);

  await page.goto("/projects");
  await expect(
    page.getByRole("heading", { name: "Projects", level: 1 }),
  ).toBeVisible();

  const menu = page.getByRole("dialog", { name: "Command menu" });
  const combobox = menu.getByRole("combobox");

  await page.keyboard.press("Control+k");
  await expect(combobox).toBeFocused();
  await expect(
    menu.getByRole("group", { name: "People and agents" }),
  ).toHaveCount(0);

  await combobox.fill(suspendedPerson.user.handle);
  const suspendedOption = menu.getByRole("option", {
    name: `Activity of ${suspendedPerson.user.displayName} (suspended)`,
    exact: true,
  });
  await expect(suspendedOption).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/activity" &&
      url.searchParams.get("actor") === suspendedPerson.user.id &&
      url.searchParams.get("teams") === "all",
  );
  await expect(
    page.getByRole("button", {
      name: `Actor: ${suspendedPerson.user.displayName} (suspended)`,
    }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Teams: All" })).toBeVisible();
  await expect(page.getByRole("link", { name: opsTask.title })).toBeVisible();

  await page.keyboard.press("Control+k");
  await combobox.fill(`@${activeAgent.handle}`);
  const agentOption = menu.getByRole("option", {
    name: `Tasks of ${activeAgent.displayName}`,
    exact: true,
  });
  await expect(agentOption).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/agents" &&
      url.searchParams.get("agent") === activeAgent.id,
  );
  await expect(
    page.getByRole("heading", { name: activeAgent.displayName, level: 1 }),
  ).toBeVisible();

  await page.keyboard.press("Control+k");
  await combobox.fill(suspendedAgent.displayName);
  const suspendedAgentOption = menu.getByRole("option", {
    name: `Tasks of ${suspendedAgent.displayName} (suspended)`,
    exact: true,
  });
  await expect(suspendedAgentOption).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === "/agents" &&
      url.searchParams.get("agent") === suspendedAgent.id,
  );
  await expect(
    page.getByRole("heading", { name: suspendedAgent.displayName, level: 1 }),
  ).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/teams/${core.key}`);
  await expect(
    page.getByRole("heading", { name: core.name, level: 1 }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Command menu" }).click();
  await combobox.fill(suspendedPerson.user.displayName);
  const teamChoice = menu.getByRole("option", {
    name: `Tasks of ${suspendedPerson.user.displayName} (suspended) in ${core.name}`,
    exact: true,
  });
  await expect(teamChoice).toBeVisible();
  await expect(suspendedOption).toBeVisible();
  await expectNoHorizontalScroll(page);
  await teamChoice.click();
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === `/teams/${core.key}` &&
      url.searchParams.get("holder") === suspendedPerson.user.id,
  );
});

test("team text filter shows moved task link only when the reader can see the destination", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix().toUpperCase();
  const eng = await api.request(createProjectRoute, {
    body: { name: `Eng ${tag}`, key: `E${tag}`, visibility: "private" },
  });
  const ops = await api.request(createProjectRoute, {
    body: { name: `Ops ${tag}`, key: `O${tag}`, visibility: "public" },
  });
  const sec = await api.request(createProjectRoute, {
    body: { name: `Sec ${tag}`, key: `S${tag}`, visibility: "private" },
  });
  const reader = await newReader(api, eng, `Reader ${tag}`);

  const visibleTask = (
    await api.request(createTaskRoute, {
      body: { projectId: eng.id, title: `Moved visible ${tag}` },
    })
  ).task;
  const hiddenTask = (
    await api.request(createTaskRoute, {
      body: { projectId: eng.id, title: `Moved hidden ${tag}` },
    })
  ).task;
  const keptTask = (
    await api.request(createTaskRoute, {
      body: { projectId: eng.id, title: `Stayed here ${tag}`, priority: 2 },
    })
  ).task;

  const movedVisible = (
    await api.request(updateTaskRoute, {
      params: { ref: visibleTask.identifier },
      body: { projectId: ops.id },
    })
  ).task;
  const movedHidden = (
    await api.request(updateTaskRoute, {
      params: { ref: hiddenTask.identifier },
      body: { projectId: sec.id },
    })
  ).task;

  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(
    page,
    reader.api,
    `/teams/${eng.key}?q=${visibleTask.identifier.toLowerCase()}`,
  );
  const main = page.getByRole("main");
  await expect(main.getByText("No tasks match these filters")).toBeVisible();
  await expect(
    main.getByText(
      `${visibleTask.identifier} is now ${movedVisible.identifier}.`,
    ),
  ).toBeVisible();
  await expect(main.getByText(visibleTask.title)).toHaveCount(0);
  await expectNoHorizontalScroll(page);

  const link = main.getByRole("link", { name: movedVisible.identifier });
  await link.focus();
  await expect(link).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/tasks/${movedVisible.identifier}`);
  await expect(
    page.getByRole("heading", { name: visibleTask.title, level: 1 }),
  ).toBeVisible();

  await page.goto(`/teams/${eng.key}?q=${hiddenTask.identifier}`);
  await expect(main.getByText("No tasks match these filters")).toBeVisible();
  await expect(
    main.getByText(`Change or clear the filters to see tasks in ${eng.name}.`),
  ).toBeVisible();
  await expect(main.getByText(/is now/)).toHaveCount(0);
  await expect(main.getByText(movedHidden.identifier)).toHaveCount(0);

  await page.goto(`/teams/${eng.key}?priority=1&q=${keptTask.identifier}`);
  await expect(main.getByText("No tasks match these filters")).toBeVisible();
  await expect(main.getByText(/is now/)).toHaveCount(0);
});
