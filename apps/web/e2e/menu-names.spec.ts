import {
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ colorScheme: "light", viewport: { width: 1280, height: 800 } });

test("the command menu finds appearance choices, team views and waiting tasks by name", async ({
  page,
}) => {
  const { api } = await workspace();
  const design = await api.request(createProjectRoute, {
    body: { key: "MNDS", name: "Design Studio" },
  });
  const planning = await api.request(createProjectRoute, {
    body: { key: "MNPL", name: "Planning Office" },
  });
  const reader = await newReader(api, design);
  await api.request(setProjectMemberRoute, {
    params: { key: planning.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  await signIn(page, reader.credentials);

  const command = page.getByRole("combobox", { name: "Command menu" });
  const openMenu = () => page.keyboard.press("Control+k");
  const option = (name: string) => page.getByRole("option", { name });
  const choose = async (query: string, name: string) => {
    await command.fill(query);
    await option(name).click();
    await expect(command).toBeHidden();
  };
  const appearance = page.locator("html");
  await openMenu();
  await expect(command).toBeVisible();
  await expect(
    page.getByRole("option", { name: /appearance|views of|waiting for you/i }),
  ).toHaveCount(0);
  for (const query of ["theme", "appearance"]) {
    await command.fill(query);
    for (const name of ["Same as the system (current)", "Light", "Dark"])
      await expect(option(`Appearance: ${name}`)).toBeVisible();
  }
  await choose("dark", "Appearance: Dark");
  await expect(appearance).toHaveAttribute("data-appearance", "dark");
  await openMenu();
  await command.fill("theme");
  await expect(option("Appearance: Dark (current)")).toBeVisible();
  await choose("light", "Appearance: Light");
  await expect(appearance).toHaveAttribute("data-appearance", "light");
  await openMenu();
  await choose("system", "Appearance: Same as the system");
  await expect(appearance).toHaveAttribute("data-appearance", "system");
  await openMenu();
  await command.fill("views");
  await expect(option("Go to Views of Design Studio")).toBeVisible();
  await choose("views", "Go to Views of Planning Office");
  await expect(page).toHaveURL("/teams/MNPL/views");

  for (const [name, path] of [
    ["Browse teams", "/teams"],
    ["Preferences", "/settings/account/preferences"],
    ["Notifications", "/settings/account/notifications"],
    ["Security & access", "/settings/account/security"],
    ["API keys", "/settings/account/api-keys"],
  ] as const) {
    await openMenu();
    await choose(name, `Go to ${name}`);
    await expect(page).toHaveURL(path);
  }
  await openMenu();
  await choose("waiting", "Go to Waiting for you");
  await expect(page).toHaveURL("/my-tasks/assigned#waiting");
  const waiting = page.getByRole("region", { name: "Waiting for you" });
  await expect(waiting.getByRole("heading")).toHaveText("Waiting for you0");

  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: design.key },
  });
  const todo = statuses.find(({ name }) => name === "Todo");
  if (!todo) throw new Error("Expected a Todo status");
  const { task } = await api.request(createTaskRoute, {
    body: {
      title: "Review the sketches",
      projectId: design.id,
      statusId: todo.id,
      assigneeId: reader.user.id,
    },
  });
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: /^Inbox/ })
    .click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await openMenu();
  await choose("waiting", "Go to Waiting for you");
  await expect(
    waiting.getByRole("link", { name: task.identifier }),
  ).toBeVisible({ timeout: 15_000 });
});

test("time in status names both teams for a repeated status and leaves distinct labels alone", async ({
  page,
}) => {
  const { api } = await workspace();
  const source = await api.request(createProjectRoute, {
    body: { key: "MNSRC", name: "Workshop" },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: "MNDST", name: "Warehouse" },
  });
  const reader = await newReader(api, source);
  await api.request(setProjectMemberRoute, {
    params: { key: target.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: source.key },
  });
  const todo = statuses.find(({ name }) => name === "Todo");
  const backlog = statuses.find(({ name }) => name === "Backlog");
  if (!todo || !backlog) throw new Error("Expected Todo and Backlog statuses");
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: source.id,
      statusId: todo.id,
      title: "Pack the samples",
    },
  });
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { statusId: backlog.id },
  });
  const moved = await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { projectId: target.id },
  });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${moved.task.identifier}`);
  const statusesShown = page
    .getByRole("region", { name: "Time in status" })
    .getByRole("listitem");
  await expect(statusesShown).toHaveText([
    /^Todo(?! \()/,
    /^Backlog \(Workshop\)/,
    /^Backlog \(Warehouse\)/,
  ]);
});
