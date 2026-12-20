import { randomBytes } from "node:crypto";
import {
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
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
  const checklist = "- [ ] Review the draft";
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
    await expect(page.locator('input[type="checkbox"]')).toHaveCount(2);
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
    .evaluateAll((controls) =>
      controls.flatMap((control) => {
        if (
          !control.checkVisibility({ visibilityProperty: true }) ||
          control.closest('[inert], [aria-hidden="true"]')
        )
          return [];
        if (
          control instanceof HTMLButtonElement &&
          control.getAttribute("role") !== "switch" &&
          (control.getAttribute("aria-labelledby") ||
            (!control.getAttribute("aria-label") &&
              control.textContent?.trim()))
        )
          return [];

        const labels =
          control instanceof HTMLInputElement
            ? [...(control.labels ?? [])]
            : [];
        const name =
          control.getAttribute("aria-label") ??
          labels[0]?.textContent?.trim() ??
          control.getAttribute("title") ??
          control.textContent?.trim() ??
          "";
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
        return boxes.some(
          ({ width, height, hits }) => width >= 24 && height >= 24 && hits,
        )
          ? []
          : [{ name: name || control.getAttribute("type"), boxes }];
      }),
    );
}

async function expectTargets(root: Page | Locator, message: string) {
  await expect.soft
    .poll(() => targetFailures(root), { message, timeout: 2_000 })
    .toEqual([]);
}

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

test("clicking the checklist checkbox padding and pressing Space both toggle it", async ({
  browser,
}) => {
  await showScreen(
    browser,
    {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      colorScheme: "light",
    },
    taskChecklists,
    world,
    async (page) => {
      const editable = page.getByRole("region", { name: "Description" });
      const checkbox = editable.getByRole("checkbox", { name: "Done" });
      const label = editable.locator("label").filter({
        has: page.getByRole("checkbox", { name: "Done" }),
      });
      await expect(checkbox).not.toBeChecked();
      await label.click({ position: { x: 2, y: 2 } });
      await expect(checkbox).toBeChecked();
      await checkbox.focus();
      await expect(checkbox).toBeFocused();
      await checkbox.press("Space");
      await expect(checkbox).not.toBeChecked();
      await expect(
        page
          .getByRole("region", { name: "Activity" })
          .getByRole("checkbox", { name: "Done" }),
      ).toBeDisabled();
    },
  );
});
