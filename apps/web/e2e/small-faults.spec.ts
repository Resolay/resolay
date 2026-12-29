import { join } from "node:path";
import {
  createCommentRoute,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  unsubscribeFromTaskRoute,
  updateTaskRoute,
  updateViewRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({
  ...unrecorded,
  serviceWorkers: "block",
  colorScheme: "light",
  locale: "en-US",
});

const menu = (page: Page) => page.getByRole("dialog", { name: "Command menu" });
const actions = (page: Page) =>
  page.getByRole("button", { name: "Task actions" });
const properties = (page: Page) =>
  page.getByRole("region", { name: "Properties" });
const openMenu = (page: Page) => page.keyboard.press("Control+k");

function teamOf(
  api: Client,
  name: string,
  visibility: "public" | "private" = "private",
) {
  const key = `W${uniqueSuffix(8).toUpperCase()}`;
  return api.request(createProjectRoute, { body: { key, name, visibility } });
}

async function capture(page: Page, name: string) {
  const directory = process.env.RESOLAY_FAULT_CAPTURES;
  if (directory)
    await page.screenshot({ path: join(directory, `${name}.png`) });
}

for (const method of ["button", "shortcut", "command", "manual choice"]) {
  test(`New task opened by ${method} while a team loads keeps its team and text`, async ({
    page,
  }) => {
    const { api } = await workspace();
    const other = await teamOf(api, "Workshop", "public");
    const team = await teamOf(api, "Harbor");
    const member = await newReader(api, other);
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: member.user.id },
      body: { role: "member" },
    });
    await openSignedIn(page, member.api);
    const release = Promise.withResolvers<void>();
    await page.route(
      `**/api/v1/projects/${team.key}/statuses*`,
      async (route) => {
        await release.promise;
        await route.fallback();
      },
    );
    try {
      await page.getByRole("link", { name: team.name, exact: true }).click();
      await expect(page.getByText("Loading…", { exact: true })).toBeVisible();
      if (method === "command") {
        await openMenu(page);
        await menu(page)
          .getByRole("option", { name: "Create new task", exact: true })
          .click();
      } else if (method === "button") {
        await page.getByRole("button", { name: "Create new task" }).click();
      } else {
        await page.keyboard.press("c");
      }
      const composer = page.getByRole("dialog", { name: "New task" });
      const title = composer.getByRole("textbox", { name: "Title" });
      const selected = composer.getByRole("combobox", { name: "Team" });
      await title.fill("Repair the dock ladder");
      if (method === "manual choice") {
        await expect(selected).toHaveValue(team.id);
        await selected.selectOption(other.id);
      }
      release.resolve();
      await expect(
        page.getByRole("heading", { name: team.name, includeHidden: true }),
      ).toBeVisible();
      await expect(selected).toHaveValue(
        method === "manual choice" ? other.id : team.id,
      );
      await expect(title).toHaveValue("Repair the dock ladder");
    } finally {
      release.resolve();
    }
  });
}

for (const kind of ["status", "label", "view"] as const) {
  for (const refused of [false, true]) {
    test(`typing during a ${refused ? "refused" : "successful"} ${kind} rename keeps the newer text`, async ({
      page,
    }) => {
      const { api } = await workspace();
      const team = await teamOf(api, "Harbor");
      const standby = "Ready";
      const previous = kind === "status" ? "Todo" : "Dock";
      const first = refused && kind === "status" ? "Done" : standby;
      const { data: statuses } = await api.request(listStatusesRoute, {
        params: { key: team.key },
      });
      const status = statuses.find(({ name }) => name === previous);
      const item =
        kind === "view"
          ? await api.request(createViewRoute, {
              body: { teamId: team.id, name: previous },
            })
          : kind === "label"
            ? await api.request(createLabelRoute, {
                body: { projectId: team.id, color: "#5e6ad2", name: previous },
              })
            : status;
      if (!item) throw new Error("Expected a name to edit");
      if (kind === "label" && refused) {
        await api.request(createLabelRoute, {
          body: { projectId: team.id, color: "#5e6ad2", name: first },
        });
      }

      const paths = {
        view: "views",
        label: "settings/labels",
        status: "settings/statuses",
      };
      await openSignedIn(page, api, `/teams/${team.key}/${paths[kind]}`);
      const field = page.getByRole("textbox", {
        name: kind === "view" ? "Name" : /^Name of /,
        exact: true,
      });
      const nameControl = (name: string) =>
        kind === "view"
          ? page.getByRole("link", { name, exact: true })
          : page.getByRole("button", { name: `Rename ${name}`, exact: true });
      if (kind === "view") {
        await page.getByRole("button", { name: `${previous} actions` }).click();
        await page.getByRole("menuitem", { name: "Rename" }).click();
      } else {
        await nameControl(previous).click();
      }

      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const endpoint = `**/api/v1/${kind === "status" ? "statuses" : `${kind}s`}/${item.id}`;
      await page.route(endpoint, async (route) => {
        if (route.request().method() === "PATCH") {
          started.resolve();
          await release.promise;
        }
        await route.fallback();
      });
      try {
        await field.fill(first);
        await field.press("Enter");
        await started.promise;
        await field.pressSequentially(" for review");
        await expect(field).toHaveValue(`${first} for review`);
        if (kind === "view" && refused) {
          await api.request(updateViewRoute, {
            params: { id: item.id },
            body: { name: "On hold" },
          });
        }
        release.resolve();
        if (refused) {
          await expect(
            page.getByRole("alert").filter({
              hasText: /Name already in use|changed in the meantime/,
            }),
          ).toBeVisible();
        } else {
          const saved =
            kind === "view"
              ? page.getByRole("link", {
                  name: first,
                  exact: true,
                  includeHidden: true,
                })
              : page.getByRole("textbox", { name: `Name of ${first}` });
          await expect(saved).toBeAttached();
        }
        await expect(field).toHaveValue(`${first} for review`);
        if (kind === "view") {
          await expect(
            page.getByRole("dialog").getByRole("button", { name: "Rename" }),
          ).toBeEnabled();
        } else await expect(field).toHaveAttribute("aria-busy", "false");
        await field.press("Enter");
        await expect(nameControl(`${first} for review`)).toBeVisible();
      } finally {
        release.resolve();
      }
    });
  }
}

async function delegatedTask(
  page: Page,
  name = "QA",
  delegateIsReader = false,
) {
  const { api } = await workspace();
  const team = await teamOf(api, "Harbor Maintenance");
  const owner = await newReader(api, team, "Dock coordinator");
  const delegate = await newReader(api, team, name);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Inspect the north pier",
      assigneeId: owner.user.id,
      delegateId: delegate.user.id,
    },
  });
  const change = (assigneeId: typeof owner.user.id) =>
    api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { assigneeId, delegateId: delegate.user.id },
    });
  await openSignedIn(
    page,
    (delegateIsReader ? delegate : owner).api,
    `/tasks/${task.identifier}`,
  );
  await expect(actions(page)).toBeVisible();
  return { api, team, owner, task, change };
}

test("a Hand back draft follows its original recipient", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { api, team, owner, change } = await delegatedTask(page, "QA", true);
  const replacement = await newReader(api, team, "Shift lead");
  const handBack = () =>
    properties(page).getByRole("button", { name: "Hand back" }).click();
  const dialog = page.getByRole("dialog", { name: "Hand back" });
  const note = dialog.getByRole("textbox", { name: "Hand-off note" });
  await handBack();
  await note.fill("The eastern ladder needs a new latch.");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await change(replacement.user.id);
  await page.reload();
  await handBack();
  await expect(dialog.getByText("Assignee: Shift lead")).toBeVisible();
  await expect(note).toBeEmpty();
  await capture(page, "hand-back-new-recipient-1280");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await change(owner.user.id);
  await page.reload();
  await handBack();
  await expect(dialog.getByText("Assignee: Dock coordinator")).toBeVisible();
  await expect(note).toHaveText("The eastern ladder needs a new latch.");
  await capture(page, "hand-back-original-recipient-1280");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await openMenu(page);
  await menu(page)
    .getByRole("option", { name: "Hand back", exact: true })
    .click();
  await dialog.getByRole("button", { name: "Hand back" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.locator("main :is(button, a, input, textarea):focus"),
  ).toHaveCount(1);
});

for (const name of ["QA", "Harbor Maintenance Review Coordinator"]) {
  test(`Take back shares a line with the ${name === "QA" ? "short" : "long"} delegate name`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await delegatedTask(page, name);
    const delegate = properties(page).getByText(name, { exact: true });
    const takeBack = properties(page).getByRole("button", {
      name: "Take back",
    });
    await expect(delegate).toHaveAttribute("title", name);
    await expect(takeBack).toBeVisible();
    const [nameBox, buttonBox] = await boxesOf(delegate, takeBack);
    if (!nameBox || !buttonBox)
      throw new Error("Expected visible delegate controls");
    expect(
      Math.abs(
        nameBox.y + nameBox.height / 2 - buttonBox.y - buttonBox.height / 2,
      ),
    ).toBeLessThan(1);
    expect(
      await delegate.evaluate(
        (element) => element.scrollWidth > element.clientWidth,
      ),
    ).toBe(name !== "QA");
    await capture(
      page,
      name === "QA" ? "delegate-short-name-1280" : "delegate-long-name-1280",
    );
  });
}

test("an arriving comment keeps the open command menu in place", async ({
  page,
}) => {
  await page.clock.install();
  const { api, team, owner, task } = await delegatedTask(page);
  const params = { ref: task.identifier };
  await owner.api.request(unsubscribeFromTaskRoute, {
    params: { ...params, userId: "me" },
  });
  await owner.api.request(createViewRoute, {
    body: { teamId: team.id, name: "Pier inspections" },
  });
  await page.reload();
  const activity = page.getByRole("region", {
    name: "Activity",
    includeHidden: true,
  });
  await expect(
    activity.getByRole("button", { name: "Subscribe", exact: true }),
  ).toBeVisible();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/views?*", async (route) => {
    await release.promise;
    await route.fallback();
  });
  try {
    await openMenu(page);
    const options = menu(page)
      .getByRole("group", { name: task.identifier, exact: true })
      .getByRole("option");
    await options.filter({ hasText: /^Subscribe$/ }).hover();
    const chosen = menu(page).getByRole("option", { selected: true });
    await expect(chosen).toHaveText("Subscribe");
    const before = await options.allTextContents();
    await api.request(createCommentRoute, {
      params,
      body: { body: `The west mooring is clear. @${owner.user.handle}` },
    });
    await page.clock.fastForward(31_000);
    await page.evaluate(() =>
      window.dispatchEvent(new Event("visibilitychange")),
    );
    await expect(
      activity.getByText("The west mooring is clear.", { exact: false }),
    ).toBeVisible();
    await expect(
      activity.getByRole("button", {
        name: "Unsubscribe",
        includeHidden: true,
      }),
    ).toBeVisible();
    release.resolve();
    await expect(
      menu(page).getByRole("option", { name: "Go to view: Pier inspections" }),
    ).toBeVisible();
    await expect(options).toHaveText(before);
    await expect(chosen).toHaveText("Subscribe");
  } finally {
    release.resolve();
  }
});

for (const width of [1280, 390]) {
  test(`an open command menu follows connectivity at ${width} pixels`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await delegatedTask(page);
    await openMenu(page);
    const command = menu(page).getByRole("option", { name: "Change status…" });
    const field = menu(page).getByRole("combobox");
    await expect(command).toBeVisible();
    await field.fill("change status");
    await expect(command).toBeVisible();
    await setWorkerOffline(context, true);
    try {
      await expect(command).toHaveCount(0);
      await expect(field).toHaveValue("change status");
      await capture(page, `command-menu-offline-${width}`);
    } finally {
      await setWorkerOffline(context, false);
    }
    await expect(command).toBeVisible();
    await expect(field).toHaveValue("change status");
    await capture(page, `command-menu-reconnected-${width}`);
  });
}
