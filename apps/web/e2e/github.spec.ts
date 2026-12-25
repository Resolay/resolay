import { randomUUID } from "node:crypto";
import { problemCatalog, problemMediaType, problemType } from "@resolay/schema";
import {
  rsaKeys,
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
import {
  test as base,
  expect,
  type Locator,
  type Page,
  type Route,
} from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

const pagePath = "/settings/admin/github";
const connectionPath = "/api/v1/admin/github/connection";
const unanswered =
  "The server did not answer, so GitHub may or may not be connected. Try again reads the connection first, and sends GitHub's code again only if there is none.";
const boundary =
  "Everyone who can read a task sees the title and state of its pull requests from every repository the app is installed on, private ones too, and anyone who can edit a task can link any of them. Anyone who can open a pull request between branches of these repositories can link it to tasks of every Team by naming them, and so change their status, even without an account here: people who can push, members of the organization, and readers of a private repository.";

type Visit = { method: string; url: URL; manifest: string | null };

type GitHub = ServerWithGitHub & {
  visits: Visit[];
  holdsTheBrowser: boolean;
  loses: "the request to connect" | "the answer" | null;
  returnAddress: () => string;
  newKey: () => string;
  reads: Promise<void>;
  holdReads: () => () => void;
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
    const github: GitHub = Object.assign(server, {
      visits: [],
      holdsTheBrowser: false,
      loses: null,
      reads: Promise.resolve(),
      holdReads: () => {
        let release = () => {};
        github.reads = new Promise<void>((resolve) => {
          release = resolve;
        });
        return release;
      },
      newKey: () => {
        const { publicKey, pem } = rsaKeys();
        server.hosted.github.keys = [publicKey];
        return pem;
      },
      returnAddress: () => {
        const creation = github.visits.findLast(({ manifest }) => manifest);
        const back = new URL(JSON.parse(creation?.manifest ?? "").redirect_url);
        const code = `code-${randomUUID()}`;
        server.hosted.codes.add(code);
        back.searchParams.set("code", code);
        back.searchParams.set(
          "state",
          creation?.url.searchParams.get("state") ?? "",
        );
        return back.href;
      },
    });
    await context.route(
      `${serverUrl.origin}/api/v1/admin/github/**`,
      async (route) => {
        const request = route.request();
        const { pathname, search } = new URL(request.url());
        const connects = request.method() === "POST" && github.loses;
        if (connects === "the request to connect") return route.abort();
        if (request.method() === "GET") await github.reads;
        const answer = await server.app.request(
          pathname + search,
          {
            method: request.method(),
            headers: await request.allHeaders(),
            body: request.postData(),
          },
          {},
        );
        if (connects === "the answer") {
          return route.fulfill({ status: 502, body: "Bad Gateway" });
        }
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
    newSecret: page.getByRole("button", { name: "New secret" }),
    disconnect: page.getByRole("button", { name: "Disconnect GitHub" }),
    alert: page.getByRole("main").getByRole("alert"),
    status: page.getByRole("main").getByRole("status"),
    list: page.getByRole("list", { name: "Repositories" }),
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
      await expect(shown.heading).toBeFocused();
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
      github.install();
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

      const address = new URL("/integrations/github/webhook", serverUrl).href;
      await expect(page.getByText(address)).toBeVisible();
      await expect(
        page.getByText("No signed delivery has arrived yet."),
      ).toBeVisible();
      await press(page, shown.newSecret);
      await expect(
        page.getByText(
          "GitHub has the new secret. The old one stays valid for one more hour.",
        ),
      ).toBeFocused();
      expect(github.hosted.webhooks).toMatchObject([{ url: address }]);
      expect(await github.deliver()).toBe(202);
      await press(page, shown.readAgain, "Shift+Tab");
      await expect(page.getByText("Last signed delivery: ")).toBeVisible();
      await expectNoHorizontalScroll(page);

      await moveFocusTo(page, "Tab", shown.key);
      await page.keyboard.insertText(rsaKeys().pem);
      await press(page, shown.replaceKey);
      await expect(shown.alert).toHaveText(
        "GitHub did not accept this key for the app. Make a new one in the app's settings on GitHub, under Credentials > Key pairs > New key.",
      );
      await expect(shown.key).not.toHaveValue("");
      await expect(shown.key).toBeFocused();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(github.newKey());
      await press(page, shown.replaceKey);
      await expect(
        page.getByText("The new key is stored. Delete the old key on GitHub."),
      ).toBeFocused();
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

  const back = new URL(github.returnAddress());
  await page.goto(back.href);
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);
  expect(page.url()).not.toContain(back.searchParams.get("code"));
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
  github.down = true;

  await page.goto(back);
  await expect(
    page.getByText(
      "GitHub could not be reached, so nothing was connected yet.",
    ),
  ).toBeFocused();
  await expect(page).toHaveURL(pagePath);
  github.down = false;
  await shown.alert.getByRole("button", { name: "Try again" }).click();
  await expect(shown.install).toBeVisible();
  await expect(shown.heading).toBeFocused();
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

test("a request to connect that got no answer reads the connection before it sends the code again", async ({
  page,
  github,
}) => {
  const shown = parts(page);
  const tryAgain = shown.alert.getByRole("button", { name: "Try again" });
  const conversions = () => github.hosted.requestsTo("/app-manifests").length;
  await openAsOwner(page);
  github.holdsTheBrowser = true;
  await createTheApp(page);
  await expect(page).toHaveURL(/^https:\/\/github\.com\//);
  github.loses = "the request to connect";

  await page.goto(github.returnAddress());
  await expect(page.getByText(unanswered)).toBeFocused();
  await expect(page).toHaveURL(pagePath);
  await expect(shown.create).toBeVisible();
  expect(conversions()).toBe(0);
  github.loses = null;
  await tryAgain.click();
  await expect(shown.install).toBeVisible();
  await expect(shown.heading).toBeFocused();
  await expect(shown.alert).toHaveCount(0);
  expect(conversions()).toBe(1);

  await shown.disconnect.click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Disconnect" })
    .click();
  await createTheApp(page);
  await expect(page).toHaveURL(/^https:\/\/github\.com\//);
  github.loses = "the answer";
  await page.goto(github.returnAddress());
  await expect(page.getByText(unanswered)).toBeFocused();
  expect(conversions()).toBe(2);
  github.loses = null;
  await tryAgain.click();
  await expect(shown.install).toBeVisible();
  await expect(shown.heading).toBeFocused();
  await expect(shown.alert).toHaveCount(0);
  expect(conversions()).toBe(2);
});

test("the page says that it is loading, that a read failed and that GitHub did not answer, and a long list scrolls in a box of its own", async ({
  page,
  github,
}) => {
  const shown = parts(page);
  const late =
    "GitHub did not answer the last read, or this server cannot open the stored key. If Read again changes nothing, replace the key below.";
  await signIn(page, admin);
  const load = github.holdReads();
  await page.goto(pagePath);
  await expect(shown.status).toHaveText("Loading…");
  load();
  await createTheApp(page);
  await expect(shown.install).toBeVisible();
  await expect(shown.status).toContainText(
    "The server asks GitHub at most every 30 seconds.",
  );

  const read = github.holdReads();
  await shown.readAgain.click();
  await expect(shown.status).toContainText("Reading…");
  read();
  await expect(shown.status).not.toContainText("Reading…");

  const refuse = (route: Route) =>
    route.fulfill({ status: 502, body: "Bad Gateway" });
  await page.route(`**${connectionPath}`, refuse);
  await shown.readAgain.press("Enter");
  await expect(shown.status).toContainText(
    /^The last read failed: .+\. The app is not installed on Acme, as of /,
    { timeout: 15_000 },
  );
  await expect(shown.readAgain).toBeFocused();
  await page.unroute(`**${connectionPath}`, refuse);

  github.down = true;
  await github.ageList();
  await github.ageList();
  await shown.readAgain.click();
  await expect(shown.status).toContainText(late);
  await expect(shown.status).toContainText(
    "The app is not installed on Acme, as of ",
  );
  await expect(shown.status).not.toContainText("The last read failed");

  github.down = false;
  github.install();
  github.hosted.repositories.push(
    ...Array.from({ length: 998 }, (_, index) => ({
      id: 100 + index,
      name: `service-${index}`,
      private: false,
      owner: { login: "Acme" },
    })),
  );
  await shown.readAgain.click();
  await expect(shown.repositories).toHaveCount(1000);
  await expect(shown.status).not.toContainText(late);
  const list = await shown.list.boundingBox();
  const key = await shown.key.boundingBox();
  expect(list?.height).toBeLessThanOrEqual(320);
  expect((key?.y ?? Infinity) - (list?.y ?? 0)).toBeLessThan(600);
  await shown.repositories.last().scrollIntoViewIfNeeded();
  await expect(shown.repositories.last()).toBeInViewport();
});

test("a new secret that GitHub does not take says why, and can be tried again", async ({
  page,
  github,
}) => {
  const shown = parts(page);
  await openAsOwner(page);
  await createTheApp(page);
  await expect(shown.install).toBeVisible();
  github.down = true;
  await press(page, shown.newSecret);
  await expect(shown.alert).toHaveText("GitHub could not be reached");
  await expect(shown.newSecret).toBeFocused();
  github.down = false;

  github.newKey();
  await page.keyboard.press("Enter");
  await expect(shown.alert).toHaveText(
    "GitHub did not accept the app's key, or this server cannot open it, so the secret was not replaced. Replace the key above, then try again.",
  );
  await expect(shown.newSecret).toBeFocused();
  expect(github.hosted.webhooks).toEqual([]);
});

test("while GitHub answers New secret does nothing more, and a refusal that is not about the key does not ask for another key", async ({
  page,
  github,
}) => {
  const shown = parts(page);
  await openAsOwner(page);
  await createTheApp(page);
  await expect(shown.install).toBeVisible();
  const answered = Promise.withResolvers<void>();
  const { answer } = github.hosted.github;
  github.hosted.github.answer = async (request) => {
    if (request.path !== "/app/hook/config") return answer(request);
    await answered.promise;
    return { status: 422, body: {} };
  };
  await press(page, shown.newSecret);
  await expect(shown.newSecret).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  await expect(shown.newSecret).toBeFocused();
  answered.resolve();

  await expect(shown.alert).toHaveText(
    "GitHub refused to change the webhook for a reason other than the app's key",
  );
  await expect(shown.newSecret).toHaveAttribute("aria-disabled", "false");
  await expect(shown.newSecret).toBeFocused();
  expect(github.hosted.requestsTo("/app/hook/config").length).toBe(1);
});

test("nothing holds a refused key after the owner leaves the page", async ({
  page,
  context,
  github,
}) => {
  const shown = parts(page);
  await openAsOwner(page);
  await createTheApp(page);
  await shown.key.fill(rsaKeys().pem);
  await shown.replaceKey.click();
  await expect(shown.alert).toBeVisible();
  expect(github.hosted.requestsTo("/app")).not.toEqual([]);
  await page.evaluate(
    "globalThis.keyField = new WeakRef(document.querySelector('textarea'))",
  );

  await page.getByRole("link", { name: "Webhooks" }).click();
  await expect(shown.key).toHaveCount(0);
  const chromium = await context.newCDPSession(page);
  await expect
    .poll(async () => {
      await chromium.send("HeapProfiler.collectGarbage");
      return page.evaluate<boolean>("keyField.deref() === undefined");
    })
    .toBe(true);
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
