import { randomBytes, randomInt } from "node:crypto";
import {
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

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
          titleTop: title.getBoundingClientRect().top,
          titleWidth: title.getBoundingClientRect().width,
          identifierBottom: rect.bottom,
          rowWidth: row.clientWidth,
          rowScroll: row.scrollWidth,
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
      expect(item.fits, JSON.stringify(item)).toBe(true);
      expect(item.gap).toBeGreaterThanOrEqual(0);
      expect(Math.abs(item.statusX - first.statusX)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(item.titleX - first.titleX)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(item.rowHeight - first.rowHeight)).toBeLessThanOrEqual(
        0.5,
      );
      expect(item.rowScroll).toBeLessThanOrEqual(item.rowWidth);
      if ((page.viewportSize()?.width ?? 0) < 768) {
        expect(item.titleTop).toBeGreaterThanOrEqual(item.identifierBottom);
      } else {
        expect(item.rowHeight).toBe(40);
        expect(item.titleWidth).toBeGreaterThanOrEqual(96);
      }
      if (compact) expect(item.textGap).toBeLessThanOrEqual(10);
    }
  }).toPass({ timeout: 5000 });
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
  const status = await api.request(createStatusRoute, {
    params: { key: long.key },
    body: {
      name: "A very long synthetic status label for this task",
      type: "started",
      color: "#5e6ad2",
    },
  });
  const { task: shortTask } = await api.request(createTaskRoute, {
    body: {
      projectId: short.id,
      title: "Short task with a descriptive title",
      assigneeId: reader.user.id,
    },
  });
  const { task: blocker } = await api.request(createTaskRoute, {
    body: { projectId: long.id, title: "Synthetic blocker" },
  });
  const { task: longTask } = await api.request(createTaskRoute, {
    body: {
      projectId: long.id,
      title: "A long task title with several visible words",
      assigneeId: reader.user.id,
      statusId: status.id,
      blockedBy: [blocker.id],
    },
  });
  const longIdentifier = "ABCDEFGHIJ-123456789";
  const shortIdentifier = "AB-1";
  await page.route("**/api/v1/tasks?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data = body.data.map((task: { id: string; identifier: string }) => ({
      ...task,
      identifier:
        task.id === longTask.id
          ? longIdentifier
          : task.id === shortTask.id
            ? shortIdentifier
            : task.identifier,
    }));
    await route.fulfill({ response, json: body });
  });
  await signIn(page, reader.credentials);
  await expect(page.getByRole("link", { name: longIdentifier })).toBeVisible();
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await checkRows(page, [shortIdentifier, longIdentifier], false);
  }
  await page.goto(`/projects/${short.key}`);
  await expect(page.getByRole("link", { name: shortIdentifier })).toBeVisible();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await checkRows(page, [shortIdentifier], true);
  }
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1280);
  await page.goto(`/projects/${long.key}?view=board`);
  const card = page
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: longIdentifier }) });
  await expect(card).toBeVisible();
  await expect(async () => {
    const result = await card.evaluate((element) => {
      const link = element.querySelector<HTMLAnchorElement>("[data-row]");
      const ids = link?.getAttribute("aria-labelledby")?.split(" ") ?? [];
      const identifier = document.getElementById(ids[0] ?? "");
      const holder = element.querySelector<HTMLElement>(`[id$="holder"]`);
      const lane = element.closest("ul");
      if (!identifier || !holder || !lane)
        throw new Error("Missing card fields");
      const range = document.createRange();
      range.selectNodeContents(identifier);
      return {
        lines: range.getClientRects().length,
        fits: identifier.scrollWidth <= identifier.clientWidth,
        gap:
          holder.getBoundingClientRect().left -
          identifier.getBoundingClientRect().right,
        cardRight: element.getBoundingClientRect().right,
        laneRight: lane.getBoundingClientRect().right,
        cardScroll: element.scrollWidth,
        cardWidth: element.clientWidth,
      };
    });
    expect(result.lines).toBe(1);
    expect(result.fits).toBe(true);
    expect(result.gap).toBeGreaterThanOrEqual(0);
    expect(result.cardRight).toBeLessThanOrEqual(result.laneRight);
    expect(result.cardScroll).toBeLessThanOrEqual(result.cardWidth);
    await expect(card.getByText(reader.user.displayName)).toBeVisible();
  }).toPass();
});
