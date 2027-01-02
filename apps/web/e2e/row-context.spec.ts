import {
  archiveTaskRoute,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  getViewRoute,
  listStatusesRoute,
  listViewPreferencesRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { returnToWindow } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

const day = 24 * 60 * 60 * 1000;
const longName = "Alexandra Montgomery of the North Workshop";

async function seed() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const makeTeam = (prefix: string, visibility: "public" | "private") =>
    api.request(createProjectRoute, {
      body: {
        key: prefix + suffix,
        name: `Workshop ${prefix}${suffix}`,
        visibility,
      },
    });
  const team = await makeTeam("T", "private");
  const reader = await newReader(api, team, longName);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const status = (type: string) => {
    const value = statuses.find((item) => item.type === type);
    if (!value) throw new Error(`Missing ${type} status`);
    return value.id;
  };
  const task = async (title: string, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId: team.id,
          statusId: status("unstarted"),
          title,
          ...body,
        },
      })
    ).task;
  const elsewhere = await makeTeam("R", "public");
  const hidden = await makeTeam("H", "private");
  const parentIn = (projectId: Task["projectId"]) =>
    api.request(createTaskRoute, {
      body: { projectId, title: "Prepare a plan" },
    });
  const { task: parent } = await parentIn(elsewhere.id);
  const { task: privateParent } = await parentIn(hidden.id);
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: "Workshop plans", leadTeamId: team.id },
  });
  const label = await api.request(createLabelRoute, {
    body: {
      projectId: team.id,
      color: "#aa3300",
      name: "Workshop maintenance",
    },
  });
  const shown = await task(
    "Prepare supplies and coordinate the maintenance schedule for the workshop",
    {
      parentId: parent.id,
      outcomeId: outcome.id,
      assigneeId: reader.user.id,
      labelIds: [label.id],
      dueOn: new Date(Date.now() + 14 * day).toISOString().slice(0, 10),
    },
  );
  const assigned = { assigneeId: reader.user.id };
  const root = await task("Sweep the floor", assigned);
  const short = await task("Check the plan", {
    ...assigned,
    parentId: parent.id,
  });
  await task("Read the draft", {
    parentId: short.id,
    statusId: status("completed"),
  });
  const privateChild = await task("Sort the tools", {
    parentId: privateParent.id,
  });
  const subTask = (title: string, type: string) =>
    task(title, { parentId: shown.id, statusId: status(type) });
  const open = await subTask("Order supplies", "started");
  await subTask("Check stock", "completed");
  await subTask("Clear the shelf", "canceled");
  const archived = await subTask("Collect old supplies", "started");
  await api.request(archiveTaskRoute, { params: { ref: archived.identifier } });
  return {
    api,
    team,
    reader,
    parent,
    outcome,
    shown,
    root,
    short,
    privateChild,
    open,
    status,
  };
}

const link = (page: Page, { identifier }: Task) =>
  page.getByRole("main").getByRole("link", { name: identifier });
const item = (page: Page, task: Task) =>
  page
    .getByRole("main")
    .getByRole("listitem")
    .filter({
      has: page.getByRole("link", { name: task.identifier }),
    });

test("relationship details fit list rows and cards across widths", async ({
  page,
}, testInfo) => {
  const { team, reader, parent, root, short, shown } = await seed();
  await page.clock.install({ time: Date.now() + 2 * day });
  await installApiSession(page, reader.api);
  for (const layout of ["list", "board"]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/teams/${team.key}?view=${layout}`);
    for (const width of [390, 768, 1024, 1280, 1920]) {
      if (width !== 390) await page.setViewportSize({ width, height: 844 });
      await expect(link(page, shown)).toHaveAccessibleDescription(
        new RegExp(
          `Parent ${parent.identifier} 2 of 4 sub-tasks closed, 1 canceled`,
        ),
      );
      const row = item(page, shown);
      const progress = row.getByTitle("2 of 4 sub-tasks closed, 1 canceled");
      await expect(progress.getByText("2/4", { exact: true })).toHaveCount(1);
      await expect(row.getByRole("link", { name: /Parent/ })).toHaveCount(0);
      await expect(progress.locator("[tabindex], a, button")).toHaveCount(0);
      await expect(row.getByTitle(/^Todo since /)).toHaveCount(1);
      await expect(
        row.getByTitle(
          new RegExp(`^With ${longName} since .*\\. Waits for ${longName}$`),
        ),
      ).toHaveCount(1);
      const label = row.getByTitle("Workshop maintenance");
      await expect(label).toHaveCount(1);
      if (layout === "list" && width >= 1280) {
        await expect(label).toHaveCSS("font-size", "12px");
        await expect(label).toBeInViewport({ ratio: 1 });
      }
      if (width === 390 || layout === "board") {
        await progress.scrollIntoViewIfNeeded();
        await expect(progress).toBeInViewport();
        await progress.hover();
      }
      if (width === 390 && layout === "list") {
        const [titleBox, progressBox] = await boxesOf(
          row.locator("[id$=title]"),
          progress,
        );
        expect(progressBox?.y).toBeGreaterThan(titleBox?.y ?? Infinity);
      }
      if (layout === "list" && width >= 1024) {
        await expect(
          row.getByText(`Parent ${parent.identifier}`, { exact: true }),
        ).toBeInViewport({ ratio: 1 });
        await expect(progress).toBeInViewport({ ratio: 1 });
        const longTitle = await row.locator("[id$=title]").boundingBox();
        expect(longTitle?.width).toBeGreaterThanOrEqual(152);
        const parentText = item(page, short).getByText(
          `Parent ${parent.identifier}`,
          { exact: true },
        );
        await expect(parentText).toBeInViewport({ ratio: 1 });
        await expect(
          item(page, short).getByTitle("1 of 1 sub-tasks done"),
        ).toBeInViewport({ ratio: 1 });
        const [titleBox, parentBox] = await boxesOf(
          item(page, short).locator("[id$=title]"),
          parentText,
        );
        expect(parentBox?.x).toBeGreaterThanOrEqual(
          (titleBox?.x ?? Infinity) + (titleBox?.width ?? 0),
        );
        expect(
          Math.abs((parentBox?.y ?? Infinity) - (titleBox?.y ?? 0)),
        ).toBeLessThan(4);
        const columns = (task: Task) =>
          item(page, task).locator("[id$=holder], [id$=held], [id$=since]");
        await expect(columns(root)).toHaveCount(3);
        await expect(columns(short)).toHaveCount(3);
        const edges = (
          await boxesOf(
            columns(root).first(),
            columns(root).nth(1),
            columns(root).last(),
            columns(short).first(),
            columns(short).nth(1),
            columns(short).last(),
          )
        ).map((box) => box.x);
        expect(edges.slice(3)).toEqual(edges.slice(0, 3));
      }
      await expectNoHorizontalScroll(page);
      if (layout === "list" && width >= 1024) {
        await row.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        await page.screenshot({
          path: testInfo.outputPath(`${layout}-${width}.png`),
        });
      }
      if (width === 1920) {
        const ratio = progress.getByText("2/4", { exact: true });
        const path = `/tasks/${shown.identifier}`;
        for (const click of [
          { button: "middle" },
          { modifiers: ["Control"] },
        ] as const) {
          const opened = page.context().waitForEvent("page");
          await ratio.click(
            "button" in click
              ? { button: click.button }
              : { modifiers: [...click.modifiers] },
          );
          const tab = await opened;
          await expect(tab).toHaveURL(path);
          await tab.close();
        }
        await ratio.click();
        await expect(page).toHaveURL(path);
      }
    }
  }
});

test("the same readable relationships appear across task lists and follow another person's changes", async ({
  page,
}) => {
  const {
    api,
    team,
    reader,
    parent,
    outcome,
    shown,
    root,
    privateChild,
    open,
    status,
  } = await seed();
  const view = await reader.api.request(createViewRoute, {
    body: { teamId: team.id, name: "Workshop list" },
  });
  await installApiSession(page, reader.api);
  for (const path of [
    `/teams/${team.key}`,
    `/teams/${team.key}/views/${view.id}`,
    "/my-tasks/assigned",
    `/project/${outcome.id}`,
  ]) {
    const list = page.waitForResponse((response) => {
      const address = new URL(response.url());
      return (
        address.pathname === "/api/v1/tasks" &&
        address.searchParams.get("rowContext") === "true" &&
        response.ok()
      );
    });
    await page.goto(path);
    await expect(link(page, shown)).toHaveAccessibleDescription(
      new RegExp(
        `Parent ${parent.identifier} 2 of 4 sub-tasks closed, 1 canceled`,
      ),
    );
    await list;
  }

  await page.goto(`/teams/${team.key}`);
  await expect(link(page, root)).toBeVisible();
  await expect(link(page, root)).not.toHaveAccessibleDescription(
    /Parent |sub-tasks (done|closed)/,
  );
  await expect(link(page, privateChild)).toBeVisible();
  await expect(link(page, privateChild)).not.toHaveAccessibleDescription(
    /Parent |sub-tasks (done|closed)/,
  );
  await api.request(updateTaskRoute, {
    params: { ref: open.identifier },
    body: { statusId: status("completed") },
  });
  await returnToWindow(page);
  await expect(link(page, shown)).toHaveAccessibleDescription(
    /3 of 4 sub-tasks closed, 1 canceled/,
    { timeout: 15_000 },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/tasks",
    async (route) => {
      const url = new URL(route.request().url());
      url.searchParams.delete("rowContext");
      await route.fulfill({ response: await route.fetch({ url: url.href }) });
    },
  );
  await page.reload();
  await expect(link(page, shown)).toBeVisible();
  await expect(link(page, shown)).not.toHaveAccessibleDescription(
    /Parent |sub-tasks (done|closed)/,
  );
});

test("Display saves the two properties independently and omits the built-in values from a saved view", async ({
  page,
}) => {
  const { team, reader, parent, shown } = await seed();
  const view = await reader.api.request(createViewRoute, {
    body: { teamId: team.id, name: "Workshop list", shared: true },
  });
  await openSignedIn(page, reader.api);
  const menu = page.getByRole("menu", { name: "Display options" });
  const openDisplay = () =>
    page.getByRole("button", { name: "Display options" }).click();
  const parentChoice = menu.getByRole("menuitemcheckbox", {
    name: "Parent",
    exact: true,
  });
  const progressChoice = menu.getByRole("menuitemcheckbox", {
    name: "Sub-tasks",
    exact: true,
  });
  const parentText = new RegExp(`Parent ${parent.identifier}`);
  const progressText = /2 of 4 sub-tasks closed, 1 canceled/;
  const row = link(page, shown);
  await page.goto(`/teams/${team.key}`);
  await openDisplay();
  await expect(parentChoice).toBeChecked();
  await expect(progressChoice).toBeChecked();
  await parentChoice.click();
  await expect(row).not.toHaveAccessibleDescription(parentText);
  await expect(row).toHaveAccessibleDescription(progressText);
  await progressChoice.click();
  await expect(row).not.toHaveAccessibleDescription(progressText);
  await expect
    .poll(async () => {
      const { data } = await reader.api.request(listViewPreferencesRoute, {
        query: { viewType: "allTasks", project: team.key },
      });
      return data.find(({ type }) => type === "user")?.preferences;
    })
    .toMatchObject({ fieldParent: false, fieldSubTasks: false });
  await page.reload();
  await openDisplay();
  await expect(parentChoice).not.toBeChecked();
  await expect(progressChoice).not.toBeChecked();

  await page.goto(`/teams/${team.key}/views/${view.id}`);
  await expect(row).toHaveAccessibleDescription(parentText);
  await openDisplay();
  await progressChoice.click();
  await menu.getByRole("menuitem", { name: "Save for everyone" }).click();
  await expect
    .poll(
      async () =>
        (await reader.api.request(getViewRoute, { params: { id: view.id } }))
          .display,
    )
    .toEqual({ ...view.display, fieldSubTasks: false });
  await page.reload();
  await expect(row).toHaveAccessibleDescription(parentText);
  await expect(row).not.toHaveAccessibleDescription(progressText);
});
