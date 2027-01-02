import {
  archiveOutcomeRoute,
  createCommitmentRoute,
  createOutcomeRoute,
  listCommitmentsRoute,
  type ProblemSlug,
  problemCatalog,
  problemType,
  settleCommitmentRoute,
} from "@resolay/schema";
import { idempotencyKey } from "@resolay/sdk";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openWithoutChanges } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function projectFixture() {
  const { api, project: team } = await workspace();
  const project = await api.request(createOutcomeRoute, {
    body: { name: `Promises ${uniqueSuffix()}`, leadTeamId: team.id },
  });
  const params = { id: project.id };
  const headers = (tag: string) => ({
    "idempotency-key": idempotencyKey(),
    "if-match": tag,
  });
  const list = () => api.request(listCommitmentsRoute, { params, query: {} });
  const write = async (text: string) =>
    api.request(createCommitmentRoute, {
      params,
      headers: headers((await list()).etag),
      body: { text },
    });
  const path = `/project/${project.id}`;
  return { api, team, params, headers, list, write, path };
}

const lose = (page: Page) =>
  page.route(
    "**/commitments",
    async (route) => {
      await route.fetch();
      await route.abort("connectionreset");
    },
    { times: 1 },
  );

const refuse = (page: Page, url: string, slug: ProblemSlug) =>
  page.route(
    url,
    (route) => {
      const { status, title } = problemCatalog[slug];
      return route.fulfill({
        status,
        contentType: "application/problem+json",
        json: { type: problemType(slug), title, status },
      });
    },
    { times: 1 },
  );

const section = (page: Page) =>
  page.getByRole("region", { name: "Commitments" });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const field = (page: Page, name: string) =>
  page.getByRole("dialog").getByRole("textbox", { name, exact: true });

test("writes and settles a commitment at 390 px", async ({ page }) => {
  const { api, path } = await projectFixture();
  const dialog = page.getByRole("dialog");
  const word = "unbroken".repeat(20);
  await page.setViewportSize({ width: 390, height: 800 });
  await openWithoutChanges(page, api, path);
  await button(page, "Write commitment").click();
  await expect(dialog).toContainText("never edited or deleted");
  await field(page, "Commitment").fill(`Keep the export format. ${word}`);
  await dialog.getByRole("button", { name: "Write commitment" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(button(page, "Write commitment")).toBeFocused();
  const text = section(page).getByRole("listitem").locator("p");
  await expect
    .poll(async () => (await text.boundingBox())?.width)
    .toBeGreaterThan(250);
  await button(page, "Settle").click();
  await expect(dialog).toContainText("Keep the export format.");
  await field(page, "How it ended and why").fill("A new format replaced it.");
  await expectNoHorizontalScroll(page);
  await button(page, "Settle commitment").click();
  await expect(dialog).toHaveCount(0);
  await expect(
    section(page).getByRole("heading", { name: "Commitments" }),
  ).toBeFocused();
  await section(page).getByText("Settled commitments (1)").click();
  await expect(section(page).getByRole("listitem")).toContainText(
    "A new format replaced it.",
  );
  await expectNoHorizontalScroll(page);
});

test("keeps the text when somebody else settles first", async ({ page }) => {
  const { api, params, headers, write, path } = await projectFixture();
  const written = await write("Answer within a **day**.");
  await openWithoutChanges(page, api, path);
  await expect(section(page).locator("strong")).toHaveText("day");
  await button(page, "Settle").click();
  const own = field(page, "How it ended and why");
  await own.fill("We stopped.");
  await api.request(settleCommitmentRoute, {
    params: { ...params, commitmentId: written.id },
    headers: headers(written.etag),
    body: { settlement: "Somebody else closed it." },
  });
  await button(page, "Settle commitment").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText(
    "settled meanwhile, so your text was not saved",
  );
  await expect(dialog).toContainText("Somebody else closed it.");
  await expect(own).toHaveText("We stopped.");
  await expect(button(page, "Settle commitment")).toBeDisabled();
  await page.reload();
  await section(page).getByText("Settled commitments (1)").click();
  await button(page, "Show your unsaved text").click();
  await expect(own).toHaveText("We stopped.");
});

test("sends a creation again after its answer is lost", async ({ page }) => {
  const { api, list, path } = await projectFixture();
  const keys: (string | undefined)[] = [];
  await page.route("**/commitments", async (route) => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length > 1) return route.fallback();
    expect((await route.fetch()).status()).toBe(201);
    await route.abort("connectionreset");
  });
  await openWithoutChanges(page, api, path);
  await button(page, "Write commitment").click();
  const own = field(page, "Commitment");
  await own.fill("Keep the port open.");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Write commitment" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "unclear whether your commitment was saved",
  );
  await page.reload();
  await button(page, "Write commitment").click();
  await expect(own).toHaveText("Keep the port open.");
  await dialog.getByRole("button", { name: "Write commitment" }).click();
  await expect(dialog).toHaveCount(0);
  expect(keys).toEqual([keys[0], keys[0]]);
  expect((await list()).data).toHaveLength(1);
});

test("shows commitments to a person who can only read", async ({ page }) => {
  const { api, team, params, write, path } = await projectFixture();
  await write("Keep the port open.");
  await api.request(archiveOutcomeRoute, { params });
  const reader = await newReader(api, team);
  await openWithoutChanges(page, reader.api, path);
  await expect(section(page).getByRole("listitem")).toContainText(
    "Keep the port open.",
  );
  await expect(button(page, "Write commitment")).toHaveCount(0);
  await expect(button(page, "Settle")).toHaveCount(0);
});

test("warns again after a reload about an earlier save", async ({ page }) => {
  const { api, path } = await projectFixture();
  await lose(page);
  await openWithoutChanges(page, api, path);
  await button(page, "Write commitment").click();
  const own = field(page, "Commitment");
  await own.fill("Keep the port open.");
  const dialog = page.getByRole("dialog");
  const submit = dialog.getByRole("button", { name: "Write commitment" });
  await submit.click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("unclear whether");
  await own.fill("Keep the port open all year.");
  await expect(alert).toContainText("unclear whether");
  await expect(alert.getByRole("listitem")).toHaveCount(0);
  await submit.click();
  await expect(alert.getByRole("listitem")).toHaveText("Keep the port open.");
  await page.reload();
  await button(page, "Write commitment").click();
  await expect(alert).toContainText("Your earlier save may be in this list");
  await expect(alert.getByRole("listitem")).toHaveText("Keep the port open.");
  await lose(page);
  await submit.click();
  await expect(alert).toContainText(
    "unclear whether your commitment was saved",
  );
  await expect(alert.getByRole("listitem")).toHaveCount(0);
  for (const slug of ["planning-suspended", "rate-limited"] as const) {
    await refuse(page, "**/commitments", slug);
    await submit.click();
    await expect(alert).toHaveText(problemCatalog[slug].title);
  }
  await refuse(page, "**/commitments", "not-found");
  await submit.click();
  await expect(alert).toHaveText("The project is no longer available.");
});

test("shows why a changed settlement failed after a lost one", async ({
  page,
}) => {
  const { api, write, path } = await projectFixture();
  await write("Keep the port open.");
  const settle = "**/commitments/*/settle";
  await page.route(settle, (route) => route.abort("connectionreset"), {
    times: 1,
  });
  await openWithoutChanges(page, api, path);
  await button(page, "Settle").click();
  const own = field(page, "How it ended and why");
  await own.fill("We stopped.");
  await button(page, "Settle commitment").click();
  const alert = page.getByRole("dialog").getByRole("alert");
  await expect(alert).toContainText(
    "unclear whether your settlement was saved",
  );
  await own.fill("We stopped for good.");
  await refuse(page, settle, "rate-limited");
  await button(page, "Settle commitment").click();
  await expect(alert).toHaveText("Too many requests");
});
