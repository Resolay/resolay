import {
  type CreateTask,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  type ProjectMember,
  resolveCommentRoute,
  setProjectMemberRoute,
  updateMeRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { changeCheckAnswered, nextChangeCheck, returnToWindow } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function setUp() {
  const { api } = await workspace();
  const newTeam = (name: string) => {
    const suffix = uniqueSuffix().toUpperCase();
    return api.request(createProjectRoute, {
      body: {
        key: `O${suffix}`,
        name: `${name} ${suffix}`,
        visibility: "private",
      },
    });
  };
  const team = await newTeam("Workshop");
  const reader = await newReader(api, team);
  const newTask = async (title: string, fields: Partial<CreateTask> = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: team.id, title, ...fields },
      })
    ).task;
  return { api, newTeam, team, reader, newTask };
}

const taskUrl = (task: { identifier: string }) => `/tasks/${task.identifier}`;
test("a person's new name reaches a task that someone else has open", async ({
  page,
  context,
}) => {
  const { api, team, reader, newTask } = await setUp();
  const writer = await newReader(api, team, "Workshop Lead");
  const task = await newTask("Order new lamps", { assigneeId: writer.user.id });
  const comment = await writer.api.request(createCommentRoute, {
    params: { ref: task.id },
    body: { body: "Use warm bulbs." },
  });

  await installApiSession(page, reader.api);
  const list = await page.context().newPage();
  await list.goto(`/teams/${team.key}`);
  const row = list.locator(`a[data-row][href="${taskUrl(task)}"]`);
  await expect(row).toHaveAccessibleDescription(/Workshop Lead/);
  await page.bringToFront();
  const following = changeCheckAnswered(page);
  await page.goto(taskUrl(task));
  const card = page.locator(`#comment-${comment.id}`);
  await expect(card).toContainText("Workshop Lead");
  const assignee = page.getByRole("button", { name: /^Assignee: / });
  await expect(assignee).toHaveAccessibleName("Assignee: Workshop Lead");
  await following;

  const members = Promise.withResolvers<void>();
  await page.route(
    `**/api/v1/projects/${team.key}/members?*`,
    async (route) => {
      const response = await fetchFromItsOwnAddress(route, context);
      const body: { data: ProjectMember[] } = await response.json();
      if (body.data.some(({ actor }) => actor.displayName === "Lighting Lead"))
        await members.promise;
      await route.fulfill({ response, json: body });
    },
  );
  try {
    await writer.api.request(updateMeRoute, {
      body: { displayName: "Lighting Lead" },
    });
    await returnToWindow(page);
    await expect(card).toContainText("Lighting Lead", { timeout: 15_000 });
    await expect(assignee).toHaveAccessibleName("Assignee: Lighting Lead");
    await assignee.click();
    await expect(
      page.getByRole("menu").getByText("Lighting Lead", { exact: true }),
    ).toBeVisible();
  } finally {
    members.resolve();
  }
  await page.keyboard.press("Escape");
  await list.bringToFront();
  await expect(row).toHaveAccessibleDescription(/Lighting Lead/, {
    timeout: 15_000,
  });
});

test("an open task hides its parent after the parent moves out of reach", async ({
  page,
}) => {
  const { api, newTeam, reader, newTask } = await setUp();
  const from = await newTeam("Plans");
  const destination = await newTeam("Private plans");
  await api.request(setProjectMemberRoute, {
    params: { key: from.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const parent = await newTask("Plan the workshop", { projectId: from.id });
  const child = await newTask("Order tables", { parentId: parent.id });

  await page.clock.install();
  const following = changeCheckAnswered(page);
  await openSignedIn(page, reader.api, taskUrl(child));
  const parentLink = page.getByRole("link", { name: /Plan the workshop/ });
  await expect(parentLink).toBeVisible();
  await following;

  await api.request(updateTaskRoute, {
    params: { ref: parent.id },
    body: { projectId: destination.id },
  });
  await nextChangeCheck(page);

  await expect(
    page.getByText("A task you cannot see", { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(parentLink).toHaveCount(0);
});

test("an OAuth refusal uses the sign-in colors for the system and the saved appearance", async ({
  page,
}) => {
  const colors = () =>
    page.locator("body").evaluate((body) => ({
      background: getComputedStyle(body).backgroundColor,
      foreground: getComputedStyle(body).color,
      scheme: getComputedStyle(document.documentElement).colorScheme,
    }));
  for (const { colorScheme, appearance } of [
    { colorScheme: "dark", appearance: null },
    { colorScheme: "light", appearance: "dark" },
  ] as const) {
    await page.emulateMedia({ colorScheme });
    await page.goto("/sign-in");
    await page.evaluate((choice) => {
      if (choice === null) localStorage.removeItem("resolay.appearance");
      else localStorage.setItem("resolay.appearance", choice);
    }, appearance);
    await page.reload();
    const expected = await colors();
    expect(expected.scheme).toBe("dark");

    const refused = await page.goto("/oauth/authorize");
    expect(refused?.status()).toBe(400);
    await expect(
      page.getByRole("heading", { name: "Connecting the app stopped" }),
    ).toBeVisible();
    expect(await colors()).toEqual(expected);
  }
});

test("a reply fits its placeholder and keeps mentions above the phone keyboard", async ({
  page,
}) => {
  const { api, team, reader, newTask } = await setUp();
  const writer = await newReader(api, team, "Workshop Lead");
  const task = await newTask("Order new lamps");
  const comment = await writer.api.request(createCommentRoute, {
    params: { ref: task.id },
    body: { body: "Use warm bulbs." },
  });
  await writer.api.request(resolveCommentRoute, { params: { id: comment.id } });

  await page.setViewportSize({ width: 320, height: 680 });
  await openSignedIn(page, reader.api, taskUrl(task));
  await page
    .locator("summary")
    .filter({ hasText: "Resolved by Workshop Lead" })
    .click();
  await page.getByRole("button", { name: "Reply to Workshop Lead" }).click();
  const reply = page.getByRole("textbox", { name: /Reply to Workshop Lead/ });
  await expect(reply).toBeFocused();
  const placeholder = reply.locator("[data-placeholder]");
  await expect(placeholder).toHaveAttribute(
    "data-placeholder",
    "Leave a reply (thread stays resolved)…",
  );
  const fits = await placeholder.evaluate((paragraph) => {
    const field = paragraph.closest('[role="textbox"]');
    if (!field) throw new Error("The placeholder has no field");
    const box = paragraph.getBoundingClientRect();
    const style = getComputedStyle(paragraph, "::before");
    const contentRight =
      field.getBoundingClientRect().right -
      parseFloat(getComputedStyle(field).paddingRight);
    return box.left + parseFloat(style.width) <= contentRight + 1;
  });

  await page.keyboard.type(`@${writer.user.handle}`);
  const mentions = page.getByRole("listbox", { name: "Mentions" });
  await expect(
    mentions.getByRole("option", { name: /Workshop Lead/ }),
  ).toBeVisible();
  await page.evaluate(() => {
    const viewport = window.visualViewport;
    if (!viewport) throw new Error("No visual viewport");
    Object.defineProperty(viewport, "height", {
      value: 320,
      configurable: true,
    });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect
    .poll(() =>
      mentions.evaluate((list) => {
        const viewport = window.visualViewport;
        if (!viewport) throw new Error("No visual viewport");
        const { top, bottom } = list.getBoundingClientRect();
        return (
          top >= viewport.offsetTop &&
          bottom <= viewport.offsetTop + viewport.height
        );
      }),
    )
    .toBe(true);
  expect(fits).toBe(true);
});
