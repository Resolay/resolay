import {
  createProjectRoute,
  deleteTemplateRoute,
  listTemplatesRoute,
  updateTemplateRoute,
} from "@resolay/schema";
import { admin, uniqueSuffix } from "./instance.ts";
import { workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block", colorScheme: "light" });

test("a template copies only text and asks before replacing the draft", async ({
  page,
  context,
}) => {
  test.slow();
  const { api, project } = await workspace();
  const key = `W${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: "Willow Press" },
  });
  await signIn(page, admin);
  await page.goto(`/teams/${key}/settings#templates`);
  const section = page.getByRole("region", { name: "Templates" });
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const add = section.getByRole("button", { name: "New" });
  await add.click();
  const editor = page.getByRole("dialog", { name: "New template" });
  await editor.getByLabel("Name").fill("   ");
  await button("Save").click();
  await expect(editor.getByLabel("Name")).toHaveAccessibleDescription(
    "Enter a name.",
  );
  await editor.getByLabel("Name").fill("Proof review");
  await editor.getByLabel("Title").fill("Review the cover proof");
  await editor.getByLabel("Description").fill("Check the trim and the spine.");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(section).toContainText("Proof review");
  await expect(add).toBeFocused();
  const opener = button("Edit Proof review");
  await opener.click();
  const openingTitle = page
    .getByRole("dialog", { name: "Edit template" })
    .getByLabel("Title");
  await openingTitle.fill("Temporary title");
  await openingTitle.fill("Review the cover proof");
  let asked = false;
  page.once("dialog", (dialog) => {
    asked = true;
    return dialog.accept();
  });
  await page.keyboard.press("Escape");
  page.removeAllListeners("dialog");
  expect(asked).toBe(false);
  await expect(opener).toBeFocused();
  await opener.click();
  await button("Cancel").click();
  await expect(opener).toBeFocused();
  await opener.click();
  const edit = page.getByRole("dialog", { name: "Edit template" });
  const [saved] = (
    await api.request(listTemplatesRoute, { query: { team: key } })
  ).data;
  if (!saved) throw new Error("Expected a saved template");
  const params = { id: saved.id };
  await edit.getByLabel("Name").fill("Cover review");
  await api.request(updateTemplateRoute, {
    params,
    body: { title: "Latest cover" },
  });
  await button("Save").click();
  await expect(edit.getByRole("alert")).toContainText("Save again");
  await expect(edit.getByLabel("Name")).toHaveValue("Cover review");
  await expect(edit.getByLabel("Title")).toHaveValue("Review the cover proof");
  page.once("dialog", (dialog) => dialog.accept());
  await button("Cancel").click();
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(edit.getByLabel("Title")).toHaveValue("Latest cover");
  await edit.getByLabel("Title").fill("Review the cover proof");
  await edit.getByLabel("Name").fill("Cover review");
  await api.request(updateTemplateRoute, {
    params,
    body: { title: "Revised cover" },
  });
  await button("Save").click();
  await expect(edit.getByRole("alert")).toContainText("Save again");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(section).toContainText("Cover review");
  await expect(edit).toBeHidden();
  await expect(button("Edit Cover review")).toBeFocused();
  await page.goto(`/teams/${key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("New task from template");
  const command = page.getByRole("option", { name: "New task from template…" });
  await expect(command).toBeVisible();
  await page.keyboard.press("Enter");
  const menuItem = page.getByRole("menuitem", { name: "Cover review" });
  await expect(menuItem).toBeVisible();
  await expect(menuItem).toBeFocused();
  await page.keyboard.press("Escape");
  const dialog = page.getByRole("dialog", { name: "New task" });
  const template = button("Template");
  const select = dialog.getByLabel("Team", { exact: true });
  await expect(template).toBeFocused();
  await select.selectOption(project.id);
  await expect(template).toHaveCount(0);
  await select.selectOption(team.id);
  await expect(template).toHaveAttribute("aria-expanded", "false");
  await template.press("Enter");
  await expect(menuItem).toBeFocused();
  await page.keyboard.press("Enter");
  const title = dialog.getByRole("textbox", { name: "Title" });
  const description = dialog.getByRole("textbox", { name: "Description" });
  await expect(title).toHaveValue("Review the cover proof");
  await expect(description).toHaveText("Check the trim and the spine.");
  await expect(title).toBeFocused();
  await template.click();
  await menuItem.click();
  await expect(title).toBeFocused();
  await page.keyboard.type(" today");
  await expect(title).toHaveValue("Review the cover proof today");
  await title.fill("Keep the cover");
  await description.fill("Keep the text");
  await template.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(template).toBeFocused();
  await page.keyboard.press("Enter");
  await menuItem.click();
  const question = page.getByRole("dialog", {
    name: "Replace the title and description?",
  });
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(template).toBeFocused();
  await expect(title).toHaveValue("Keep the cover");
  await expect(description).toHaveText("Keep the text");
  await template.click();
  await menuItem.click();
  await question.getByRole("button", { name: "Replace" }).click();
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Review the cover proof");
  await expect(description).toHaveText("Check the trim and the spine.");
  await select.selectOption(project.id);
  await expect(template).toHaveCount(0);
  await expect(title).toHaveValue("Review the cover proof");
  await expect(description).toHaveText("Check the trim and the spine.");
  await select.selectOption(team.id);
  await expect(template).toBeVisible();
  await button("Create more").click();
  await expect(title).toHaveValue("");
  await expect(description).toHaveText("");
  await expect(template).toBeVisible();
  await setWorkerOffline(context, true);
  await expect(template).toHaveCount(0);
  await setWorkerOffline(context, false);
  await template.click();
  await menuItem.click();
  await api.request(updateTemplateRoute, {
    params,
    body: { title: "Revised" },
  });
  await api.request(deleteTemplateRoute, { params });
  await select.selectOption(project.id);
  await select.selectOption(team.id);
  await expect(template).toHaveCount(0);
  await expect(title).toHaveValue("Review the cover proof");
  await expect(description).toHaveText("Check the trim and the spine.");
  await button("Discard").click();
  await page.goto(`/teams/${key}/settings#templates`);
  await add.click();
  await editor.getByLabel("Name").fill("Archive");
  await button("Save").click();
  await button("Edit Archive").click();
  await button("Delete Archive").click();
  await button("Delete").click();
  await expect(
    section.getByRole("heading", { name: "Templates" }),
  ).toBeFocused();
});
