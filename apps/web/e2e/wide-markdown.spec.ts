import { createCommentRoute, createTaskRoute } from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

const line = "pnpm --filter web exec playwright test --project=webkit";
const table = (cells: string[]) =>
  [cells, cells.map(() => "---"), cells]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
const columns = Array.from({ length: 12 }, (_, at) => `Column${at}`);

test("Tab stops at code and tables in a comment only while they scroll sideways", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Run the browser tests" },
  });
  const blocks = [
    "```\nls\n```",
    `\`\`\`\n${line}\n\`\`\``,
    table(["Short"]),
    table(["[Guide](https://docs.example)", ...columns]),
  ];
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: blocks.join("\n\n") },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const code = page.locator("pre", { hasText: line });
  const wideTable = page.locator(".markdown table", { hasText: "Guide" });
  const short = [
    page.locator("pre", { hasText: /^ls$/ }),
    page.locator(".markdown table", { hasText: "Short" }),
  ];
  for (const box of [code, wideTable])
    await expect(box).toHaveAttribute("tabindex", "0");
  for (const box of short) await expect(box).not.toHaveAttribute("tabindex");

  await code.focus();
  await page.keyboard.press("Tab");
  await expect(wideTable).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(code).toBeFocused();

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(code).not.toHaveAttribute("tabindex");
});
