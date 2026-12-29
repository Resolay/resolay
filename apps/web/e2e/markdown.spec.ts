import AxeBuilder from "@axe-core/playwright";
import {
  createCommentRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listProjectsRoute,
  updateTaskRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { shortcuts } from "../src/markdown/shortcuts.ts";
import { signedInApi, stopFollowingChanges } from "./api.ts";
import { confirmConversion } from "./input-method.ts";
import { admin, serverUrl } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";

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

test.describe("without the service worker", () => {
  test.use({ serviceWorkers: "block" });

  test("one formatted text notice retries all comments", async ({ page }) => {
    const api = await signedInApi(admin);
    const task = await newTask(api, "Formatted comments");
    const words = ["First", "Second", "Third"];
    for (const word of words) {
      await api.request(createCommentRoute, {
        params: { ref: task.identifier },
        body: { body: `**${word}** comment` },
      });
    }
    const view = "**/assets/markdown-view-*.js";
    await page.route(view, (route) => route.abort(), { times: 1 });
    await openSignedIn(page, api, `/tasks/${task.identifier}`);
    const retry = page.getByRole("button", {
      name: "Try again loading formatted text",
    });
    for (const word of words)
      await expect(
        page.getByText(`**${word}** comment`, { exact: true }),
      ).toBeVisible();
    await expect(
      page.getByRole("status").filter({
        hasText: "Could not load formatted text.",
      }),
    ).toHaveCount(1);
    await expect(retry).toHaveCount(1);
    await expect(
      page
        .getByRole("article")
        .filter({ hasText: "**First** comment" })
        .getByRole("button", {
          name: "Try again loading formatted text",
        }),
    ).toBeVisible();
    await retry.click();
    for (const word of words)
      await expect(
        page.locator("strong").filter({ hasText: word }),
      ).toBeVisible();
    await expect(retry).toHaveCount(0);
  });

  test("a saved comment leaves the editor ready while its timeline refreshes", async ({
    page,
  }) => {
    const api = await signedInApi(admin);
    const task = await newTask(api, "Comment again");
    await stopFollowingChanges(page);
    await openSignedIn(page, api, `/tasks/${task.identifier}`);
    await expect(page.getByLabel("Comment", { exact: true })).toBeVisible();
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      `**/api/v1/tasks/${task.identifier}/timeline`,
      async (route) => {
        const response = await fetchFromItsOwnAddress(route, page.context());
        reading.resolve();
        await release.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    try {
      await sendComment(page, api, task.identifier, "**First**");
      await reading.promise;
      await sendComment(page, api, task.identifier, "*Second*");
    } finally {
      release.resolve();
    }
    expect(await commentBodies(api, task.identifier)).toEqual([
      "**First**",
      "*Second*",
    ]);
  });
});

test("each Markdown shortcut typed in a comment saves its documented Markdown", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const api = await signedInApi(admin);
  const task = await newTask(api, "Shortcuts");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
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
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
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
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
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
  const timeline = page.getByRole("region", { name: "Activity" });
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
    await openSignedIn(page, api, `/tasks/${task.identifier}`);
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
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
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
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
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

const keyboardShortcuts: [string, string][] = [
  ["ControlOrMeta+B", "**text**"],
  ["ControlOrMeta+I", "*text*"],
  ["ControlOrMeta+Shift+X", "~~text~~"],
  ["ControlOrMeta+E", "`text`"],
  ["ControlOrMeta+Shift+8", "- text"],
  ["ControlOrMeta+Shift+9", "1. text"],
  ["ControlOrMeta+Shift+7", "- [ ] text"],
  ["ControlOrMeta+Shift+Backslash", "```\ntext\n```"],
];

async function descriptionOf(api: Client, identifier: string) {
  return (await api.request(getTaskRoute, { params: { ref: identifier } }))
    .description;
}

test("keyboard shortcuts in a comment save their documented Markdown", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const api = await signedInApi(admin);
  const task = await newTask(api, "Comment shortcuts");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Comment" });
  for (const [key, expected] of keyboardShortcuts) {
    await field.click();
    await page.keyboard.type("text");
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press(key);
    await expect(
      page.getByRole("button", { name: "Comment", exact: true }),
    ).toBeEnabled();
    const count = (await commentBodies(api, task.identifier)).length;
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect
      .poll(() => commentBodies(api, task.identifier))
      .toHaveLength(count + 1);
    expect((await commentBodies(api, task.identifier)).at(-1)).toBe(expected);
    await expect(field).toHaveText("");
  }
  await field.click();
  await page.keyboard.type("text");
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("ControlOrMeta+B");
  await expect(field.locator("strong")).toHaveText("text");
  await page.keyboard.press("ControlOrMeta+Z");
  await expect(field.locator("strong")).toHaveCount(0);
  await expect(field).toHaveText("text");
  await page.keyboard.press("ControlOrMeta+Shift+Z");
  await expect(field.locator("strong")).toHaveText("text");
  const redoCount = (await commentBodies(api, task.identifier)).length;
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect
    .poll(() => commentBodies(api, task.identifier))
    .toHaveLength(redoCount + 1);
  expect((await commentBodies(api, task.identifier)).at(-1)).toBe("**text**");
  await field.click();
  await page.keyboard.type("text");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Shift+Enter");
  await expect(field.locator("br")).toHaveCount(1);
  const breakCount = (await commentBodies(api, task.identifier)).length;
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect
    .poll(() => commentBodies(api, task.identifier))
    .toHaveLength(breakCount + 1);
  expect((await commentBodies(api, task.identifier)).at(-1)).toBe("tex\\\nt");
});

test("the selection toolbar applies marks and the link editor validates and edits links", async ({
  page,
}) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(10_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const api = await signedInApi(admin);
  const task = await newTask(api, "Selection toolbar");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Description" });
  const toolbar = page.getByRole("toolbar", { name: "Formatting" });
  for (const [button, expected] of [
    ["Bold", "**text**"],
    ["Italic", "*text*"],
    ["Strikethrough", "~~text~~"],
    ["Code", "`text`"],
  ] as const) {
    await field.click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("text");
    await page.keyboard.press("ControlOrMeta+A");
    await expect(toolbar).toBeVisible();
    if (button === "Bold") {
      await page.keyboard.press("Tab");
      await expect(toolbar.getByRole("button", { name: "Bold" })).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(
        toolbar.getByRole("button", { name: "Italic" }),
      ).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("Enter");
    } else {
      await toolbar.getByRole("button", { name: button }).click();
    }
    await expect.poll(() => descriptionOf(api, task.identifier)).toBe(expected);
  }
  await field.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("text");
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("ControlOrMeta+K");
  const link = page.getByLabel("Link", { exact: true });
  await link.fill("javascript:alert(1)");
  await link.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Enter a valid link");
  await link.fill("example.test");
  await link.press("Enter");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("[text](https://example.test)");
  await page.keyboard.press("ControlOrMeta+K");
  await expect(link).toHaveValue("https://example.test");
  await link.fill("https://example.test/changed");
  await link.press("Enter");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("[text](https://example.test/changed)");
  await page.keyboard.press("ControlOrMeta+K");
  await link.press("Escape");
  await expect(field).toBeFocused();
  await page.keyboard.press("ControlOrMeta+K");
  await page.getByRole("button", { name: "Remove link" }).click();
  await expect.poll(() => descriptionOf(api, task.identifier)).toBe("text");
  await toolbar.getByRole("button", { name: "Link" }).click();
  await link.fill("https://example.test");
  await link.press("Enter");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("[text](https://example.test)");
  await page.keyboard.press("ControlOrMeta+K");
  await link.fill("");
  await link.press("Enter");
  await expect.poll(() => descriptionOf(api, task.identifier)).toBe("text");
});

test("description checklist, code block, and quote respond to Enter shortcuts while a comment sends", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(
    api,
    "Enter shortcuts",
    "- [ ] parent\n  - [ ] child",
  );
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Description" });
  await field.getByText("parent").click();
  await page.keyboard.press("ControlOrMeta+Shift+Enter");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("- [x] parent\n  - [x] child");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("- [ ] parent\n  - [x] child");
  await field.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("code");
  await page.keyboard.press("ControlOrMeta+Shift+Backslash");
  await page.keyboard.press("ControlOrMeta+A");
  await expect(page.getByRole("toolbar", { name: "Formatting" })).toBeHidden();
  await page.keyboard.press("ControlOrMeta+K");
  await expect(page.getByLabel("Link", { exact: true })).toBeHidden();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.type("after");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("```\ncode\n```\n\nafter");
  await field.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type("> quote");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("after");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("> quote\n\nafter");
  await sendComment(page, api, task.identifier, "[] item");
  await expect
    .poll(() => commentBodies(api, task.identifier))
    .toEqual(["- [ ] item"]);
});

test("a mention chosen between backticks is saved as code", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Mention in code");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Comment" });
  await field.click();
  await page.keyboard.type("`ask @ad");
  await page.getByRole("option", { name: "Ada Admin @ada" }).click();
  await expect(field.locator("[data-mention]")).toHaveCount(1);
  await page.keyboard.type("now` please");
  await expect(field.locator("code")).toHaveText("ask @ada now");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect
    .poll(() => commentBodies(api, task.identifier))
    .toEqual(["`ask @ada now` please"]);
});

test("the Enter that confirms a conversion applies no link", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Conversion");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Comment" });
  await field.click();
  await page.keyboard.type("draft");
  await field.press("ControlOrMeta+A");
  await field.press("ControlOrMeta+K");
  const link = page.getByLabel("Link", { exact: true });
  await link.fill("example.test");
  await confirmConversion(link);
  await expect(link).toBeFocused();
  await link.press("Enter");
  await expect(field.locator("a")).toHaveText("draft");
});

test("the suggestions of a comment at the lower edge open above the text and move with it when the page scrolls", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(
    api,
    "Suggestions at the edge",
    "Line.\n\n".repeat(30),
  );
  await page.setViewportSize({ width: 390, height: 600 });
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const comment = page.getByRole("textbox", { name: "Comment" });
  await comment.click();
  await comment.evaluate((element) => element.scrollIntoView({ block: "end" }));
  await page.keyboard.type("/");
  const commands = page.getByRole("listbox", { name: "Commands" });
  await expect(commands).toBeInViewport({ ratio: 1 });
  const distance = async () => {
    const [list, field] = await boxesOf(commands, comment);
    if (list === null || field === null) throw new Error("Nothing is laid out");
    return field.y - (list.y + list.height);
  };
  const before = await distance();
  expect(before).toBeGreaterThan(-20);
  const scrolled = await page.evaluate(() => {
    const from = window.scrollY;
    window.scrollBy(0, -40);
    return from - window.scrollY;
  });
  expect(scrolled).toBe(40);
  await expect.poll(distance).toBeCloseTo(before, 0);
});

test("link entry in a comment keeps the draft without submitting it", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Comment link draft");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Comment" });
  await field.fill("draft");
  await field.press("ControlOrMeta+A");
  await field.press("ControlOrMeta+K");
  const input = page.getByLabel("Link", { exact: true });
  await input.fill("javascript:alert(1)");
  await input.press("Enter");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("alert")).toBeVisible();
  expect(await input.getAttribute("aria-describedby")).toBe(
    await page.getByRole("alert").getAttribute("id"),
  );
  await input.fill("example.test");
  await input.press("Enter");
  await expect(field.locator("a")).toHaveAttribute(
    "href",
    "https://example.test",
  );
  expect(await commentBodies(api, task.identifier)).toEqual([]);
});

test("toolbar keyboard navigation and placement follow selected text in lists and tables", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 700 });
  const api = await signedInApi(admin);
  const task = await newTask(
    api,
    "Toolbar navigation",
    `${Array.from({ length: 25 }, (_, i) => `Paragraph ${i}`).join("\n\n")}\n\n- list text\n\n| heading |\n| --- |\n| cell text |\n\n${Array.from({ length: 25 }, (_, i) => `Ending ${i}`).join("\n\n")}`,
  );
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const editor = page.getByRole("textbox", { name: "Description" });
  const toolbar = page.getByRole("toolbar", { name: "Formatting" });
  for (const text of ["list text", "cell text"]) {
    const target = editor.getByText(text, { exact: true });
    await target.scrollIntoViewIfNeeded();
    await target.click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await expect(toolbar).toBeVisible();
    const box = await toolbar.boundingBox();
    if (box === null) throw new Error("Toolbar has no bounding box");
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y + box.height).toBeLessThanOrEqual(700);
    await page.keyboard.press("Alt+F10");
    await expect(toolbar.getByRole("button", { name: "Bold" })).toBeFocused();
    await page.keyboard.press("End");
    await expect(toolbar.getByRole("button", { name: "Link" })).toBeFocused();
    await page.keyboard.press("Home");
    await expect(toolbar.getByRole("button", { name: "Bold" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(editor).toBeFocused();
  }
});

test("replacing a conflicting description closes the link editor", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Replace description", "Original");
  await stopFollowingChanges(page);
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const editor = page.getByRole("textbox", { name: "Description" });
  await expect(editor).toHaveText("Original");
  const current = await api.request(getTaskRoute, {
    params: { ref: task.identifier },
  });
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    headers: { "if-match": `"${current.version}"` },
    body: { description: "Newer" },
  });
  await editor.click();
  await editor.press("End");
  await page.keyboard.type(" draft");
  const conflict = page
    .getByRole("region", { name: "Description" })
    .getByRole("alert");
  await expect(conflict).toContainText("Newer");
  await editor.press("ControlOrMeta+A");
  await editor.press("ControlOrMeta+K");
  const link = page.getByLabel("Link", { exact: true });
  await expect(link).toBeVisible();
  await conflict.getByRole("button", { name: "Use the newer version" }).click();
  await expect(link).toBeHidden();
  await expect(editor).toHaveText("Newer");
  await expect(editor.locator("a")).toHaveCount(0);
});

test("editing a relative link keeps its destination and title", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(
    api,
    "Relative link",
    '[task](/tasks/ENG-12 "Title")',
  );
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Description" });
  await field.click();
  await field.press("ControlOrMeta+A");
  await field.press("ControlOrMeta+K");
  const input = page.getByLabel("Link", { exact: true });
  await expect(input).toHaveValue("/tasks/ENG-12");
  await input.press("Enter");
  await expect(input).toBeHidden();
  await expect(field).toBeFocused();
  await field.press("End");
  await page.keyboard.type("!");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe('[task](/tasks/ENG-12 "Title")!');
  await field.press("Backspace");
  await field.press("ControlOrMeta+A");
  await field.press("ControlOrMeta+K");
  await input.fill("/tasks/ENG-13");
  await input.press("Enter");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe('[task](/tasks/ENG-13 "Title")');
});

test("a document transaction closes an open link editor before it can apply", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const api = await signedInApi(admin);
  const task = await newTask(api, "Changed selection", "original text");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Description" });
  await field.click();
  await field.press("ControlOrMeta+A");
  await field.press("ControlOrMeta+K");
  const input = page.getByLabel("Link", { exact: true });
  await expect(input).toBeVisible();
  await field.evaluate((element) => {
    element.textContent = "replacement";
  });
  await expect(input).toBeHidden();
  await expect(field).toHaveText("replacement");
  await expect(field.locator("a")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("URL text remains linked and another editor owns Escape", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Link focus", "<https://example.test>");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const description = page.getByRole("textbox", { name: "Description" });
  const comment = page.getByRole("textbox", { name: "Comment" });
  const input = page.getByLabel("Link", { exact: true });
  await description.click();
  await description.press("ControlOrMeta+A");
  await description.press("ControlOrMeta+K");
  await expect(page.getByRole("button", { name: "Remove link" })).toHaveCount(
    0,
  );
  await input.fill("");
  await input.press("Enter");
  await expect(page.getByRole("alert")).toContainText(
    "Text that is a web address always stays a link.",
  );
  await input.fill("https://other.test");
  await input.press("Enter");
  await expect(description.locator("a")).toHaveAttribute(
    "href",
    "https://other.test",
  );
  await description.press("ControlOrMeta+K");
  await expect(input).toBeVisible();
  await comment.fill("comment text");
  await comment.press("ControlOrMeta+A");
  await comment.press("ControlOrMeta+K");
  await expect(input).toHaveCount(1);
  await input.press("Escape");
  await expect(input).toBeHidden();
  await expect(comment).toBeFocused();
});

test("Enter on Remove link removes the selected link", async ({ page }) => {
  const api = await signedInApi(admin);
  const task = await newTask(
    api,
    "Remove link keyboard",
    "[label](https://example.test)",
  );
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Description" });
  await field.click();
  await field.press("ControlOrMeta+A");
  await field.press("ControlOrMeta+K");
  await page.getByLabel("Link", { exact: true }).press("Tab");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Remove link" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => descriptionOf(api, task.identifier)).toBe("label");
});

test("a destination refused after encoding leaves the link editor open", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Refused destination", "label");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Description" });
  await field.click();
  await field.press("ControlOrMeta+A");
  await field.press("ControlOrMeta+K");
  const input = page.getByLabel("Link", { exact: true });
  for (const destination of [
    "https://example.test\\folder",
    "https://example.test\\other",
  ]) {
    await input.fill(destination);
    await input.press("Enter");
    await expect(page.getByRole("alert")).toContainText("Enter a valid link");
    await expect(input).toBeVisible();
    await expect(field.locator("a")).toHaveCount(0);
  }
});

test("Control or Command K opens links from the focused formatting toolbar", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Toolbar link shortcut", "selected text");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Description" });
  await field.click();
  await field.press("ControlOrMeta+A");
  await field.press("Alt+F10");
  await expect(page.getByRole("button", { name: "Bold" })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+K");
  const input = page.getByLabel("Link", { exact: true });
  await expect(input).toBeFocused();
  await input.fill("https://example.test");
  await input.press("Enter");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("[selected text](https://example.test)");
});

test("Enter on Link in the formatting toolbar opens the link field", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(api, "Toolbar link button", "selected text");
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const field = page.getByRole("textbox", { name: "Description" });
  await field.click();
  await field.press("ControlOrMeta+A");
  await field.press("Alt+F10");
  await page.keyboard.press("End");
  await expect(
    page.getByRole("button", { name: "Link", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  const input = page.getByLabel("Link", { exact: true });
  await expect(input).toBeFocused();
  await input.fill("https://example.test");
  await input.press("Enter");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("[selected text](https://example.test)");
});

test("a task number in a comment opens that task without changing saved text or fetching early", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const target = await newTask(api, "Linked target task");
  const source = await newTask(api, "Comment source task", target.identifier);
  const typed = `Duplicate of ${target.identifier}, not UTF-8.`;
  await openSignedIn(page, api, `/tasks/${source.identifier}`);
  const fetchedTarget: string[] = [];
  const track = (request: { url: () => string }) => {
    if (request.url().includes(`/api/v1/tasks/${target.identifier}`)) {
      fetchedTarget.push(request.url());
    }
  };
  page.on("request", track);
  await sendComment(page, api, source.identifier, typed);
  const article = page.getByRole("article").filter({ hasText: typed });
  const link = article.getByRole("link", {
    name: target.identifier,
    exact: true,
  });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", `/tasks/${target.identifier}`);
  await expect(article.getByRole("link", { name: "UTF-8" })).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "Description" }).locator("a"),
  ).toHaveCount(0);
  expect(fetchedTarget).toEqual([]);
  expect(await commentBodies(api, source.identifier)).toEqual([typed]);
  page.off("request", track);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${target.identifier}$`));
  await expect(page.getByRole("heading", { name: target.title })).toBeVisible();
});

const wcagAa = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

test("table options adds a column, deletes a row with undo, deletes the table, and stays off rendered comments", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const initial = "| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |";
  const task = await newTask(api, "Table options", initial);
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "| C1 | C2 |\n| --- | --- |\n| v1 | v2 |" },
  });
  await openSignedIn(page, api, `/tasks/${task.identifier}`);

  const options = page.getByRole("button", { name: "Table options" });
  await page.getByRole("article").getByText("v1", { exact: true }).click();
  await expect(options).toHaveCount(0);

  const description = page.getByRole("textbox", { name: "Description" });
  await description.getByText("2", { exact: true }).click();
  await expect(options).toBeVisible();
  await options.click();
  await page.getByRole("menuitem", { name: "Add column after" }).click();
  await expect(description).toBeFocused();
  await page.keyboard.type("X");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("| A | B |  |\n| --- | --- | --- |\n| 1 | 2 | X |\n| 3 | 4 |  |");

  await description.getByText("3", { exact: true }).click();
  await options.click();
  await page.getByRole("menuitem", { name: "Delete row" }).click();
  await expect(description).toBeFocused();
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("| A | B |  |\n| --- | --- | --- |\n| 1 | 2 | X |");

  await page.keyboard.press("ControlOrMeta+Z");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("| A | B |  |\n| --- | --- | --- |\n| 1 | 2 | X |\n| 3 | 4 |  |");

  await options.click();
  await page.getByRole("menuitem", { name: "Delete table" }).click();
  await expect(description).toBeFocused();
  await expect(options).toHaveCount(0);
  await expect.poll(() => descriptionOf(api, task.identifier)).toBe("");
});

test("table options menu works by keyboard alone and passes accessibility checks", async ({
  page,
}) => {
  const api = await signedInApi(admin);
  const task = await newTask(
    api,
    "Table keyboard",
    "| H1 | H2 |\n| --- | --- |\n| R1 | R2 |",
  );
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const description = page.getByRole("textbox", { name: "Description" });
  const options = page.getByRole("button", { name: "Table options" });

  await description.getByText("H1", { exact: true }).click();
  await page.keyboard.press("Alt+F10");
  await expect(options).toBeFocused();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Table options" });
  await expect(menu).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: "Add row above" }),
  ).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "Delete row" })).toHaveCount(
    0,
  );

  const { violations } = await new AxeBuilder({ page })
    .include('[role="menu"]')
    .setLegacyMode()
    .withTags(wcagAa)
    .options({ resultTypes: ["violations"] })
    .analyze();
  expect(violations).toEqual([]);

  await page.keyboard.press("Enter");
  await expect(description).toBeFocused();
  await page.keyboard.type("New");
  await expect
    .poll(() => descriptionOf(api, task.identifier))
    .toBe("| H1 | H2 |\n| --- | --- |\n| New |  |\n| R1 | R2 |");

  await page.keyboard.press("Alt+F10");
  await expect(options).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(description).toBeFocused();
});

test.describe("table options with touch at 390px", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("wide table scrolls inside itself and the menu stays reachable without page overflow", async ({
    page,
  }) => {
    const api = await signedInApi(admin);
    const cols = Array.from({ length: 8 }, (_, i) => `Column${i + 1}`);
    const wide = [
      `| ${cols.join(" | ")} |`,
      `| ${cols.map(() => "---").join(" | ")} |`,
      `| ${cols.map((_, i) => `Cell${i + 1}`).join(" | ")} |`,
    ].join("\n");
    const task = await newTask(api, "Wide table touch", wide);
    await openSignedIn(page, api, `/tasks/${task.identifier}`);

    const description = page.getByRole("textbox", { name: "Description" });
    const table = description.locator("table");
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
    const tableScrolls = await table.evaluate(
      (el) => el.scrollWidth > el.clientWidth,
    );
    expect(tableScrolls).toBe(true);

    await description.getByText("Cell1", { exact: true }).tap();
    const options = page.getByRole("button", { name: "Table options" });
    await expect(options).toBeVisible();
    const buttonBox = await options.boundingBox();
    if (!buttonBox) throw new Error("Table options button has no bounding box");
    expect(buttonBox.x).toBeGreaterThanOrEqual(0);
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(390);

    await options.tap();
    const menu = page.getByRole("menu", { name: "Table options" });
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    if (!menuBox) throw new Error("Table options menu has no bounding box");
    expect(menuBox.x).toBeGreaterThanOrEqual(0);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(390);
    expect(menuBox.y).toBeGreaterThanOrEqual(0);
    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(844);

    const overflowWithMenu = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(overflowWithMenu).toBe(false);

    await menu.getByRole("menuitem", { name: "Add column after" }).tap();
    await expect(description.locator("tr").first().locator("th")).toHaveCount(
      9,
    );
  });
});
