import { randomBytes } from "node:crypto";
import {
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  OAuthRegisteredClient,
} from "@resolay/schema";
import {
  appliesTo,
  type Screen,
  screens,
  showScreen,
  sizes,
} from "./acceptance/screens.ts";
import {
  personas,
  seedAcceptanceWorld,
  type World,
} from "./acceptance/world.ts";
import { signedInApi } from "./api.ts";
import { serverUrl } from "./instance.ts";
import { json, pkce } from "./mcp-client.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

let world: World;
let checklistTask: string;
let consentPath: string;

const draftItem = "Review the draft";
const publishItem = "Publish the draft";
const childItem = "Notify the reviewers";
const publishChecklist = `- [ ] ${publishItem}\n  - [ ] ${childItem}`;
const checklist = `- [ ] ${draftItem}\n${publishChecklist}`;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  world = await seedAcceptanceWorld(browser);
  const api = await signedInApi(personas.viewer);
  const project = await api.request(createProjectRoute, {
    body: {
      key: `T${randomBytes(3).toString("hex").toUpperCase()}`,
      name: "Target tests",
    },
  });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Checklist targets",
      description: checklist,
    },
  });
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: checklist },
  });
  checklistTask = task.identifier;

  const redirectUri = "http://127.0.0.1:9876/callback";
  const client = OAuthRegisteredClient.parse(
    await json(new URL("/oauth/register", serverUrl).href, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Target test",
        redirect_uris: [redirectUri],
      }),
    }),
  );
  consentPath = `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
    resource: new URL("/mcp", serverUrl).href,
    scope: "read write",
  })}`;
});

const taskChecklists: Screen = {
  id: "task-checklists",
  title: "Editable and read-only checklists",
  areas: ["taskDetail"],
  viewer: "viewer",
  async open(page) {
    await page.goto(`/tasks/${checklistTask}`);
    await expect(page.locator('input[type="checkbox"]')).toHaveCount(6);
  },
};

const extraScreens: readonly Screen[] = [
  {
    id: "settings-workspace-security",
    title: "Workspace security and identity provider form",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      await page.goto("/settings/security");
      await expect(
        page.getByRole("switch", { name: "Password sign-in" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Add identity provider" }).click();
      await expect(
        page.getByRole("checkbox", { name: "Just-in-time provisioning" }),
      ).toBeVisible();
    },
  },
  {
    id: "settings-webhooks",
    title: "Webhook event options",
    areas: ["settings"],
    viewer: "viewer",
    async open(page) {
      await page.goto("/settings/api");
      await page.getByRole("button", { name: "New webhook" }).click();
      await expect(
        page.getByRole("checkbox", { name: /^Tasks / }),
      ).toBeVisible();
    },
  },
  taskChecklists,
  {
    id: "oauth-consent",
    title: "Application access choices",
    areas: ["signIn"],
    viewer: "viewer",
    async open(page) {
      await page.goto(consentPath);
      await expect(
        page.getByRole("radio", { name: "Full access" }),
      ).toBeVisible();
      await expect(
        page.getByRole("radio", { name: "Read only" }),
      ).toBeVisible();
    },
  },
];

function targetFailures(root: Page | Locator) {
  return root
    .locator(
      'input[type="checkbox"], input[type="radio"], [role="switch"], button[aria-label], button[title]',
    )
    .evaluateAll((controls) => {
      function textIntersectsVisibleArea(parent: Element, rects: DOMRectList) {
        let left = 0;
        let top = 0;
        let right = document.documentElement.clientWidth;
        let bottom = document.documentElement.clientHeight;

        for (
          let element: Element | null = parent;
          element !== null;
          element = element.parentElement
        ) {
          const style = getComputedStyle(element);
          if (
            element.getAttribute("aria-hidden") === "true" ||
            style.opacity === "0" ||
            style.contentVisibility === "hidden" ||
            style.clip !== "auto" ||
            style.clipPath !== "none"
          )
            return false;
          if (
            style.display === "inline" ||
            style.display === "contents" ||
            (style.overflowX === "visible" && style.overflowY === "visible")
          )
            continue;

          const bounds = element.getBoundingClientRect();
          if (style.overflowX !== "visible") {
            const clipLeft = bounds.left + element.clientLeft;
            left = Math.max(left, clipLeft);
            right = Math.min(right, clipLeft + element.clientWidth);
          }
          if (style.overflowY !== "visible") {
            const clipTop = bounds.top + element.clientTop;
            top = Math.max(top, clipTop);
            bottom = Math.min(bottom, clipTop + element.clientHeight);
          }
        }

        return [...rects].some(
          (rect) =>
            Math.max(left, rect.left) < Math.min(right, rect.right) &&
            Math.max(top, rect.top) < Math.min(bottom, rect.bottom),
        );
      }

      function hasVisibleText(button: HTMLButtonElement) {
        const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (
          let text = walker.nextNode();
          text !== null;
          text = walker.nextNode()
        ) {
          const parent = text.parentElement;
          if (
            !text.textContent?.trim() ||
            parent === null ||
            getComputedStyle(parent).visibility !== "visible"
          )
            continue;
          range.selectNodeContents(text);
          if (textIntersectsVisibleArea(parent, range.getClientRects()))
            return true;
        }
        return false;
      }

      return controls.flatMap((control) => {
        if (
          !control.checkVisibility({ visibilityProperty: true }) ||
          control.closest('[inert], [aria-hidden="true"]')
        )
          return [];
        const referencedText = control
          .getAttribute("aria-labelledby")
          ?.trim()
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
          .join(" ")
          .trim();
        const ariaLabel = control.getAttribute("aria-label")?.trim();
        const isButton =
          control instanceof HTMLButtonElement &&
          control.getAttribute("role") !== "switch";
        if (isButton && referencedText) return [];

        const labels =
          control instanceof HTMLInputElement
            ? [...(control.labels ?? [])]
            : [];
        const name =
          referencedText ||
          ariaLabel ||
          labels[0]?.textContent?.trim() ||
          control.getAttribute("title") ||
          control.textContent?.trim() ||
          control.getAttribute("type");
        const boxes = [control, ...labels].map((target) => {
          target.scrollIntoView({
            block: "center",
            inline: "center",
            behavior: "instant",
          });
          const { x, y, width, height } = target.getBoundingClientRect();
          const hit = document.elementFromPoint(x + width / 2, y + height / 2);
          return { width, height, hits: target.contains(hit) };
        });
        if (isButton && !ariaLabel && hasVisibleText(control)) return [];
        return boxes.some(
          ({ width, height, hits }) => width >= 24 && height >= 24 && hits,
        )
          ? []
          : [{ name, boxes }];
      });
    });
}

async function expectTargets(root: Page | Locator, message: string) {
  await expect.soft
    .poll(() => targetFailures(root), { message, timeout: 2_000 })
    .toEqual([]);
}

test("the target audit reports undersized icon buttons with hidden text and accepts visible text labels", async ({
  page,
}) => {
  await page.setContent(`
    <style>
      button { position: relative; width: 20px; height: 20px; padding: 0; }
      .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
      .off-screen { position: absolute; left: -9999px; }
      .clipped { clip-path: inset(50%); }
      .empty-clip { display: block; width: 0; height: 0; overflow: hidden; }
      .partial-clip { display: block; width: 12px; overflow: hidden; }
    </style>
    <button title="Close"><span aria-hidden="true"><span>×</span></span></button>
    <button title="Dismiss"><span class="sr-only">Decoration</span></button>
    <button title="Pin"><span hidden>Decoration</span></button>
    <button aria-label="Archive"><span aria-hidden="true">×</span></button>
    <button title="Remove"><span class="off-screen">×</span></button>
    <button title="Hide"><span class="clipped">×</span></button>
    <button title="Clear"><span class="empty-clip"><span>×</span></span></button>
    <button title="Save changes"><span>Save</span></button>
    <button title="Send message"><span class="partial-clip">Send</span></button>
  `);
  const box = { width: 20, height: 20, hits: true };
  expect(await targetFailures(page)).toEqual([
    { name: "Close", boxes: [box] },
    { name: "Dismiss", boxes: [box] },
    { name: "Pin", boxes: [box] },
    { name: "Archive", boxes: [box] },
    { name: "Remove", boxes: [box] },
    { name: "Hide", boxes: [box] },
    { name: "Clear", boxes: [box] },
  ]);
});

for (const size of sizes.filter(({ id }) => id !== "zoom-200")) {
  test(`checkboxes, radios, switches and icon-only buttons have 24×24 CSS pixel targets at ${size.label}`, async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const look = { ...size, colorScheme: "light" } as const;
    for (const screen of [...screens, ...extraScreens].filter((screen) =>
      appliesTo(screen, look),
    )) {
      await test.step(screen.id, async () => {
        await showScreen(browser, look, screen, world, async (page) => {
          const menu = page.getByRole("menu");
          if (await menu.isVisible()) {
            await expectTargets(menu, `${screen.id} menu`);
            await page.keyboard.press("Escape");
            await expect(menu).toBeHidden();
          }
          await expectTargets(page, screen.id);
        });
      });
    }
  });
}

const checklistLook = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 1,
  colorScheme: "light",
} as const;

test("editable and read-only nested checklist checkboxes are named by their own item text", async ({
  browser,
}) => {
  await showScreen(
    browser,
    checklistLook,
    taskChecklists,
    world,
    async (page) => {
      const editable = page.getByRole("region", { name: "Description" });
      const activity = page.getByRole("region", { name: "Activity" });
      for (const name of [draftItem, publishItem, childItem]) {
        await expect(
          editable.getByRole("checkbox", { name, exact: true }),
        ).toBeEnabled();
        await expect(
          activity.getByRole("checkbox", { name, exact: true }),
        ).toBeDisabled();
      }
    },
  );
});

test("clicking the checklist checkbox padding and pressing Space both save the new checked state", async ({
  browser,
}) => {
  const api = await signedInApi(personas.viewer);
  const savedDescription = async () =>
    (await api.request(getTaskRoute, { params: { ref: checklistTask } }))
      .description;

  await showScreen(
    browser,
    checklistLook,
    taskChecklists,
    world,
    async (page) => {
      const editable = page.getByRole("region", { name: "Description" });
      const item = editable.locator("li").filter({
        has: page.getByRole("checkbox", { name: draftItem, exact: true }),
      });
      const checkbox = item.getByRole("checkbox");
      const label = item.locator("label");

      await expect(checkbox).not.toBeChecked();
      await expect(item).toHaveAttribute("data-checked", "false");
      await label.click({ position: { x: 2, y: 2 } });
      await expect(checkbox).toBeChecked();
      await expect(item).toHaveAttribute("data-checked", "true");
      await expect
        .poll(savedDescription)
        .toBe(`- [x] ${draftItem}\n${publishChecklist}`);

      await checkbox.focus();
      await expect(checkbox).toBeFocused();
      await checkbox.press("Space");
      await expect(checkbox).not.toBeChecked();
      await expect(item).toHaveAttribute("data-checked", "false");
      await expect.poll(savedDescription).toBe(checklist);
      await expect(
        page.getByRole("region", { name: "Activity" }).getByRole("checkbox", {
          name: draftItem,
          exact: true,
        }),
      ).toBeDisabled();
    },
  );
});
