import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  createViewRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, type Request, test } from "./test.ts";

const layout = (page: Page, name: string) =>
  page
    .getByRole("group", { name: "Layout" })
    .getByRole("button", { name, exact: true });
const pressed = (page: Page, name: string) =>
  expect(layout(page, name)).toHaveAttribute("aria-pressed", "true");

test("a phone opens lists and shares ordering with a desktop without saving its layout", async ({
  browser,
  page: desktop,
}) => {
  const { api } = await workspace();
  const key = `P${randomBytes(3).toString("hex").toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: "Workshop" },
  });
  const reader = await newReader(api, team);
  await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Sharpen the chisels", priority: 1 },
  });
  const view = await reader.api.request(createViewRoute, {
    body: {
      teamId: team.id,
      name: "Workshop board",
      shared: true,
      display: { layout: "board" },
    },
  });
  await reader.api.request(createViewPreferencesRoute, {
    body: {
      project: team.key,
      viewType: "allTasks",
      type: "user",
      preferences: { layout: "board" },
    },
  });

  const wide = { width: 1280, height: 844 };
  const narrow = { width: 390, height: 844 };
  const context = await browser.newContext({
    viewport: narrow,
    serviceWorkers: "block",
    colorScheme: "light",
  });
  try {
    const phone = await context.newPage();
    await desktop.setViewportSize(wide);
    await signIn(desktop, reader.credentials);
    await signIn(phone, reader.credentials);
    const path = `/teams/${team.key}`;
    await desktop.goto(`${path}?priority=1`);
    await phone.goto(path);
    await pressed(desktop, "Board");
    await pressed(phone, "List");

    const writes: string[] = [];
    const trackWrite = (request: Request) => {
      if (
        ["POST", "PATCH", "DELETE"].includes(request.method()) &&
        /\/api\/v1\/(view-preferences|views)(\/|$)/.test(
          new URL(request.url()).pathname,
        )
      )
        writes.push(request.url());
    };
    phone.on("request", trackWrite);
    desktop.on("request", trackWrite);
    await layout(phone, "Timeline").click();
    await pressed(phone, "Timeline");
    await layout(phone, "List").click();
    await pressed(phone, "List");
    await phone.getByRole("button", { name: "Display options" }).click();
    const ordering = phone.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes("/view-preferences"),
    );
    await phone
      .getByRole("menuitemradio", { name: "Recently updated" })
      .click();
    expect((await ordering).ok()).toBe(true);
    expect(writes).toHaveLength(1);
    await desktop.reload();
    await pressed(desktop, "Board");
    await desktop.getByRole("button", { name: "Display options" }).click();
    await expect(
      desktop.getByRole("menuitemradio", { name: "Recently updated" }),
    ).toBeChecked();
    await desktop.keyboard.press("Escape");

    await desktop.setViewportSize(narrow);
    await pressed(desktop, "List");
    await desktop.setViewportSize(wide);
    await pressed(desktop, "Board");
    await expect(desktop).toHaveURL(`${path}?priority=1`);

    await phone.goto(`${path}?view=board&priority=1`);
    await pressed(phone, "Board");
    await layout(phone, "List").click();
    await pressed(phone, "List");
    await expect(phone).toHaveURL(`${path}?priority=1`);
    const savedPath = `${path}/views/${view.id}`;
    await phone.goto(savedPath);
    await pressed(phone, "List");
    await layout(phone, "Board").click();
    await pressed(phone, "Board");
    await expect(phone.getByText("Changed, not saved")).toHaveCount(0);
    await phone.getByRole("button", { name: "Display options" }).click();
    await expect(
      phone.getByRole("menuitem", { name: "Save for everyone" }),
    ).toHaveCount(0);
    await phone.reload();
    await pressed(phone, "List");
    const filter = [{ field: "priority", operator: "is", values: ["1"] }];
    const draft = { version: view.version, filter };
    const address = (draft: object) =>
      `${savedPath}?draft=${encodeURIComponent(JSON.stringify(draft))}`;
    await phone.goto(address(draft));
    await pressed(phone, "List");
    const openedDraft = phone.url();
    await phone.setViewportSize(wide);
    await pressed(phone, "Board");
    expect(phone.url()).toBe(openedDraft);
    await phone.setViewportSize(narrow);
    await pressed(phone, "List");
    await phone.goto(address({ ...draft, display: { layout: "board" } }));
    await pressed(phone, "Board");
    await layout(phone, "Timeline").click();
    await pressed(phone, "Timeline");
    expect(
      JSON.parse(new URL(phone.url()).searchParams.get("draft") ?? "null"),
    ).toMatchObject({ ...draft, display: { showTimeline: true } });
    await phone.getByRole("button", { name: "Reset", exact: true }).click();
    await pressed(phone, "List");
    expect(writes).toHaveLength(1);
  } finally {
    await context.close();
  }
});
