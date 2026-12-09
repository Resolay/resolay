import { expect, type Page, test } from "@playwright/test";
import {
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listProjectsRoute,
  updateTaskRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { admin, serverUrl } from "./instance.ts";
import { signIn } from "./sign-in.ts";

async function newTask(api: Client, title: string, description = "") {
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title, description },
  });
  return task;
}

async function commentBodies(api: Client, identifier: string) {
  const { data } = await api.request(getTaskTimelineRoute, {
    params: { ref: identifier },
  });
  return data.flatMap((item) =>
    item.kind === "comment" ? [item.comment.body] : [],
  );
}

async function sendComment(
  page: Page,
  api: Client,
  identifier: string,
  typed: string,
) {
  const sentBefore = (await commentBodies(api, identifier)).length;
  const comment = page.getByLabel("Comment", { exact: true });
  await comment.click();
  await page.keyboard.type(typed);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect
    .poll(async () => (await commentBodies(api, identifier)).length)
    .toBe(sentBefore + 1);
  await expect(comment).toHaveText("");
}

const shortcuts: [typed: string, markdown: string][] = [
  ["**bold** text", "**bold** text"],
  ["*italic* text", "*italic* text"],
  ["_italic_ text", "*italic* text"],
  ["~struck~ text", "~~struck~~ text"],
  ["# Heading", "# Heading"],
  ["## Heading", "## Heading"],
  ["### Heading", "### Heading"],
  ["#### Heading", "#### Heading"],
  ["* item", "* item"],
  ["- item", "- item"],
  ["+ item", "+ item"],
  ["1. item", "1. item"],
  ["[] task", "- [ ] task"],
  ["> quote", "> quote"],
  ["___", "---"],
  ["|--Name", "| Name |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |"],
];

test("each Markdown shortcut typed in a comment saves its documented Markdown", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const api = await signedInApi(admin);
  const task = await newTask(api, "Shortcuts");
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  for (const [typed] of shortcuts) {
    await sendComment(page, api, task.identifier, typed);
  }
  expect(await commentBodies(api, task.identifier)).toEqual(
    shortcuts.map(([, markdown]) => markdown),
  );
});

test("the slash menu lists the blocks and inserts the chosen one", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Slash menu");
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByLabel("Comment", { exact: true }).click();
  await page.keyboard.type("/");
  const commands = page.getByRole("listbox", { name: "Commands" });
  await expect(commands.getByRole("option")).toHaveText([
    "Heading 1",
    "Heading 2",
    "Heading 3",
    "Bulleted list",
    "Numbered list",
    "Checklist",
    "Quote",
    "Code block",
    "Table",
    "Divider",
  ]);
  await page.keyboard.type("check");
  await page.keyboard.press("Enter");
  await page.keyboard.type("ship it");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect
    .poll(() => commentBodies(api, task.identifier))
    .toEqual(["- [ ] ship it"]);
});

test("a mention stores a person as @handle and a task as a link, and renders them by name and title", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const target = await newTask(api, "Mention target");
  const task = await newTask(api, "Mentions");
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByLabel("Comment", { exact: true }).click();
  await page.keyboard.type("@ad");
  const mentions = page.getByRole("listbox", { name: "Mentions" });
  await mentions.getByRole("option", { name: "Ada Admin @ada" }).click();
  await page.keyboard.type(`see @${target.identifier}`);
  await expect(mentions.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const link = `${serverUrl.origin}/tasks/${target.identifier}`;
  await expect
    .poll(() => commentBodies(api, task.identifier))
    .toEqual([`@ada see [${target.identifier}](${link})`]);
  const timeline = page.getByRole("region", { name: "Timeline" });
  await expect(timeline).toContainText("Ada Admin see");
  await expect(
    timeline.getByRole("link", { name: `${target.identifier} Mention target` }),
  ).toBeVisible();
});

test.describe("with the clipboard", () => {
  test.use({ permissions: ["clipboard-read", "clipboard-write"] });

  test("pasting a task identifier makes a link to the task", async ({
    page,
  }) => {
    const api = await signedInApi(admin);
    const target = await newTask(api, "Paste target");
    const task = await newTask(api, "Paste");
    await signIn(page, admin);
    await page.goto(`/tasks/${task.identifier}`);
    await page.evaluate(
      `navigator.clipboard.writeText(${JSON.stringify(target.identifier)})`,
    );
    await page.getByLabel("Comment", { exact: true }).click();
    await page.keyboard.press("ControlOrMeta+V");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect
      .poll(() => commentBodies(api, task.identifier))
      .toEqual([
        `[${target.identifier}](${serverUrl.origin}/tasks/${target.identifier})`,
      ]);
  });
});

test("the description saves after typing stops, and a 412 keeps the text and shows the newer version", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Description", "First draft.");
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  const description = page.getByRole("textbox", { name: "Description" });
  await description.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Mine.");
  await expect
    .poll(
      async () =>
        (await api.request(getTaskRoute, { params: { ref: task.identifier } }))
          .description,
    )
    .toBe("First draft. Mine.");

  const current = await api.request(getTaskRoute, {
    params: { ref: task.identifier },
  });
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    headers: { "if-match": `"${current.version}"` },
    body: { description: "Their rewrite." },
  });
  await page.keyboard.type(" More.");
  const conflict = page
    .getByRole("region", { name: "Description" })
    .getByRole("alert");
  await expect(conflict).toContainText("Their rewrite.");
  await expect(description).toHaveText("First draft. Mine. More.");

  await conflict.getByRole("button", { name: "Keep my version" }).click();
  await expect
    .poll(
      async () =>
        (await api.request(getTaskRoute, { params: { ref: task.identifier } }))
          .description,
    )
    .toBe("First draft. Mine. More.");
  await expect(conflict).toBeHidden();
});

test("a description edit typed just before leaving the task is saved", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Leave quickly", "Start.");
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Then leave.");
  await page.getByRole("link", { name: "My tasks" }).click();
  await expect
    .poll(
      async () =>
        (await api.request(getTaskRoute, { params: { ref: task.identifier } }))
          .description,
    )
    .toBe("Start. Then leave.");
});
