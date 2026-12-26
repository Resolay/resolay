import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  deleteTemplateRoute,
  listTemplatesRoute,
  updateTemplateRoute,
} from "@resolay/schema";
import { admin } from "./instance.ts";
import { workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ serviceWorkers: "block", colorScheme: "light" });

test("a template copies only text and asks before replacing the draft", async ({
  page,
  context,
}) => {
  const { api, project } = await workspace();
  const key = `W${randomBytes(3).toString("hex").toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: "Willow Press" },
  });
  await signIn(page, admin);
  await page.goto(`/teams/${key}/settings#templates`);
  const section = page.getByRole("region", { name: "Templates" });
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await section.getByRole("button", { name: "New" }).click();
  const editor = page.getByRole("dialog", { name: "New template" });
  await editor.getByLabel("Name").fill("Proof review");
  await editor.getByLabel("Title").fill("Review the cover proof");
  await editor.getByLabel("Description").fill("Check the trim and the spine.");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(section).toContainText("Proof review");
  await section.getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: "Edit template" });
  await edit.getByLabel("Name").fill("Cover review");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(section).toContainText("Cover review");
  await expect(edit).toBeHidden();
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
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "New task" });
  const title = dialog.getByRole("textbox", { name: "Title" });
  const description = dialog.getByRole("textbox", { name: "Description" });
  await expect(title).toHaveValue("Review the cover proof");
  await expect(description).toHaveText("Check the trim and the spine.");
  const template = button("Template");
  await title.fill("Keep the cover");
  await description.fill("Keep the text");
  await template.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(template).toBeFocused();
  await page.keyboard.press("Enter");
  page.once("dialog", (prompt) => prompt.dismiss());
  await menuItem.click();
  await expect(title).toHaveValue("Keep the cover");
  await expect(description).toHaveText("Keep the text");
  await template.click();
  page.once("dialog", (prompt) => prompt.accept());
  await menuItem.click();
  await expect(title).toHaveValue("Review the cover proof");
  await expect(description).toHaveText("Check the trim and the spine.");
  const select = dialog.getByLabel("Team", { exact: true });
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
  await context.setOffline(true);
  await expect(template).toHaveCount(0);
  await context.setOffline(false);
  await template.click();
  await menuItem.click();
  const [saved] = (
    await api.request(listTemplatesRoute, { query: { team: key } })
  ).data;
  if (!saved) throw new Error("Expected a saved template");
  const params = { id: saved.id };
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
});
