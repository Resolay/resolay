import { randomUUID } from "node:crypto";
import { problemCatalog, problemMediaType, problemType } from "@resolay/schema";
import {
  type ServerWithGitHub,
  startServerWithGitHub,
} from "../../server/test/fake-github-app.ts";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import {
  admin,
  databaseUrlVariable,
  secretKeyVariable,
  serverUrl,
} from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { signIn } from "./sign-in.ts";
import { test as base, expect, type Locator, type Page } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

const pagePath = "/settings/admin/github";
const connectionPath = "/api/v1/admin/github/connection";
const boundary =
  "Everyone who can read a task sees the title and state of its pull requests from the repositories you choose, private ones too, and anyone who can edit a task can link any of them.";

type Visit = { method: string; url: URL; manifest: string | null };

type GitHub = ServerWithGitHub & {
  visits: Visit[];
  holdsTheBrowser: boolean;
  returnAddress: () => string;
};

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is unset`);
  return value;
}

const test = base.extend<{ github: GitHub }>({
  github: async ({ context }, use) => {
    const server = await startServerWithGitHub({
      databaseUrl: env(databaseUrlVariable),
      secretKey: env(secretKeyVariable),
      publicUrl: serverUrl,
    });
    const github: GitHub = {
      ...server,
      visits: [],
      holdsTheBrowser: false,
      returnAddress: () => {
        const creation = github.visits.findLast(({ manifest }) => manifest);
        const back = new URL(JSON.parse(creation?.manifest ?? "").redirect_url);
        const code = `code-${randomUUID()}`;
        server.hosted.unusedCodes.add(code);
        back.searchParams.set("code", code);
        back.searchParams.set(
          "state",
          creation?.url.searchParams.get("state") ?? "",
        );
        return back.href;
      },
    };
    await context.route(
      `${serverUrl.origin}/api/v1/admin/github/**`,
      async (route) => {
        const request = route.request();
        const { pathname, search } = new URL(request.url());
        const answer = await server.app.request(
          pathname + search,
          {
            method: request.method(),
            headers: await request.allHeaders(),
            body: request.postData(),
          },
          {},
        );
        await route.fulfill({
          status: answer.status,
          headers: Object.fromEntries(answer.headers),
          body: Buffer.from(await answer.arrayBuffer()),
        });
      },
    );
    await context.route("https://github.com/**", async (route) => {
      const request = route.request();
      const manifest = new URLSearchParams(request.postData() ?? "").get(
        "manifest",
      );
      github.visits.push({
        method: request.method(),
        url: new URL(request.url()),
        manifest,
      });
      if (manifest === null || github.holdsTheBrowser) {
        return route.fulfill({
          contentType: "text/html",
          body: "<title>GitHub</title><h1>GitHub</h1>",
        });
      }
      return route.fulfill({
        status: 302,
        headers: { location: github.returnAddress() },
      });
    });
    try {
      await use(github);
    } finally {
      await server.stop();
    }
  },
});

test.use(unrecorded);

function parts(page: Page) {
  return {
    heading: page.getByRole("heading", { name: "GitHub", level: 1 }),
    organization: page.getByRole("textbox", { name: "GitHub organization" }),
    create: page.getByRole("button", { name: "Create GitHub App" }),
    install: page.getByRole("link", { name: "Install on GitHub" }),
    change: page.getByRole("link", { name: "Change repositories on GitHub" }),
    readAgain: page.getByRole("button", { name: "Read again" }),
    repositories: page
      .getByRole("list", { name: "Repositories" })
      .getByRole("listitem"),
    key: page.getByRole("textbox", { name: "New private key" }),
    replaceKey: page.getByRole("button", { name: "Replace key" }),
    disconnect: page.getByRole("button", { name: "Disconnect GitHub" }),
    alert: page.getByRole("main").getByRole("alert"),
  };
}

async function press(
  page: Page,
  control: Locator,
  key: "Tab" | "Shift+Tab" = "Tab",
) {
  await moveFocusTo(page, key, control);
  await page.keyboard.press("Enter");
}

async function openAsOwner(page: Page) {
  await signIn(page, admin);
  await page.goto(pagePath);
  await expect(parts(page).create).toBeVisible();
}

async function createTheApp(page: Page) {
  await press(page, parts(page).create);
}

const looks = [
  { viewport: { width: 1440, height: 900 }, colorScheme: "light" },
  { viewport: { width: 390, height: 844 }, colorScheme: "dark" },
] as const;

for (const look of looks) {
  test.describe(`${look.viewport.width} pixels, ${look.colorScheme}`, () => {
    test.use(look);

    test("an owner connects GitHub with the keyboard alone, installs the app, reads its repositories, replaces the key and disconnects", async ({
      page,
      context,
      github,
    }) => {
      test.setTimeout(90_000);
      const violations: string[] = [];
      page.on("console", (message) => {
        if (/content security policy/i.test(message.text())) {
          violations.push(message.text());
        }
      });
      const pointerInput: string[] = [];
      await context.exposeFunction("sawPointerInput", (type: string) =>
        pointerInput.push(type),
      );
      const shown = parts(page);
      await signIn(page, admin);
      await context.addInitScript(`for (const type of ["pointerdown", "mousedown", "touchstart"])
        addEventListener(type, (event) => event.isTrusted && sawPointerInput(type), true)`);
      await page.goto(pagePath);
      await expect(shown.create).toBeVisible();
      await expect(page.getByText(boundary)).toBeVisible();
      await expectNoHorizontalScroll(page);
      const entries = await page.evaluate<number>("history.length");

      await moveFocusTo(page, "Tab", shown.organization);
      await page.keyboard.type("acme");
      await page.keyboard.press("Enter");

      await expect(shown.install).toBeVisible();
      await expect(page).toHaveURL(pagePath);
      expect(await page.evaluate<number>("history.length")).toBe(entries + 1);
      const [creation] = github.visits;
      expect(creation?.method).toBe("POST");
      expect(creation?.url.pathname).toBe(
        "/organizations/acme/settings/apps/new",
      );
      expect(JSON.parse(creation?.manifest ?? "")).toMatchObject({
        public: false,
        redirect_url: new URL(pagePath, serverUrl).href,
      });
      expect(violations).toEqual([]);
      await expect(page.getByText(boundary)).toBeVisible();
      await expect(
        page.getByText("The app is not installed on Acme, as of"),
      ).toBeVisible();
      await expect(shown.repositories).toHaveCount(0);

      const opened = context.waitForEvent("page");
      await press(page, shown.install);
      const onGitHub = await opened;
      await expect(onGitHub).toHaveURL(
        "https://github.com/apps/resolay-acme/installations/new",
      );
      expect(await onGitHub.evaluate("window.opener")).toBeNull();
      github.hosted.installed = true;
      await github.ageList();
      await onGitHub.close();
      await press(page, shown.readAgain);

      await expect(shown.repositories).toHaveText([
        "acme/api",
        "acme/webPrivate",
      ]);
      await expect(page.getByText("2 repositories, as of")).toBeVisible();
      await expect(shown.change).toBeVisible();
      await expectNoHorizontalScroll(page);

      await moveFocusTo(page, "Tab", shown.key);
      await page.keyboard.insertText(github.hosted.foreignKey());
      await press(page, shown.replaceKey);
      await expect(shown.alert).toHaveText(
        "GitHub did not accept the code or the key",
      );
      await expect(shown.key).not.toHaveValue("");
      await moveFocusTo(page, "Shift+Tab", shown.key);
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(github.hosted.generateKey());
      await press(page, shown.replaceKey);
      await expect(
        page.getByText("The new key is stored. Delete the old key on GitHub."),
      ).toBeVisible();
      await expect(shown.key).toHaveValue("");
      github.hosted.repositories.pop();
      await github.ageList();
      await press(page, shown.readAgain, "Shift+Tab");
      await expect(shown.repositories).toHaveText(["acme/webPrivate"]);
      await expect(page.getByText("1 repository, as of")).toBeVisible();

      await press(page, shown.disconnect);
      await press(
        page,
        page.getByRole("dialog").getByRole("button", { name: "Disconnect" }),
      );
      const removed = page.getByText("GitHub is disconnected.");
      await expect(removed).toBeFocused();
      await expect(
        removed.getByRole("link", { name: "resolay-acme" }),
      ).toHaveAttribute("href", "https://github.com/apps/resolay-acme");
      await expect(shown.create).toBeVisible();
      await expectNoHorizontalScroll(page);
      expect(pointerInput).toEqual([]);
      expect(violations).toEqual([]);
    });
  });
}

test("a person who comes back from GitHub signed out reads what to do, and the address keeps no code", async ({
  page,
  context,
  github,
}) => {
  const shown = parts(page);
  await openAsOwner(page);
  github.holdsTheBrowser = true;
  await createTheApp(page);
  await expect(page).toHaveURL(/^https:\/\/github\.com\//);
  await context.clearCookies();

  await page.goto(github.returnAddress());
  await page.getByLabel("Email").fill(admin.email);
  await page.getByLabel("Password").fill(admin.password);
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(shown.alert).toHaveText(
    "This setup was started in another browser session or more than an hour ago, so nothing was connected. Start again here. If GitHub already created an app, delete it there first.",
  );
  await expect(page).toHaveURL(pagePath);
  await expect(shown.create).toBeVisible();
});

test("a return while GitHub is down can be tried again, and a used code says so with and without a connection", async ({
  page,
  github,
}) => {
  const shown = parts(page);
  await openAsOwner(page);
  github.holdsTheBrowser = true;
  await createTheApp(page);
  await expect(page).toHaveURL(/^https:\/\/github\.com\//);
  const back = github.returnAddress();
  github.hosted.down = true;

  await page.goto(back);
  await expect(shown.alert).toContainText(
    "GitHub could not be reached, so nothing was connected yet.",
  );
  await expect(page).toHaveURL(pagePath);
  github.hosted.down = false;
  await shown.alert.getByRole("button", { name: "Try again" }).click();
  await expect(shown.install).toBeVisible();
  await expect(shown.alert).toHaveCount(0);

  await page.goto(back);
  await expect(shown.alert).toHaveText(
    "GitHub is already connected. If you created another app on GitHub just now, delete it there.",
  );
  await expect(page).toHaveURL(pagePath);
  await expect(shown.install).toBeVisible();

  await shown.disconnect.click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Disconnect" })
    .click();
  await expect(shown.create).toBeVisible();
  await page.goto(back);
  await expect(shown.alert).toHaveText(
    "GitHub did not accept the code, so nothing was connected. A code works once and for one hour. Start again here. If GitHub already created an app, delete it there first.",
  );
  await expect(page).toHaveURL(pagePath);
  await expect(shown.create).toBeVisible();
});

test("an admin who is not a workspace owner reads that only an owner manages the connection", async ({
  page,
}) => {
  const refusal = problemCatalog["workspace-owner-required"];
  await page.route(`**${connectionPath}`, (route) =>
    route.fulfill({
      status: refusal.status,
      headers: { "content-type": problemMediaType },
      body: JSON.stringify({
        type: problemType("workspace-owner-required"),
        ...refusal,
      }),
    }),
  );
  await signIn(page, admin);
  await page.goto(pagePath);
  await expect(
    page.getByText(
      "Only a workspace owner can see or change the GitHub connection.",
    ),
  ).toBeVisible();
  await expect(parts(page).heading).toBeVisible();
  await expect(parts(page).create).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
});
