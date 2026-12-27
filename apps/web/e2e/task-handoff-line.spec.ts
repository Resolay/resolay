import { join } from "node:path";
import {
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listViewPreferencesRoute,
  meRoute,
  updateCommentRoute,
} from "@resolay/schema";
import { admin, uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

test("the project task list does not offer the hand-off setting", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: "Release project", leadTeamId: project.id },
  });
  const writer = await api.request(meRoute);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      outcomeId: outcome.id,
      title: "Review the release",
      assigneeId: writer.id,
      handoffNote: "Review the checklist.",
    },
  });
  await signIn(page, admin);
  await page.goto(`/project/${outcome.id}`);
  const tasks = page.locator("#project-tasks");
  await expect(
    tasks.getByRole("link", { name: task.identifier }),
  ).toBeVisible();
  await tasks.getByRole("button", { name: "Display" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Last hand-off" }),
  ).toHaveCount(0);
});

test("a team can retain hand-off lines in lists and saved views", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: {
      key: `R${uniqueSuffix().toUpperCase()}`,
      name: "Release team",
      visibility: "private",
    },
  });
  const writer = await newReader(api, team, "Release reviewer");
  const holder = await newReader(api, team, "Release coordinator");
  const note =
    "Review the release checklist and confirm the browser checks before moving this task to Done.";
  const add = (title: string, fields: object = {}) =>
    writer.api.request(createTaskRoute, {
      body: { projectId: team.id, title, ...fields },
    });
  const { task, change } = await add("Review the release", {
    assigneeId: holder.user.id,
    handoffNote: `**${note}**\nAdditional context for the task page.`,
  });
  if (!change?.handoff) throw new Error("Expected a hand-off note");
  const withoutNote = await add("Check the release notes", {
    assigneeId: holder.user.id,
  });
  const withoutRelay = await add("Prepare the next release");
  const view = await holder.api.request(createViewRoute, {
    body: {
      teamId: team.id,
      name: "Release checklist",
      display: { fieldLastHandoff: true },
    },
  });

  const teamPath = `/teams/${team.key}`;
  const linkOf = (identifier: string) =>
    page.getByRole("main").getByRole("link", { name: identifier });
  const link = linkOf(task.identifier);
  const annotation = link.locator("[id$=handoff]");
  const preview = annotation.locator(":scope > [aria-hidden=true]");
  await page.clock.install({ time: Date.now() + 2 * 60 * 60_000 });
  await signIn(page, holder.credentials);
  await page.goto(teamPath);
  await expect(link).toBeVisible();
  await expect(link).not.toHaveAccessibleDescription(/Last hand-off/);
  const selected = page.getByRole("checkbox", {
    name: `Select ${task.identifier}`,
  });
  await selected.focus();
  await page.keyboard.press("Space");
  await expect(selected).toBeChecked();
  const answering = Promise.withResolvers<void>();
  const enriched = (url: URL) =>
    url.pathname === "/api/v1/tasks" &&
    url.searchParams.get("handoffLine") === "true";
  await page.route(enriched, async (route) => {
    await answering.promise;
    await route.fallback();
  });
  const pending = page.waitForRequest((request) =>
    enriched(new URL(request.url())),
  );
  await page.getByRole("button", { name: "Display" }).click();
  const field = page.getByRole("menuitemcheckbox", { name: "Last hand-off" });
  await expect(field).not.toBeChecked();
  await field.click();
  await page.keyboard.press("Escape");
  try {
    const request = await pending;
    await expect(selected).toBeChecked();
    expect(request.headers()["resolay-live-only"]).toBe("true");
  } finally {
    answering.resolve();
  }
  await expect(link).toHaveAccessibleDescription(
    /Status: .*Release coordinator.*Last hand-off by Release reviewer, 2 h ago/,
  );
  await expect(link).toHaveAccessibleDescription(new RegExp(note));
  await expect(annotation).toHaveAttribute(
    "title",
    `Last hand-off by Release reviewer, 2 h ago. ${note}`,
  );
  await expect(preview).toHaveText(`Release reviewer · 2 h ago · ${note}`);
  await expect(linkOf(withoutNote.task.identifier)).toHaveAccessibleDescription(
    /Last hand-off.*No note/,
  );
  await expect(
    linkOf(withoutRelay.task.identifier),
  ).not.toHaveAccessibleDescription(/Last hand-off/);
  await expect(annotation.locator("a, button, [tabindex]")).toHaveCount(0);
  await expect
    .poll(async () => {
      const { data } = await holder.api.request(listViewPreferencesRoute, {
        query: { project: team.key, viewType: "allTasks" },
      });
      return data.find(({ type }) => type === "user")?.preferences;
    })
    .toMatchObject({ fieldLastHandoff: true });

  const captures = process.env.RESOLAY_HANDOFF_CAPTURE_DIR;
  for (const width of [1280, 390, 640]) {
    await resizeApp(page, { width, height: width === 640 ? 400 : 844 });
    await expectNoHorizontalScroll(page);
    await expect(preview).toHaveCSS(
      "-webkit-line-clamp",
      width === 1280 ? "1" : "2",
    );
    const [titleBox, lineBox, holderBox] = await boxesOf(
      link.locator("[id$=title]"),
      annotation,
      ...(width === 390 ? [link.locator("..").locator("[id$=holder]")] : []),
    );
    expect(lineBox?.x).toBe(titleBox?.x);
    expect(lineBox?.y).toBeGreaterThanOrEqual(
      (titleBox?.y ?? Infinity) + (titleBox?.height ?? 0),
    );
    if (width === 390) {
      expect(lineBox?.y).toBeGreaterThanOrEqual(
        (holderBox?.y ?? Infinity) + (holderBox?.height ?? 0),
      );
      const { height, lineHeight } = await preview.evaluate((part) => {
        const parent = part.parentElement;
        if (!parent) throw new Error("The preview has a hand-off line");
        return {
          height: parent.getBoundingClientRect().height,
          lineHeight: Number.parseFloat(getComputedStyle(part).lineHeight),
        };
      });
      expect(height).toBeGreaterThan(lineHeight);
      expect(height).toBeLessThanOrEqual(2 * lineHeight + 1);
    }
    if (captures && width !== 640) {
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({
          path: join(captures, `team-${width}-${colorScheme}.png`),
        });
      }
      await page.emulateMedia({ colorScheme: "light" });
    }
  }

  await page.setViewportSize({ width: 1280, height: 844 });
  const reloadReads: Array<string | null> = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("project") === team.key
    )
      reloadReads.push(url.searchParams.get("handoffLine"));
  });
  await page.reload();
  await expect(link).toHaveAccessibleDescription(new RegExp(note));
  expect(reloadReads.length).toBeGreaterThan(0);
  expect(reloadReads.every((flag) => flag === "true")).toBe(true);
  await link.focus();
  await page.keyboard.press("j");
  await expect(linkOf(withoutNote.task.identifier)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(link).toBeFocused();
  await page.keyboard.press("Space");
  await expect(
    page.getByRole("dialog", { name: `Peek at ${task.identifier}` }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(link).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(link).toHaveCount(0);
  await writer.api.request(updateCommentRoute, {
    params: { id: change.handoff.id },
    body: { body: "The checklist is ready." },
  });
  await page.goBack();
  await expect(link).toHaveAccessibleDescription(/The checklist is ready\./);
  await page.goto(`${teamPath}/views/${view.id}`);
  await expect(link).toHaveAccessibleDescription(/The checklist is ready\./);

  const list = (url: URL) => url.pathname === "/api/v1/tasks";
  await page.route(list, async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.delete("handoffLine");
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  await page.reload();
  await expect(link).toBeVisible();
  await expect(link).not.toHaveAccessibleDescription(/Last hand-off/);
});
