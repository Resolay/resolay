import { createTaskRoute } from "@resolay/schema";
import { authMarkThemes, expectAuthMark } from "./auth-mark.ts";
import { admin } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const settings = "/settings/account/preferences";
const systems = ["light", "dark"] as const;
const [lightMark, darkMark] = authMarkThemes;

type Scheme = (typeof systems)[number];

const looks = {
  light: { colorScheme: "light", canvas: "oklch(0.985 0 0)", bar: "#ffffff" },
  dark: {
    colorScheme: "dark",
    canvas: "oklch(0.16 0.004 286)",
    bar: "#161618",
  },
};

function lookOf(page: Page) {
  return page.evaluate(() => ({
    colorScheme: getComputedStyle(document.documentElement).colorScheme,
    canvas: getComputedStyle(document.body).backgroundColor,
    bar: [
      ...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
    ].find(({ media }) => matchMedia(media).matches)?.content,
  }));
}

function expectLook(page: Page, scheme: Scheme, message?: string) {
  return expect.poll(() => lookOf(page), message).toEqual(looks[scheme]);
}

function appearance(page: Page) {
  return page.getByRole("combobox", { name: "Appearance" });
}

function store(page: Page, choice: Scheme) {
  return page.evaluate(
    (value) => localStorage.setItem("resolay.appearance", value),
    choice,
  );
}

test("dark, light and system act at once and stay after a reload in either setting of the system, while forced colors follow the system", async ({
  page,
}) => {
  await signIn(page, admin);
  await page.goto(settings);
  await expect(appearance(page)).toHaveValue("system");
  for (const choice of ["dark", "light", "system"] as const) {
    await appearance(page).selectOption(choice);
    for (const system of systems) {
      const shown = choice === "system" ? system : choice;
      await page.emulateMedia({ colorScheme: system });
      await expectLook(page, shown, `${choice} on a ${system} system`);
      await page.reload();
      await expect(appearance(page)).toHaveValue(choice);
      await expectLook(
        page,
        shown,
        `${choice} on a ${system} system after a reload`,
      );
      await page.emulateMedia({ forcedColors: "active" });
      expect(
        await page.evaluate(() =>
          getComputedStyle(document.documentElement).getPropertyValue(
            "--accent-text",
          ),
        ),
        `${choice} forced colors on a ${system} system`,
      ).toBe(system === "light" ? "#184c8d" : "#b0d5fe");
      await page.emulateMedia({ forcedColors: "none" });
    }
  }
});

test("a page in the dark appearance prints in the colors of the system", async ({
  page,
}) => {
  await page.goto("/sign-in");
  await store(page, "dark");
  await page.reload();
  await expectLook(page, "dark");
  await page.emulateMedia({ media: "print" });
  await expect
    .poll(async () => (await lookOf(page)).canvas)
    .toBe(looks.light.canvas);
});

test("a stored value that is no choice counts as the system", async ({
  page,
}) => {
  await page.goto("/sign-in");
  await page.evaluate(() =>
    localStorage.setItem("resolay.appearance", "sepia"),
  );
  await page.reload();
  for (const system of systems) {
    await page.emulateMedia({ colorScheme: system });
    await expectLook(page, system);
  }
});

test("a choice in one tab shows in another open tab, also in its field", async ({
  page,
  context,
}) => {
  await signIn(page, admin);
  await page.goto(settings);
  const other = await context.newPage();
  await other.goto(settings);
  await expectLook(other, "light");
  await appearance(page).selectOption("dark");
  await expectLook(other, "dark");
  await expect(appearance(other)).toHaveValue("dark");
  await appearance(other).selectOption("system");
  await expectLook(page, "light");
  await expect(appearance(page)).toHaveValue("system");
});

test("the sign-in page and its mark take the choice in either setting of the system", async ({
  page,
}) => {
  await page.goto("/sign-in");
  for (const [choice, system, mark] of [
    ["dark", "light", darkMark],
    ["light", "dark", lightMark],
  ] as const) {
    await page.emulateMedia({ colorScheme: system });
    await store(page, choice);
    await page.reload();
    await expectLook(page, choice);
    await expectAuthMark(page, mark);
  }
});

test.describe("before the app runs", () => {
  test.use({ serviceWorkers: "block" });

  for (const path of ["/sign-in", settings]) {
    test(`the first paint of ${path} has the chosen colors`, async ({
      page,
    }) => {
      if (path === settings) await signIn(page, admin);
      else await page.goto(path);
      for (const [choice, system] of [
        ["dark", "light"],
        ["light", "dark"],
      ] as const) {
        await page.emulateMedia({ colorScheme: system });
        await store(page, choice);
        const release = Promise.withResolvers<void>();
        await page.route("**/assets/index-*.js", async (route) => {
          await release.promise;
          await route.continue();
        });
        await page.goto(path, { waitUntil: "commit" });
        await page.waitForFunction(
          () => performance.getEntriesByName("first-paint").length > 0,
        );
        await expect(page.locator("#root")).toHaveText("Loading Resolay…", {
          useInnerText: true,
        });
        expect(await lookOf(page)).toEqual(looks[choice]);
        release.resolve();
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        expect(await lookOf(page)).toEqual(looks[choice]);
        await page.unroute("**/assets/index-*.js");
      }
    });
  }
});

test("offline, the page that the service worker keeps has the chosen colors", async ({
  page,
  context,
}) => {
  await signIn(page, admin);
  await expect
    .poll(() => page.evaluate("navigator.serviceWorker.controller !== null"))
    .toBe(true);
  await store(page, "dark");
  await setWorkerOffline(context, true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await expectLook(page, "dark");
});

test("without storage the app opens and follows the system", async ({
  page,
}) => {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("The storage is not available", "SecurityError");
      },
    });
  });
  await signIn(page, admin);
  for (const system of systems) {
    await page.emulateMedia({ colorScheme: system });
    await expectLook(page, system);
  }
  await page.goto(settings);
  await expect(appearance(page)).toHaveValue("system");
  expect(errors).toEqual([]);
});

for (const mode of ["blocked", "full"] as const) {
  test(`when browser storage is ${mode}, a choice applies for the open page and says it could not be saved`, async ({
    page,
  }) => {
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    if (mode === "blocked") {
      await page.addInitScript(() => {
        Object.defineProperty(window, "localStorage", {
          get() {
            throw new DOMException(
              "The storage is not available",
              "SecurityError",
            );
          },
        });
      });
    } else {
      await page.addInitScript(() => {
        Storage.prototype.setItem = () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        };
      });
    }
    await signIn(page, admin);
    await page.goto(settings);
    await appearance(page).selectOption("dark");
    await expect(appearance(page)).toHaveValue("dark");
    await expectLook(page, "dark");
    await expect(
      page.getByText(
        "Could not save this choice. It applies to this page only.",
      ),
    ).toBeVisible();
    await appearance(page).selectOption("light");
    await expect(appearance(page)).toHaveValue("light");
    await expectLook(page, "light");
    expect(errors).toEqual([]);
  });
}

test("a task opened from the inbox renders without failing when browser storage is blocked", async ({
  page,
}) => {
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Check inbox without storage",
      assigneeId: reader.user.id,
    },
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("The storage is not available", "SecurityError");
      },
    });
  });
  await openSignedIn(page, reader.api, "/inbox");
  await page.getByRole("link", { name: new RegExp(task.identifier) }).click();
  await expect(
    page.getByRole("button", { name: "Archive notification" }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("when storage refuses a choice, another stored key or a system scheme change does not revert it", async ({
  page,
}) => {
  await signIn(page, admin);
  await store(page, "dark");
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    };
  });
  await page.goto(settings);
  await expectLook(page, "dark");
  await appearance(page).selectOption("light");
  await expectLook(page, "light");

  await page.evaluate(() => {
    dispatchEvent(
      new StorageEvent("storage", {
        key: "resolay.single-key-shortcuts.off",
        newValue: null,
      }),
    );
  });
  await expect(appearance(page)).toHaveValue("light");
  await expectLook(page, "light");

  await page.emulateMedia({ colorScheme: "dark" });
  await expect(appearance(page)).toHaveValue("light");
  await expectLook(page, "light");
});

test("a failed entry script offers a reload", async ({ page }) => {
  await page.route("**/assets/index-*.js", (route) => route.abort(), {
    times: 1,
  });
  const path = "/sign-in?redirect=%2Finbox#return";
  await page.goto(path);
  await expect(
    page.getByRole("status").filter({ hasText: "Resolay could not load." }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Reload" }).click();
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page).toHaveURL(path);
});
