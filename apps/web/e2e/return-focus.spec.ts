import {
  createProjectRoute,
  createTaskRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { expectFocusOn } from "./focus.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

async function tasks() {
  const { api } = await workspace();
  const project = await api.request(createProjectRoute, {
    body: { key: `R${uniqueSuffix().toUpperCase()}`, name: "Office supplies" },
  });
  const reader = await newReader(api, project);
  const assign = async (title: string) => {
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title },
    });
    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { assigneeId: reader.user.id },
    });
    return task;
  };
  return { project, reader, assign };
}

const row = (page: Page, identifier: string) =>
  page.locator(`main a[data-row][href$="/${identifier}"]`);

for (const view of ["list", "board", "Inbox"] as const) {
  test(`Back from a command menu result returns to the focused row in ${view}`, async ({
    page,
  }) => {
    const { project, reader, assign } = await tasks();
    const target = await assign("Order the desks");
    const source = await assign("Order the chairs");
    const path =
      view === "Inbox" ? "/inbox" : `/teams/${project.key}?view=${view}`;
    await openSignedIn(page, reader.api, path);
    const focused = row(page, source.identifier);
    await focused.focus();
    await page.keyboard.press("Control+k");
    const menu = page.getByRole("dialog", { name: "Command menu" });
    await menu
      .getByRole("combobox")
      .fill(view === "board" ? String(target.number) : target.title);
    await expect(
      menu.getByRole("option", { selected: true }),
    ).toHaveAccessibleName(`${target.identifier} ${target.title}`);
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: target.title, exact: true }),
    ).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(path);
    await expectFocusOn(focused);
  });
}

for (const [archive, atEnd, expected] of [
  [false, false, "the last notification"],
  [true, false, "the next row if the last notification is archived"],
  [true, true, "the previous row if the final notification is archived"],
] as const) {
  test(`Back after two Inbox steps focuses ${expected}`, async ({ page }) => {
    const { reader, assign } = await tasks();
    const next = atEnd ? null : await assign("Order the desks");
    const last = await assign("Order the chairs");
    const second = await assign("Order the lights");
    const first = await assign("Order the shelves");
    await openSignedIn(page, reader.api, "/inbox");
    const initial = row(page, first.identifier);
    await expect(
      page.getByRole("list", { name: "Notifications" }).getByRole("link"),
    ).toHaveCount(atEnd ? 3 : 4);
    await initial.press("Enter");
    await expect(
      page.getByRole("heading", { name: first.title, exact: true }),
    ).toBeVisible();
    for (const task of [second, last]) {
      await page.keyboard.press("j");
      await expect(
        page.getByRole("heading", { name: task.title, exact: true }),
      ).toBeVisible();
    }
    if (archive) {
      await page.getByRole("button", { name: "Archive notification" }).click();
      if (next) {
        await expect(
          page.getByRole("heading", { name: next.title, exact: true }),
        ).toBeVisible();
      } else {
        await expect(page).toHaveURL("/inbox");
      }
    }
    await page.goBack();
    await expect(page).toHaveURL("/inbox");
    if (archive) await expect(row(page, last.identifier)).toHaveCount(0);
    await expectFocusOn(
      row(page, archive ? (next ?? second).identifier : last.identifier),
    );
  });
}
