import type { Locator } from "@playwright/test";
import { createCommentRoute, createTaskRoute } from "@resolay/schema";
import { resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

async function paintedWords(box: Locator, words: string[]) {
  return box.evaluate((element, words) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const positions = words.map((word) => {
      walker.currentNode = element;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent?.indexOf(word) ?? -1;
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + word.length);
        return { word, x: range.getBoundingClientRect().left };
      }
      throw new Error(`Missing painted word: ${word}`);
    });
    return positions.sort((a, b) => a.x - b.x).map(({ word }) => word);
  }, words);
}

test("task titles and comment blocks follow the direction of their own text", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project, "River Park");
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "مراجعة DOC-42 اليوم" },
  });
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: {
      body: `שלום @${reader.user.handle} היום\n\n- בדיקה נוספת\n- English neighbour\n\n> הערה נוספת`,
    },
  });

  await page.emulateMedia({ colorScheme: "light" });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const title = page.getByRole("textbox", { name: "Task title" });
  const comment = page
    .locator(".markdown")
    .filter({ hasText: "English neighbour" });
  const editor = page.getByRole("textbox", { name: "Comment" });
  await expect(title).toHaveValue(task.title);
  await expect(comment.getByText("River Park")).toBeVisible();

  const capture = process.env.RESOLAY_DIRECTION_CAPTURE;
  if (capture) {
    for (const width of [1280, 390]) {
      await resizeApp(page, { width, height: 900 });
      await page.screenshot({
        path: `${capture}-${width}.png`,
        fullPage: true,
      });
    }
    await resizeApp(page, { width: 1280, height: 900 });
  }

  await expect(title).toHaveCSS("direction", "rtl");
  await title.fill("! 7 Review the draft");
  await expect(title).toHaveCSS("direction", "ltr");
  await title.fill("");
  await page.keyboard.insertText("📝 7 مراجعة DOC-42 اليوم");
  await expect(title).toHaveCSS("direction", "rtl");
  await title.press("Escape");
  await expect(title).toHaveValue(task.title);

  const line = comment.locator("p").first();
  await expect(line).toHaveCSS("direction", "rtl");
  expect(await paintedWords(line, ["שלום", "River", "Park", "היום"])).toEqual([
    "היום",
    "River",
    "Park",
    "שלום",
  ]);
  await expect(comment.locator("li").first()).toHaveCSS("direction", "rtl");
  await expect(comment.getByText("English neighbour")).toHaveCSS(
    "direction",
    "ltr",
  );
  await expect(comment.locator("blockquote")).toHaveCSS(
    "border-right-width",
    "2px",
  );

  await editor.focus();
  await page.keyboard.insertText("שלום היום");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("English neighbour");
  await expect(editor.locator("p").first()).toHaveCSS("direction", "rtl");
  await expect(editor.locator("p").last()).toHaveCSS("direction", "ltr");

  await page.goto(`/teams/${project.key}`);
  const row = page.locator(`a[data-row][href="/tasks/${task.identifier}"]`);
  const rowTitle = row.getByText(task.title, { exact: true });
  await expect(rowTitle).toHaveCSS("direction", "rtl");
  expect(
    await paintedWords(rowTitle, ["مراجعة", "DOC", "42", "اليوم"]),
  ).toEqual(["اليوم", "DOC", "42", "مراجعة"]);
});
