import {
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listStatusesRoute,
  type UpdateTask,
  updateTaskRoute,
} from "@resolay/schema";
import { details, readAcmeWebFromGitHub } from "./github-details.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const address = "https://github.com/acme/web/pull/128";
const sizes = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

async function taskWith(pullRequests: UpdateTask["pullRequests"] = []) {
  const { api } = await workspace();
  const key = `P${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Printing ${key}` },
  });
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Print the ${key}`, pullRequests },
  });
  const linked = async () =>
    (
      await api.request(getTaskRoute, {
        params: { ref: task.identifier },
        query: { include: "pullRequests" },
      })
    ).pullRequests?.map(({ url, title }) => ({ url, title }));
  return { api, project, reader, task, linked };
}

function parts(page: Page) {
  const section = page.getByRole("region", { name: "Pull requests" });
  const dialog = page.getByRole("dialog");
  return {
    toggle: page.getByRole("button", { name: "Pull requests", exact: true }),
    section,
    links: section.getByRole("link"),
    actions: section.getByRole("button", {
      name: "Actions for acme/web#128",
    }),
    add: section.getByRole("button", { name: "Link pull request…" }),
    dialog,
    address: dialog.getByRole("textbox", { name: "Address" }),
    title: dialog.getByRole("textbox", { name: "Title" }),
  };
}

for (const viewport of sizes) {
  test(`at ${viewport.width} pixels a pasted address becomes a link that opens in a new tab without an opener, takes a new title, and is removed`, async ({
    page,
    context,
  }) => {
    const { reader, task, linked } = await taskWith();
    await context.route("https://github.com/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<h1>On GitHub</h1>" }),
    );
    await page.setViewportSize(viewport);
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);
    const shown = parts(page);
    if (viewport.width < 1024) await shown.toggle.click();
    await expect(shown.section).toContainText("No linked pull requests.");

    await shown.add.click();
    await shown.address.fill(` ${address}/files?w=1 `);
    await shown.dialog.getByRole("button", { name: "Link" }).click();
    await expect(shown.dialog).toHaveCount(0);
    await expect(shown.links).toHaveText("acme/web#128");
    await expect(shown.links).toHaveAttribute("rel", "noopener noreferrer");
    expect(await linked()).toEqual([{ url: address, title: null }]);

    const popup = context.waitForEvent("page");
    await shown.links.click();
    const opened = await popup;
    await expect(
      opened.getByRole("heading", { name: "On GitHub" }),
    ).toBeVisible();
    expect(opened.url()).toBe(address);
    expect(await opened.evaluate("window.opener")).toBeNull();
    await opened.close();

    const title = `Print${"WithoutAnyBreak".repeat(8)}`;
    await shown.actions.click();
    await page.getByRole("menuitem", { name: "Edit title…" }).click();
    await shown.title.fill(title);
    await shown.dialog.getByRole("button", { name: "Save" }).click();
    await expect(shown.dialog).toHaveCount(0);
    await expect(shown.links).toHaveAccessibleName(`acme/web#128 ${title}`);
    await expectNoHorizontalScroll(page);
    expect(await linked()).toEqual([{ url: address, title }]);

    await shown.actions.click();
    await page.getByRole("menuitem", { name: "Remove link" }).click();
    await expect(shown.section).toContainText("No linked pull requests.");
    expect(await linked()).toEqual([]);
  });

  test(`at ${viewport.width} pixels the keyboard alone links, retitles and removes a pull request, and focus returns to the control that was used`, async ({
    page,
  }) => {
    const { reader, task, linked } = await taskWith();
    await page.setViewportSize(viewport);
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);
    const shown = parts(page);
    await expect(
      page.getByRole("heading", { name: task.title, level: 1 }),
    ).toBeVisible();

    await page.keyboard.press("Control+k");
    await page
      .getByRole("dialog", { name: "Command menu" })
      .getByRole("combobox")
      .pressSequentially("link pull");
    await expect(page.getByRole("option", { selected: true })).toHaveText(
      "Link pull request…",
    );
    await page.keyboard.press("Enter");
    await expect(shown.address).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(shown.add).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(shown.address).toBeFocused();
    await page.keyboard.insertText(address);
    await page.keyboard.press("Tab");
    await expect(shown.title).toBeFocused();
    await page.keyboard.type("Print faster");
    await page.keyboard.press("Enter");
    await expect(shown.dialog).toHaveCount(0);
    await expect(shown.links).toHaveAccessibleName("acme/web#128 Print faster");
    await expect(shown.add).toBeFocused();

    await page.keyboard.press("Shift+Tab");
    await expect(shown.actions).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(shown.links).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("menuitem", { name: "Edit title…" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(shown.title).toBeFocused();
    await expect(shown.title).toHaveValue("Print faster");
    await page.keyboard.press("Control+a");
    await page.keyboard.type("Print quietly");
    await page.keyboard.press("Enter");
    await expect(shown.dialog).toHaveCount(0);
    await expect(shown.actions).toBeFocused();
    expect(await linked()).toEqual([{ url: address, title: "Print quietly" }]);

    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");
    await expect(
      page.getByRole("menuitem", { name: "Remove link" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(shown.links).toHaveCount(0);
    await expect(shown.add).toBeFocused();
    expect(await linked()).toEqual([]);
  });
}

test("a refused address says what is accepted, keeps what was typed and links once it is corrected", async ({
  page,
}) => {
  const { reader, task, linked } = await taskWith();
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const shown = parts(page);
  await shown.add.click();
  await shown.title.fill("Print faster");
  for (const refused of [
    "acme/web#128",
    "https://example.test/acme/web/pull/128",
  ]) {
    await shown.address.fill(refused);
    const answer = page.waitForResponse(
      (response) => response.request().method() === "PATCH",
    );
    await page.keyboard.press("Enter");
    expect((await answer).status()).toBe(400);
    await expect(shown.address).toHaveAccessibleDescription(
      `Use the full address of a GitHub pull request, such as ${address}.`,
    );
    await expect(shown.address).toHaveValue(refused);
    await expect(shown.dialog.getByRole("alert")).toHaveCount(0);
  }
  expect(await linked()).toEqual([]);
  await shown.address.fill(address);
  await page.keyboard.press("Enter");
  await expect(shown.links).toHaveAccessibleName("acme/web#128 Print faster");
});

test("a link that does not fit is refused in the dialog, and nothing is linked", async ({
  page,
}) => {
  const { reader, task, linked } = await taskWith(
    Array.from({ length: 20 }, (_, index) => ({
      url: `https://github.com/acme/web/pull/${index + 1}`,
    })),
  );
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const shown = parts(page);
  await expect(shown.links).toHaveCount(20);
  await shown.add.click();
  await shown.address.fill(address);
  await page.keyboard.press("Enter");
  await expect(shown.dialog.getByRole("alert")).toHaveText(
    "A task links at most 20 pull requests",
  );
  await page.keyboard.press("Escape");
  await expect(shown.add).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await linked()).toHaveLength(20);
});

test("at 390 pixels the title of a pull request with the longest name is edited in a dialog that does not scroll sideways", async ({
  page,
}) => {
  const repository = `${"o".repeat(39)}/${"r".repeat(100)}`;
  const { reader, task } = await taskWith([
    { url: `https://github.com/${repository}/pull/999999999` },
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const shown = parts(page);
  await shown.toggle.click();
  await shown.section.getByRole("button", { name: /^Actions for/ }).click();
  await page.getByRole("menuitem", { name: "Edit title…" }).click();
  await expect(shown.dialog.getByText(`${repository}#999999999`)).toBeVisible();
  expect(
    await shown.dialog.evaluate(
      (dialog) => dialog.scrollWidth - dialog.clientWidth,
    ),
  ).toBe(0);
});

test("a link that somebody else removes while its title is edited stays removed, the dialog says so, and focus moves to Link pull request", async ({
  page,
}) => {
  const { api, reader, task, linked } = await taskWith([{ url: address }]);
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const shown = parts(page);
  await shown.actions.click();
  await page.getByRole("menuitem", { name: "Edit title…" }).click();
  await shown.title.fill("Print faster");
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { removePullRequests: [address] },
  });
  const answers: number[] = [];
  page.on("response", (response) => {
    if (response.request().method() === "PATCH")
      answers.push(response.status());
  });
  const save = shown.dialog.getByRole("button", { name: "Save" });
  const removed = shown.dialog.getByRole("alert").filter({
    hasText: "This link was removed, so its title cannot be changed.",
  });
  await save.click();
  await expect(removed).toBeVisible();
  await save.click();
  await expect(removed).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(shown.add).toBeFocused();
  await page.reload();
  await expect(shown.section).toContainText("No linked pull requests.");
  expect(answers).toEqual([412]);
  expect(await linked()).toEqual([]);
});

for (const viewport of sizes) {
  test(`at ${viewport.width} pixels a pull request that the app reads shows its title, state, review and checks beside the typed title, and one that it cannot read shows its address and typed title only`, async ({
    page,
    context,
  }) => {
    const { reader, task } = await taskWith([
      { url: address, title: "Print faster" },
      { url: "https://github.com/elsewhere/tool/pull/3", title: "Fold faster" },
    ]);
    await readAcmeWebFromGitHub(context);
    await page.setViewportSize(viewport);
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);
    const shown = parts(page);
    if (viewport.width < 1024) await shown.toggle.click();
    await expect(shown.links.nth(0)).toHaveAccessibleName(
      `acme/web#128 ${details.title} Open Changes requested Checks passing Print faster`,
    );
    await expect(shown.links.nth(1)).toHaveAccessibleName(
      "elsewhere/tool#3 Fold faster",
    );
    await expectNoHorizontalScroll(page);
  });
}

test("offline, when the task cannot be edited, its links stay and every control for them is gone", async ({
  page,
  context,
}) => {
  const { reader, task } = await taskWith([
    { url: address, title: "Print faster" },
  ]);
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const shown = parts(page);
  await expect(shown.actions).toBeVisible();
  await expect(shown.add).toBeVisible();
  await setWorkerOffline(context, true);
  await expect(shown.section.getByRole("button")).toHaveCount(0);
  await expect(shown.links).toHaveAccessibleName("acme/web#128 Print faster");
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await expect(
    menu.getByRole("option", { name: "Write a comment" }),
  ).toBeVisible();
  await expect(
    menu.getByRole("option", { name: "Change status…" }),
  ).toHaveCount(0);
  await expect(
    menu.getByRole("option", { name: "Link pull request…" }),
  ).toHaveCount(0);
  await setWorkerOffline(context, false);
});

for (const view of ["list", "board"]) {
  test(`the ${view} shows how many pull requests a task links, and nothing for a task without one, and their state once the app reads them`, async ({
    page,
    context,
  }) => {
    const { api, project, reader, task } = await taskWith([{ url: address }]);
    const { data: statuses } = await api.request(listStatusesRoute, {
      params: { key: project.key },
    });
    const status = statuses.find(({ id }) => id === task.statusId)?.name;
    const other = await api.request(createTaskRoute, {
      body: { projectId: project.id, title: "Fold the paper" },
    });
    await signIn(page, reader.credentials);
    await page.goto(`/teams/${project.key}?view=${view}`);
    const row = page.getByRole("link", { name: task.identifier });
    const described = (pulls: string) =>
      new RegExp(
        `^Priority: No priority Status: ${status} ${pulls && `${pulls} `}In this status since [^.]+ Unassigned$`,
      );
    await expect(
      page.getByRole("link", { name: other.task.identifier }),
    ).toHaveAccessibleDescription(described(""));
    await expect(row).toHaveAccessibleDescription(described("1 pull request"));
    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: {
        pullRequests: [{ url: "https://github.com/acme/web/pull/129" }],
      },
    });
    await page.reload();
    await expect(row).toHaveAccessibleDescription(described("2 pull requests"));
    await readAcmeWebFromGitHub(context);
    await page.reload();
    await expect(row).toHaveAccessibleDescription(
      described("2 pull requests, open"),
    );
  });
}

test.describe("with the clipboard", () => {
  test.use({ permissions: ["clipboard-read", "clipboard-write"] });

  test("the task menu, the command menu and Ctrl+Shift+. copy the git branch name", async ({
    page,
  }) => {
    const { reader, task } = await taskWith();
    const branch = task.identifier.toLowerCase();
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);
    const copied = page.getByRole("status").filter({ hasText: branch });
    const expectCopied = async () => {
      await expect(copied).toHaveText(`Copied ${branch}`);
      expect(
        await page.evaluate<string>("navigator.clipboard.readText()"),
      ).toBe(branch);
    };
    const start = async () => {
      await page.reload();
      await expect(parts(page).add).toBeVisible();
      await page.evaluate("navigator.clipboard.writeText('before')");
    };

    await start();
    await page.getByRole("button", { name: "Task actions" }).click();
    await page.getByRole("menuitem", { name: "Copy git branch name" }).click();
    await expectCopied();

    await start();
    await page.keyboard.press("Control+k");
    await page.keyboard.type("git branch");
    await page.getByRole("option", { name: "Copy git branch name" }).click();
    await expectCopied();

    await start();
    await page.keyboard.press("Control+Shift+Period");
    await expectCopied();
  });
});

test("a link that the server added says so, and one that a person added does not", async ({
  page,
  context,
}) => {
  const other = "https://github.com/elsewhere/tool/pull/3";
  const { reader, task } = await taskWith([{ url: address }, { url: other }]);
  await context.route(`**/api/v1/tasks/${task.identifier}*`, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const pullRequests = json.pullRequests.map((link: { url: string }) => ({
      ...link,
      automatic: link.url === address,
    }));
    await route.fulfill({ response, json: { ...json, pullRequests } });
  });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const { links } = parts(page);
  await expect(links.filter({ hasText: "acme/web#128" })).toContainText(
    "Added automatically",
  );
  await expect(links.filter({ hasText: "elsewhere/tool#3" })).toHaveText(
    "elsewhere/tool#3 ",
  );
});
