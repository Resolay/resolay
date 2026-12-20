import { randomUUID } from "node:crypto";
import { type Project, updateUserRoute } from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { admin, anAddressOfItsOwn } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Locator,
  type Page,
  test,
} from "./test.ts";
import { openSettings } from "./workspace-menu.ts";

async function newAdmin(api: Client, project: Project): Promise<Reader> {
  const person = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: person.user.id },
    body: { role: "admin" },
  });
  return person;
}

async function aRoleChange() {
  const { api, project } = await workspace();
  const changer = await newAdmin(api, project);
  const changed = await newReader(api, project);
  await changer.api.request(updateUserRoute, {
    params: { id: changed.user.id },
    body: { role: "admin" },
  });
  return { api, project, changer, changed };
}

async function openAuditLog(page: Page, search = "") {
  await page.goto(`/settings/admin/audit-log${search}`);
  await expect(
    page.getByRole("heading", { name: "Audit log", level: 1 }),
  ).toBeVisible();
  return page.getByRole("table", { name: "Audit log" });
}

function secondDeniedResponse(page: Page, resource: string) {
  let responses = 0;
  return page.waitForResponse((response) => {
    if (!response.url().includes(resource) || response.status() !== 403)
      return false;
    responses += 1;
    return responses === 2;
  });
}

const columns = { Time: 1, Type: 2, Actor: 3, IP: 4, Metadata: 5 } as const;

function cellOf(rows: Locator, column: keyof typeof columns) {
  return rows.locator(`td:nth-child(${columns[column]})`);
}

function entriesIn(table: Locator) {
  return table.locator("tbody tr");
}

test("an admin sees six fractional digits and a visible muted time alongside entry details", async ({
  page,
}) => {
  const { changer, changed } = await aRoleChange();
  await signIn(page, admin);
  const table = await openAuditLog(page, `?actor=${changer.user.id}`);
  await expect(table.getByRole("columnheader")).toHaveText([
    "Time",
    "Type",
    "Actor",
    "IP",
    "Metadata",
  ]);
  const entries = entriesIn(table);
  await expect(cellOf(entries, "Type")).toHaveText([
    "userUpdate",
    "login",
    "inviteAccept",
  ]);

  const [roleChange, signInEntry] = [entries.nth(0), entries.nth(1)];
  await expect(cellOf(roleChange, "Time").locator("time")).toHaveAttribute(
    "datetime",
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
  );
  await expect(cellOf(roleChange, "Time").locator("time")).toBeVisible();
  await expect(cellOf(roleChange, "Time").locator("time")).not.toBeEmpty();
  await expect(cellOf(roleChange, "Time").locator("time")).toHaveClass(
    /text-ink-muted/,
  );
  await expect(
    cellOf(roleChange, "Type").getByText("userUpdate"),
  ).toHaveAttribute(
    "title",
    "An admin changed a person's role, or deactivated or reactivated them.",
  );
  await expect(cellOf(roleChange, "Actor")).toContainText(
    changer.user.displayName,
  );
  await expect(cellOf(roleChange, "IP")).toHaveText(anAddressOfItsOwn);
  const changeMetadata = cellOf(roleChange, "Metadata");
  await expect(
    changeMetadata.getByText("Success", { exact: true }),
  ).toBeVisible();
  await expect(changeMetadata).toContainText("role: admin");
  await expect(changeMetadata).toContainText(
    `userId: ${changed.user.displayName} (@${changed.user.handle})`,
  );

  await expect(cellOf(signInEntry, "Actor")).toContainText(
    changer.user.displayName,
  );
  const signInMetadata = cellOf(signInEntry, "Metadata");
  await expect(
    signInMetadata.getByText("Success", { exact: true }),
  ).toBeVisible();
  await expect(signInMetadata).toContainText(
    `email: ${changer.credentials.email}`,
  );
});

test("choosing a person and two types from the menu named Type keeps only that person's entries of those types, the URL holds the filters, and a reload keeps them", async ({
  page,
}) => {
  const { changer } = await aRoleChange();
  await signIn(page, admin);
  const table = await openAuditLog(page);
  const entries = entriesIn(table);

  const person = page.getByLabel("Person", { exact: true });
  await person.selectOption({
    label: `${changer.user.displayName} (@${changer.user.handle})`,
  });
  await expect(page).toHaveURL(
    `/settings/admin/audit-log?actor=${changer.user.id}`,
  );
  await expect(cellOf(entries, "Type")).toHaveText([
    "userUpdate",
    "login",
    "inviteAccept",
  ]);

  const typeFilter = page.getByRole("button", { name: /^Type / });
  await expect(typeFilter).toHaveText("All types");
  await typeFilter.click();
  const menu = page.getByRole("menu", { name: "Type", exact: true });
  await expect(menu).toBeVisible();
  const userUpdate = menu.getByRole("menuitemcheckbox", {
    name: "userUpdate",
    exact: true,
  });
  await expect(userUpdate).toHaveAccessibleDescription(
    "An admin changed a person's role, or deactivated or reactivated them.",
  );
  await userUpdate.click();
  await menu
    .getByRole("menuitemcheckbox", { name: "inviteAccept", exact: true })
    .click();
  await page.keyboard.press("Escape");
  const filtered = `/settings/admin/audit-log?type=inviteAccept%2CuserUpdate&actor=${changer.user.id}`;
  await expect(page).toHaveURL(filtered);
  await expect(cellOf(entries, "Type")).toHaveText([
    "userUpdate",
    "inviteAccept",
  ]);

  await page.reload();
  await expect(page).toHaveURL(filtered);
  await expect(cellOf(entries, "Type")).toHaveText([
    "userUpdate",
    "inviteAccept",
  ]);
  await expect(person).toHaveValue(changer.user.id);
  await expect(typeFilter).toHaveText("inviteAccept, userUpdate");
  await typeFilter.click();
  await expect(
    menu.getByRole("menuitemcheckbox", { checked: true }),
  ).toHaveCount(2);
  await expect(userUpdate).toBeChecked();
});

test("From and To on the day of an entry keep it, both days included, and days without entries show that nothing matches the filters", async ({
  page,
}) => {
  const { changer } = await aRoleChange();
  await signIn(page, admin);
  const table = await openAuditLog(page, `?actor=${changer.user.id}`);
  const entries = entriesIn(table);
  const newest = await cellOf(entries.first(), "Time")
    .locator("time")
    .getAttribute("datetime");
  const day = await page.evaluate(
    (at) => new Date(at ?? "").toLocaleDateString("sv"),
    newest,
  );
  const from = page.getByLabel("From", { exact: true });
  const to = page.getByLabel("To", { exact: true });

  await from.fill(day);
  await to.fill(day);
  await expect(page).toHaveURL(
    `/settings/admin/audit-log?actor=${changer.user.id}&from=${day}&to=${day}`,
  );
  await expect(cellOf(entries, "Type").first()).toHaveText("userUpdate");

  await from.fill("2020-01-01");
  await to.fill("2020-01-02");
  await expect(page).toHaveURL(
    `/settings/admin/audit-log?actor=${changer.user.id}&from=2020-01-01&to=2020-01-02`,
  );
  await expect(
    page.getByText("No audit entries match the filters"),
  ).toBeVisible();
  await expect(table).toHaveCount(0);
});

test("Hide sign-ins leaves out a person's successful sign-in and keeps their failed one, and turning it off shows both again", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const person = await newReader(api, project);
  await expect(
    signedInApi({
      email: person.credentials.email,
      password: "not their password at all",
    }),
  ).rejects.toThrow();
  await signIn(page, admin);
  const table = await openAuditLog(page, "?type=login");
  const theirs = entriesIn(table).filter({
    hasText: `email: ${person.credentials.email}`,
  });
  await expect(theirs).toHaveCount(2);
  await expect(cellOf(theirs.nth(0), "Metadata")).toContainText("Failure");
  await expect(cellOf(theirs.nth(0), "Actor")).toContainText("No actor");
  await expect(cellOf(theirs.nth(1), "Metadata")).toContainText("Success");
  await expect(cellOf(theirs.nth(1), "Actor")).toContainText(
    person.user.displayName,
  );

  const hideSignIns = page.getByRole("switch", { name: "Hide sign-ins" });
  await expect(hideSignIns).not.toBeChecked();
  await hideSignIns.click();
  await expect(hideSignIns).toBeChecked();
  await expect(page).toHaveURL(
    "/settings/admin/audit-log?type=login&hideSignIns=true",
  );
  await expect(theirs).toHaveCount(1);
  await expect(cellOf(theirs, "Metadata")).toContainText("Failure");
  await expect(cellOf(theirs, "Metadata")).toContainText(
    `userId: ${person.user.displayName} (@${person.user.handle})`,
  );

  await hideSignIns.click();
  await expect(hideSignIns).not.toBeChecked();
  await expect(page).toHaveURL("/settings/admin/audit-log?type=login");
  await expect(theirs).toHaveCount(2);
});

test("a URL with a malformed actor, type, or date, a repeated parameter, or a hideSignIns that is not true opens the page with that filter ignored, the switch off, and no such filter sent to the API", async ({
  page,
}) => {
  const { changer } = await aRoleChange();
  const sent: { filters: string[]; status: number }[] = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname !== "/api/v1/audit-entries") return;
    sent.push({
      filters: [...url.searchParams.keys()],
      status: response.status(),
    });
  });
  await signIn(page, admin);
  for (const search of [
    "?actor=bad&type=bogus&from=soon&to=2026-13-01&hideSignIns=no",
    "?hideSignIns=0",
    "?hideSignIns=false",
    `?actor=${changer.user.id}&actor=${changer.user.id}&from=2026-12-01&from=2026-12-02`,
  ]) {
    sent.length = 0;
    const table = await openAuditLog(page, search);
    await expect(entriesIn(table).first()).toBeVisible();
    await expect(
      page.getByRole("switch", { name: "Hide sign-ins" }),
    ).not.toBeChecked();
    await expect(page.getByLabel("Person", { exact: true })).toHaveValue("");
    await expect(page.getByRole("button", { name: /^Type / })).toHaveText(
      "All types",
    );
    await expect(page.getByLabel("From", { exact: true })).toHaveValue("");
    expect(sent).toEqual([{ filters: [], status: 200 }]);
  }
});

test("an actor in the URL who is not a person of the workspace shows as Unknown person in the Person filter, and All people removes the filter", async ({
  page,
}) => {
  await aRoleChange();
  const stranger = randomUUID();
  await signIn(page, admin);
  await page.goto(`/settings/admin/audit-log?actor=${stranger}`);
  const person = page.getByLabel("Person", { exact: true });
  await expect(person).toHaveValue(stranger);
  await expect(person.locator("option:checked")).toHaveText("Unknown person");
  await expect(
    page.getByText("No audit entries match the filters"),
  ).toBeVisible();

  await person.selectOption({ label: "All people" });
  await expect(page).toHaveURL("/settings/admin/audit-log");
  await expect(
    person.getByRole("option", { name: "Unknown person" }),
  ).toHaveCount(0);
  await expect(
    entriesIn(page.getByRole("table", { name: "Audit log" })).first(),
  ).toBeVisible();
});

function escaped(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("Load more retries a temporary error and focuses and announces rows added on the last page", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const changer = await newAdmin(api, project);
  const changesPerPerson = [
    { body: { role: "admin" }, shown: "role: admin" },
    { body: { deactivated: true }, shown: "deactivated: true" },
    { body: { deactivated: false }, shown: "deactivated: false" },
    { body: { role: "member" }, shown: "role: member" },
  ] as const;
  const oldestFirst: RegExp[] = [];
  for (let person = 0; person < 13; person++) {
    const changed = await newReader(api, project);
    for (const { body, shown } of changesPerPerson) {
      await changer.api.request(updateUserRoute, {
        params: { id: changed.user.id },
        body,
      });
      oldestFirst.push(
        new RegExp(
          `${shown}userId: ${escaped(`${changed.user.displayName} (@${changed.user.handle})`)}(IP:|$)`,
        ),
      );
    }
  }
  const newestFirst = oldestFirst.toReversed();
  expect(newestFirst).toHaveLength(52);
  await signIn(page, admin);
  const table = await openAuditLog(
    page,
    `?type=userUpdate&actor=${changer.user.id}`,
  );
  const entries = entriesIn(table);
  await expect(cellOf(entries, "Metadata")).toHaveText(
    newestFirst.slice(0, 50),
  );
  const loadMore = page.getByRole("button", { name: "Load more" });

  const laterPage = /\/api\/v1\/audit-entries\?.*cursor=/;
  await page.route(laterPage, (route) => route.fulfill({ status: 503 }));
  await loadMore.click();
  const failed = page.getByRole("alert");
  const tryAgain = failed.getByRole("button", { name: "Try again" });
  await expect(tryAgain).toBeVisible({ timeout: 15_000 });
  await expect(tryAgain).toBeFocused();
  await expect(entries).toHaveCount(50);

  await page.unroute(laterPage);
  await tryAgain.click();
  await expect(cellOf(entries, "Metadata")).toHaveText(newestFirst);
  await expect(failed).toHaveCount(0);
  await expect(loadMore).toHaveCount(0);
  await expect(entries.nth(50)).toBeFocused();
  await expect(page.getByText("2 entries added.")).toHaveAttribute(
    "aria-live",
    "polite",
  );
});

test("an empty last page keeps focus on the list", async ({ page }) => {
  await aRoleChange();
  await signIn(page, admin);
  await mockFirstPageWithCursor(page);
  await page.route(/\/api\/v1\/audit-entries\?.*cursor=/, (route) =>
    route.fulfill({ json: { data: [], nextCursor: null } }),
  );
  const table = await openAuditLog(page);
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(table).toBeFocused();
  await expect(page.getByText("0 entries added.")).toBeAttached();
});

for (const outcome of ["failure", "empty"] as const) {
  test(`focus follows the second consecutive load when it ends with ${outcome}`, async ({
    page,
  }) => {
    await aRoleChange();
    await signIn(page, admin);
    await mockFirstPageWithCursor(page);
    await page.route(/\/api\/v1\/audit-entries\?.*cursor=/, (route) => {
      const cursor = new URL(route.request().url()).searchParams.get("cursor");
      if (cursor === "expired")
        return route.fulfill({ json: { data: [], nextCursor: "second" } });
      return outcome === "failure"
        ? route.fulfill({ status: 503 })
        : route.fulfill({ json: { data: [], nextCursor: null } });
    });
    const table = await openAuditLog(page);
    await page.getByRole("button", { name: "Load more" }).click();
    await expect(page.getByText("0 entries added.")).toBeAttached();
    await page.getByRole("button", { name: "Load more" }).click();
    if (outcome === "failure")
      await expect(page.getByRole("button", { name: "Try again" })).toBeFocused(
        { timeout: 15_000 },
      );
    else await expect(table).toBeFocused();
  });
}

test("loading a page does not move focus away from the table", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  let firstEntry: Record<string, unknown> | undefined;
  let release = () => {};
  let started = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route("**/api/v1/audit-entries**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("cursor")) {
      const response = await fetchFromItsOwnAddress(route, page.context());
      const body = await response.json();
      firstEntry = body.data[0];
      await route.fulfill({
        response,
        json: { data: [firstEntry], nextCursor: "next" },
      });
      return;
    }
    started();
    await blocked;
    await route.fulfill({
      json: { data: [{ ...firstEntry, id: randomUUID() }], nextCursor: null },
    });
  });
  const table = await openAuditLog(page);
  await page.getByRole("button", { name: "Load more" }).click();
  await requested;
  await table.focus();
  release();
  await expect(page.getByText("1 entry added.")).toBeAttached();
  await expect(table).toBeFocused();
});

test("a denial during a pending filter navigation shows Not found", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  await openAuditLog(page);
  let release = () => {};
  let started = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route("**/api/v1/audit-entries**", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("hideSignIns"))
      return route.fallback();
    started();
    await blocked;
    await route.fallback().catch(() => {});
  });
  await page.route("**/api/v1/audit-entry-types**", (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "urn:resolay:problem:forbidden",
        title: "Not allowed",
        status: 403,
      },
    }),
  );
  try {
    await page.getByRole("switch", { name: "Hide sign-ins" }).click();
    await requested;
    await page.clock.setFixedTime(Date.now() + 31_000);
    await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
    await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole("table", { name: "Audit log" })).toHaveCount(0);
  } finally {
    release();
  }
});

for (const trigger of ["focus", "visibilitychange"] as const) {
  test(`access is revalidated on ${trigger} after a denial without navigation`, async ({
    page,
  }) => {
    await aRoleChange();
    await signIn(page, admin);
    await openAuditLog(page);
    let denied = true;
    let deniedResponses = 0;
    let denialFinished = () => {};
    const denialSettled = new Promise<void>((resolve) => {
      denialFinished = resolve;
    });
    let releaseTypes = () => {};
    let typesStarted = () => {};
    const blockedTypes = new Promise<void>((resolve) => {
      releaseTypes = resolve;
    });
    const requestedTypes = new Promise<void>((resolve) => {
      typesStarted = resolve;
    });
    await page.route("**/api/v1/audit-entry-types**", async (route) => {
      if (denied) return route.fallback();
      typesStarted();
      await blockedTypes;
      await route.fallback().catch(() => {});
    });
    await page.route("**/api/v1/audit-entries**", async (route) => {
      if (!denied) return route.fallback();
      await route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        json: {
          type: "urn:resolay:problem:forbidden",
          title: "Not allowed",
          status: 403,
        },
      });
      deniedResponses += 1;
      if (deniedResponses >= 2) denialFinished();
    });
    const deniedResponse = secondDeniedResponse(page, "/api/v1/audit-entries");
    const start = Date.now();
    await page.clock.setFixedTime(start + 31_000);
    await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
    await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible({
      timeout: 15_000,
    });
    await denialSettled;
    await (await deniedResponse).finished();
    await page.waitForLoadState("networkidle");
    denied = false;
    const recoveredEntries = page.waitForResponse(
      (response) =>
        response.url().includes("/api/v1/audit-entries") &&
        response.status() === 200,
    );
    try {
      await page.clock.setFixedTime(start + 62_000);
      await page.evaluate(
        `window.dispatchEvent(new Event(${JSON.stringify(trigger)}))`,
      );
      await requestedTypes;
      await expect(page.getByRole("table", { name: "Audit log" })).toHaveCount(
        0,
      );
    } finally {
      releaseTypes();
    }
    await recoveredEntries;
    const table = page.getByRole("table", { name: "Audit log" });
    await expect(table).toBeVisible();
    await expect(entriesIn(table).first()).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/admin\/audit-log/);
  });
}

test("focus rechecks the user after demotion and restores access on the same route", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  await openAuditLog(page);
  let demoted = true;
  let denied = true;
  let releaseMe = () => {};
  const blockedMe = new Promise<void>((resolve) => {
    releaseMe = resolve;
  });
  await page.context().route("**/api/v1/me", async (route) => {
    if (demoted) await blockedMe;
    const response = await fetchFromItsOwnAddress(route, page.context());
    const user = await response.json();
    await route.fulfill({
      response,
      json: { ...user, role: demoted ? "member" : "admin" },
    });
  });
  let deniedRequests = 0;
  let revalidationFinished = () => {};
  const revalidated = new Promise<void>((resolve) => {
    revalidationFinished = resolve;
  });
  await page.route("**/api/v1/audit-entries**", async (route) => {
    if (!denied) return route.fallback();
    await route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "urn:resolay:problem:forbidden",
        title: "Not allowed",
        status: 403,
      },
    });
    deniedRequests += 1;
    if (deniedRequests >= 2) revalidationFinished();
  });
  const deniedResponse = secondDeniedResponse(page, "/api/v1/audit-entries");
  const start = Date.now();
  await page.clock.setFixedTime(start + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  try {
    await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible({
      timeout: 15_000,
    });
    await revalidated;
    await (await deniedResponse).finished();
  } finally {
    releaseMe();
  }
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await expect(
    page.getByRole("link", { name: "Audit log", exact: true }),
  ).toHaveCount(0);
  await page.clock.setFixedTime(start + 62_000);
  demoted = false;
  denied = false;
  const recoveredEntries = page.waitForResponse(
    (response) =>
      response.url().includes("/api/v1/audit-entries") &&
      response.status() === 200,
  );
  await page.evaluate('window.dispatchEvent(new Event("focus"))');
  await recoveredEntries;
  const table = page.getByRole("table", { name: "Audit log" });
  await expect(table).toBeVisible();
  await expect(entriesIn(table).first()).toBeVisible();
  await expect(page).toHaveURL(/\/settings\/admin\/audit-log/);
});

test("a background refresh failure offers a retry while showing the previous rows", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  const table = await openAuditLog(page);
  await page.route("**/api/v1/audit-entries**", (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await expect(
    page.getByRole("alert").getByRole("button", { name: "Try again" }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(entriesIn(table).first()).toBeVisible();
  await page.unroute("**/api/v1/audit-entries**");
  await page
    .getByRole("alert")
    .getByRole("button", { name: "Try again" })
    .click();
  await expect(table).toBeFocused();
});

test("a supporting read denial stays hidden until access is restored", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  let denied = true;
  let deniedResponses = 0;
  let denialFinished = () => {};
  const denialSettled = new Promise<void>((resolve) => {
    denialFinished = resolve;
  });
  await page.route("**/api/v1/users**", async (route) => {
    if (!denied) return route.fallback();
    await route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "urn:resolay:problem:forbidden",
        title: "Not allowed",
        status: 403,
      },
    });
    deniedResponses += 1;
    if (deniedResponses >= 2) denialFinished();
  });
  const deniedResponse = secondDeniedResponse(page, "/api/v1/users");
  await page.goto("/settings/admin/audit-log");
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await denialSettled;
  await (await deniedResponse).finished();
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  denied = false;
  const recoveredUsers = page.waitForResponse(
    (response) =>
      response.url().includes("/api/v1/users") && response.status() === 200,
  );
  await page.evaluate('window.dispatchEvent(new Event("focus"))');
  await recoveredUsers;
  await expect(
    page.getByRole("heading", { name: "Audit log", level: 1 }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    entriesIn(page.getByRole("table", { name: "Audit log" })).first(),
  ).toBeVisible();
});

test("a different signed-in admin can open the audit log after entry types were denied", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  let switched = false;
  let deniedResponses = 0;
  let denialFinished = () => {};
  const denialSettled = new Promise<void>((resolve) => {
    denialFinished = resolve;
  });
  const secondId = randomUUID();
  await page.context().route("**/api/v1/me", async (route) => {
    const response = await fetchFromItsOwnAddress(route, page.context());
    const user = await response.json();
    await route.fulfill({
      response,
      json: switched ? { ...user, id: secondId } : user,
    });
  });
  await page.route("**/api/v1/audit-entry-types**", async (route) => {
    if (switched) return route.fallback();
    await route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "urn:resolay:problem:forbidden",
        title: "Not allowed",
        status: 403,
      },
    });
    deniedResponses += 1;
    if (deniedResponses >= 2) denialFinished();
  });
  const deniedResponse = secondDeniedResponse(
    page,
    "/api/v1/audit-entry-types",
  );
  await page.goto("/settings/admin/audit-log");
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await denialSettled;
  await (await deniedResponse).finished();
  switched = true;
  const recoveredTypes = page.waitForResponse(
    (response) =>
      response.url().includes("/api/v1/audit-entry-types") &&
      response.status() === 200,
  );
  await page.clock.setFixedTime(Date.now() + 62_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await recoveredTypes;
  await expect(
    page.getByRole("heading", { name: "Audit log", level: 1 }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(
    entriesIn(page.getByRole("table", { name: "Audit log" })).first(),
  ).toBeVisible();
});

test("a failed background refresh moves focus from Load more to Try again", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  await mockFirstPageWithCursor(page);
  await openAuditLog(page);
  const loadMore = page.getByRole("button", { name: "Load more" });
  await loadMore.focus();
  await page.route("**/api/v1/audit-entries**", (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await expect(page.getByRole("button", { name: "Try again" })).toBeFocused({
    timeout: 15_000,
  });
});

test("a failed first-page reload offers a focused retry", async ({ page }) => {
  await aRoleChange();
  await signIn(page, admin);
  await mockFirstPageWithCursor(page);
  let failFirst = false;
  await page.route("**/api/v1/audit-entries**", (route) => {
    if (new URL(route.request().url()).searchParams.has("cursor"))
      return route.fulfill({
        status: 400,
        contentType: "application/problem+json",
        json: cursorProblem,
      });
    if (failFirst) return route.fulfill({ status: 503 });
    return route.fallback();
  });
  await openAuditLog(page);
  await page.getByRole("button", { name: "Load more" }).click();
  const reload = page.getByRole("button", { name: "Reload from first page" });
  await expect(reload).toBeVisible();
  failFirst = true;
  await reload.click();
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeFocused({ timeout: 15_000 });
  failFirst = false;
  await retry.click();
  await expect(page.getByRole("table", { name: "Audit log" })).toBeFocused();
});

test("a late further page is not shown or announced for a different filter", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  const delayedId = randomUUID();
  let firstEntry: Record<string, unknown> | undefined;
  let release = () => {};
  let started = () => {};
  let finished = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  const completed = new Promise<void>((resolve) => {
    finished = resolve;
  });
  await page.route("**/api/v1/audit-entries**", async (route) => {
    if (new URL(route.request().url()).searchParams.has("cursor")) {
      started();
      await blocked;
      await route
        .fulfill({
          json: {
            data: [
              {
                ...firstEntry,
                id: delayedId,
                metadata: { outcome: "success", marker: "late row" },
              },
            ],
            nextCursor: null,
          },
        })
        .catch(() => {});
      finished();
      return;
    }
    const response = await fetchFromItsOwnAddress(route, page.context());
    const body = await response.json();
    firstEntry = body.data[0];
    await route.fulfill({
      response,
      json: { ...body, data: [firstEntry], nextCursor: "next" },
    });
  });
  await openAuditLog(page);
  await page.getByRole("button", { name: "Load more" }).click();
  await requested;
  try {
    await page.getByRole("switch", { name: "Hide sign-ins" }).click();
    await expect(page).toHaveURL(/hideSignIns=true/);
    await expect(
      entriesIn(page.getByRole("table", { name: "Audit log" })).first(),
    ).toBeVisible();
  } finally {
    release();
  }
  await completed;
  await page.evaluate(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  );
  await expect(page.locator(`[data-entry-id="${delayedId}"]`)).toHaveCount(0);
  await expect(
    page
      .getByRole("table", { name: "Audit log" })
      .locator("../..")
      .locator('[aria-live="polite"]'),
  ).toHaveText("");
});

async function mockFirstPageWithCursor(page: Page) {
  await page.route("**/api/v1/audit-entries**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("cursor")) return route.fallback();
    const response = await fetchFromItsOwnAddress(route, page.context());
    const body = await response.json();
    await route.fulfill({
      response,
      json: { ...body, data: body.data.slice(0, 1), nextCursor: "expired" },
    });
  });
}

const cursorProblem = {
  type: "urn:resolay:problem:validation",
  title: "Request validation failed",
  status: 400,
  errors: [{ in: "query", pointer: "/cursor", detail: "Unknown cursor." }],
};

test("an expired cursor during a background refresh offers a first-page reload", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  let firstEntry: Record<string, unknown> | undefined;
  let expired = false;
  await page.route("**/api/v1/audit-entries**", async (route) => {
    if (new URL(route.request().url()).searchParams.has("cursor")) {
      if (expired)
        return route.fulfill({
          status: 400,
          contentType: "application/problem+json",
          json: cursorProblem,
        });
      return route.fulfill({
        json: { data: [{ ...firstEntry, id: randomUUID() }], nextCursor: null },
      });
    }
    const response = await fetchFromItsOwnAddress(route, page.context());
    const body = await response.json();
    firstEntry = body.data[0];
    await route.fulfill({
      response,
      json: { ...body, data: [firstEntry], nextCursor: "next" },
    });
  });
  const table = await openAuditLog(page);
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByText("1 entry added.")).toBeAttached();
  expired = true;
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  const reload = page.getByRole("button", { name: "Reload from first page" });
  await expect(reload).toBeVisible({ timeout: 15_000 });
  await reload.click();
  await expect(table).toBeFocused();
});

test("the last Load more page focuses the first added row and announces its count", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  let firstEntry: Record<string, unknown> | undefined;
  await page.route("**/api/v1/audit-entries**", async (route) => {
    if (new URL(route.request().url()).searchParams.has("cursor")) {
      await route.fulfill({
        json: { data: [{ ...firstEntry, id: randomUUID() }], nextCursor: null },
      });
      return;
    }
    const response = await fetchFromItsOwnAddress(route, page.context());
    const body = await response.json();
    firstEntry = body.data[0];
    await route.fulfill({
      response,
      json: { ...body, data: [firstEntry], nextCursor: "next" },
    });
  });
  const table = await openAuditLog(page);
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(entriesIn(table)).toHaveCount(2);
  await expect(entriesIn(table).nth(1)).toBeFocused();
  await expect(page.getByText("1 entry added.")).toHaveAttribute(
    "aria-live",
    "polite",
  );
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
});

test("an expired cursor reloads the first page with the current filters", async ({
  page,
}) => {
  const { changer } = await aRoleChange();
  await signIn(page, admin);
  await mockFirstPageWithCursor(page);
  await page.route(/\/api\/v1\/audit-entries\?.*cursor=/, (route) =>
    route.fulfill({
      status: 400,
      contentType: "application/problem+json",
      json: cursorProblem,
    }),
  );
  const table = await openAuditLog(page, `?actor=${changer.user.id}`);
  await page.getByRole("button", { name: "Load more" }).click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("The list changed");
  await expect(alert.getByRole("button", { name: "Try again" })).toHaveCount(0);
  const firstPage = page.waitForResponse(
    (response) =>
      response.url().includes("audit-entries") &&
      !response.url().includes("cursor=") &&
      response.url().includes(changer.user.id),
  );
  await alert.getByRole("button", { name: "Reload from first page" }).click();
  await firstPage;
  await expect(entriesIn(table)).toHaveCount(1);
  await expect(alert).toHaveCount(0);
});

test("Load more stays focusable and ignores clicks during a background refresh", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  await mockFirstPageWithCursor(page);
  await openAuditLog(page);
  let release: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started: (() => void) | undefined;
  const requestStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route("**/api/v1/audit-entries**", async (route) => {
    started?.();
    await blocked;
    await route.fallback();
  });
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await requestStarted;
  try {
    const loadMore = page.getByRole("button", { name: "Load more" });
    await loadMore.focus();
    await expect(loadMore).toHaveAttribute("aria-disabled", "true");
    await loadMore.dispatchEvent("click");
    await expect(loadMore).toBeFocused();
  } finally {
    release?.();
  }
  await expect(page.getByRole("button", { name: "Load more" })).toHaveAttribute(
    "aria-disabled",
    "false",
  );
});

test("quick type toggles use the latest URL while requests are slow", async ({
  page,
}) => {
  await aRoleChange();
  await signIn(page, admin);
  await openAuditLog(page);
  await page.route("**/api/v1/audit-entries**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.fallback();
  });
  await page.getByRole("button", { name: /^Type / }).click();
  const menu = page.getByRole("menu", { name: "Type" });
  await menu
    .getByRole("menuitemcheckbox", { name: "login", exact: true })
    .click();
  await menu
    .getByRole("menuitemcheckbox", { name: "userUpdate", exact: true })
    .click();
  await expect(page).toHaveURL(/type=login%2CuserUpdate/);
  await menu
    .getByRole("menuitemcheckbox", { name: "login", exact: true })
    .click();
  await menu
    .getByRole("menuitemcheckbox", { name: "login", exact: true })
    .click();
  await expect(page).toHaveURL(/type=login%2CuserUpdate/);
});

test("an uppercase actor UUID selects the matching person", async ({
  page,
}) => {
  const { changer } = await aRoleChange();
  await signIn(page, admin);
  await openAuditLog(page, `?actor=${changer.user.id.toUpperCase()}`);
  await expect(page.getByLabel("Person", { exact: true })).toHaveValue(
    changer.user.id,
  );
});

for (const stage of ["initial load", "refresh", "Load more"] as const) {
  test(`a 403 on ${stage} hides audit rows and refreshes permissions`, async ({
    page,
  }) => {
    await aRoleChange();
    await signIn(page, admin);
    if (stage !== "initial load") {
      await mockFirstPageWithCursor(page);
      const table = await openAuditLog(page);
      await expect(entriesIn(table)).toHaveCount(1);
    }
    let permissionRequests = 0;
    let requestsBeforeForbidden: number | undefined;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/me")
        permissionRequests += 1;
    });
    await page.route("**/api/v1/audit-entries**", async (route) => {
      requestsBeforeForbidden ??= permissionRequests;
      await route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        json: {
          type: "urn:resolay:problem:forbidden",
          title: "Not allowed",
          status: 403,
        },
      });
    });
    if (stage === "initial load") await page.goto("/settings/admin/audit-log");
    else if (stage === "Load more")
      await page.getByRole("button", { name: "Load more" }).click();
    else {
      await page.clock.setFixedTime(Date.now() + 31_000);
      await page.evaluate(
        'window.dispatchEvent(new Event("visibilitychange"))',
      );
    }
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
    await expect(page.getByRole("table", { name: "Audit log" })).toHaveCount(0);
    if (stage === "Load more")
      await expect(
        page.getByRole("heading", { name: "Not found" }).locator("../.."),
      ).toBeFocused();
    await expect
      .poll(() => permissionRequests)
      .toBeGreaterThan(requestsBeforeForbidden ?? Number.POSITIVE_INFINITY);
  });
}

for (const resource of ["audit-entries", "audit-entry-types"] as const) {
  test(`a 403 from ${resource} hides rows cached for every filter`, async ({
    page,
  }) => {
    await aRoleChange();
    await signIn(page, admin);
    await openAuditLog(page);
    await page.getByRole("switch", { name: "Hide sign-ins" }).click();
    await expect(page).toHaveURL(/hideSignIns=true/);
    await page.route(`**/api/v1/${resource}**`, (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        json: {
          type: "urn:resolay:problem:forbidden",
          title: "Not allowed",
          status: 403,
        },
      }),
    );
    await page.clock.setFixedTime(Date.now() + 31_000);
    await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
    await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible({
      timeout: 15_000,
    });
    let release = () => {};
    let started = () => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested = new Promise<void>((resolve) => {
      started = resolve;
    });
    await page.route("**/api/v1/audit-entries**", async (route) => {
      if (new URL(route.request().url()).searchParams.has("hideSignIns"))
        return route.fallback();
      started();
      await blocked;
      await route.fallback().catch(() => {});
    });
    try {
      await page.getByRole("link", { name: "Audit log", exact: true }).click();
      await requested;
      await expect(page.getByRole("table", { name: "Audit log" })).toHaveCount(
        0,
      );
      await expect(
        page.getByRole("heading", { name: "Not found" }),
      ).toBeVisible();
    } finally {
      release();
    }
  });
}

test("a member's settings have no Audit log item, and the Audit log URL shows Not found inside the settings without asking for audit entries", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const member = await newReader(api, project);
  const auditRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/audit-")) auditRequests.push(pathname);
  });
  await signIn(page, member.credentials);
  const nav = await openSettings(page);
  await expect(nav.getByRole("link", { name: "Audit log" })).toHaveCount(0);

  await page.goto("/settings/admin/audit-log?type=login");
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(nav).toBeVisible();
  expect(auditRequests).toEqual([]);
});

test("at 390 pixels wide the Audit log page does not scroll sideways, and its table and type menu fit the screen", async ({
  page,
}) => {
  const { changer } = await aRoleChange();
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, admin);
  const table = await openAuditLog(page, `?actor=${changer.user.id}`);
  await expect(entriesIn(table)).toHaveCount(3);
  await expect(
    cellOf(entriesIn(table).first(), "Metadata").getByText(/^IP:/),
  ).toBeVisible();
  await expect(table.getByText(/user agent/i)).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  expect(
    await table.evaluate(
      (element) =>
        element.parentElement !== null &&
        element.parentElement.scrollWidth <= element.parentElement.clientWidth,
    ),
  ).toBe(true);

  await page.getByRole("button", { name: /^Type / }).click();
  const box = await page.getByRole("menu").boundingBox();
  expect(box !== null && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await expectNoHorizontalScroll(page);
});
