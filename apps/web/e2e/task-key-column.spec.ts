import { randomBytes, randomInt } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

async function shortProject(api: Client) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const key = String.fromCharCode(65 + randomInt(26)) + randomInt(10);
    try {
      return await api.request(createProjectRoute, {
        body: { key, name: `Short ${key}` },
      });
    } catch (error) {
      if (attempt === 99) throw error;
    }
  }
  throw new Error("Could not create short project");
}

async function checkRows(page: Page, identifiers: string[], compact: boolean) {
  const rows = page
    .getByRole("main")
    .getByRole("listitem")
    .filter({ has: page.locator("[data-row]") });
  await expect(rows).toHaveCount(identifiers.length);
  await expect(async () => {
    const measurements = await rows.evaluateAll((elements) =>
      elements.map((row) => {
        const link = row.querySelector<HTMLAnchorElement>("[data-row]");
        const ids = link?.getAttribute("aria-labelledby")?.split(" ") ?? [];
        const identifier = document.getElementById(ids[0] ?? "");
        const title = document.getElementById(ids[1] ?? "");
        const status = row.querySelector<HTMLElement>(
          'button[aria-label^="Status:"]',
        );
        if (!identifier || !title || !status) return null;
        const range = document.createRange();
        range.selectNodeContents(identifier);
        const rect = identifier.getBoundingClientRect();
        const statusRect = status.getBoundingClientRect();
        return {
          text: identifier.textContent,
          lines: range.getClientRects().length,
          fits: identifier.scrollWidth <= identifier.clientWidth,
          gap: statusRect.left - rect.right,
          textGap: statusRect.left - range.getBoundingClientRect().right,
          statusX: statusRect.left,
          titleX: title.getBoundingClientRect().left,
          rowHeight: row.getBoundingClientRect().height,
        };
      }),
    );
    expect(measurements).not.toContain(null);
    const items = measurements.filter((item) => item !== null);
    const first = items[0];
    if (!first) throw new Error("No task rows");
    expect(items.map((item) => item.text).sort()).toEqual(
      [...identifiers].sort(),
    );
    for (const item of items) {
      expect(item.lines).toBe(1);
      expect(item.fits).toBe(true);
      expect(item.gap).toBeGreaterThanOrEqual(0);
      expect(Math.abs(item.statusX - first.statusX)).toBeLessThanOrEqual(0.5);
      if (page.viewportSize()?.width === 1280) {
        expect(Math.abs(item.titleX - first.titleX)).toBeLessThanOrEqual(0.5);
        expect(item.rowHeight).toBe(40);
      }
      if (compact) expect(item.textGap).toBeLessThanOrEqual(10);
    }
  }).toPass();
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    )
    .toBe(true);
  await expect
    .poll(() =>
      rows.evaluateAll((elements) =>
        elements.every((row) => {
          const list = row.closest("ul");
          return list !== null && list.scrollWidth <= list.clientWidth;
        }),
      ),
    )
    .toBe(true);
}

test("identifier columns fit the widest task across groups and stay compact for short keys", async ({
  page,
}) => {
  const { api } = await workspace();
  const short = await shortProject(api);
  const key = `Q${randomBytes(5).toString("hex").toUpperCase().slice(0, 9)}`;
  const long = await api.request(createProjectRoute, {
    body: { key, name: `Long ${key}` },
  });
  const reader = await newReader(api, short);
  await api.request(setProjectMemberRoute, {
    params: { key: long.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: long.key },
  });
  const started = statuses.find((status) => status.type === "started");
  if (!started) throw new Error("Missing started status");
  const { task: shortTask } = await api.request(createTaskRoute, {
    body: {
      projectId: short.id,
      title: "Short task",
      assigneeId: reader.user.id,
    },
  });
  let longIdentifier = "";
  for (let i = 0; i < 10; i++) {
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: long.id,
        title: `Long task ${i}`,
        ...(i === 9
          ? { assigneeId: reader.user.id, statusId: started.id }
          : {}),
      },
    });
    longIdentifier = task.identifier;
  }
  await signIn(page, reader.credentials);
  await expect(page.getByRole("link", { name: longIdentifier })).toBeVisible();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await checkRows(page, [shortTask.identifier, longIdentifier], false);
  }
  await page.goto(`/projects/${short.key}`);
  await expect(
    page.getByRole("link", { name: shortTask.identifier }),
  ).toBeVisible();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await checkRows(page, [shortTask.identifier], true);
  }
  await page.goto(`/projects/${long.key}?view=board`);
  const card = page
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: longIdentifier }) });
  await expect(card).toBeVisible();
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const id = element.querySelector("[id]");
        if (!(id instanceof HTMLElement)) return false;
        const range = document.createRange();
        range.selectNodeContents(id);
        return (
          range.getClientRects().length === 1 &&
          id.scrollWidth <= id.clientWidth
        );
      }),
    )
    .toBe(true);
});
