import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import AxeBuilder from "@axe-core/playwright";
import {
  createAgentRoute,
  createWebhookRoute,
  deleteWebhookRoute,
  problemType,
  setAgentWebhookRoute,
  updateWebhookRoute,
  type WebhookCustomHeaderInput,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { expectFocusShown, moveFocusTo } from "./acceptance/keyboard.ts";
import { answered, signedInApi } from "./api.ts";
import { admin } from "./instance.ts";
import { inThePageOrItsFields } from "./key-tables.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openSettings } from "./workspace-menu.ts";

test.use({
  ...unrecorded,
  permissions: ["clipboard-read", "clipboard-write"],
});

async function startReceiver() {
  const received: { path: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      received.push({ path: request.url ?? "", headers: request.headers });
      response.writeHead(204).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    received,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function pausedWebhook(
  api: Client,
  body: {
    url: string;
    description?: string;
    customHeaders?: WebhookCustomHeaderInput[];
  },
) {
  const created = await api.request(createWebhookRoute, { body });
  return api.request(updateWebhookRoute, {
    params: { id: created.id },
    body: { disabledReason: "paused" },
  });
}

async function copiedSecret(page: Page) {
  const shown = page.getByRole("status", { name: "Signing secret" });
  await expect(shown).toContainText(/whsec_\S+/);
  const button = shown.getByRole("button", { name: "Copy signing secret" });
  await button.click();
  await expect(button).toHaveText("Copied");
  const copied = await page.evaluate<string>("navigator.clipboard.readText()");
  await expect(shown.locator("code")).toHaveText(copied);
  return copied;
}

test("an admin creates a webhook to a local receiver and sees its signing secret once, a ping is delivered, the webhook is disabled and enabled again, edited, its secret rotated, a range replayed, and it is deleted", async ({
  page,
}) => {
  const receiver = await startReceiver();
  try {
    const suffix = randomBytes(3).toString("hex");
    const label = `Deploys ${suffix}`;
    const url = `${receiver.origin}/hooks/${suffix}`;
    await signIn(page, admin);
    const nav = await openSettings(page);
    await nav.getByRole("link", { name: "Webhooks", exact: true }).click();
    await expect(page).toHaveURL("/settings/admin/webhooks");
    await expect(
      page.getByRole("heading", { name: "Webhooks", level: 1 }),
    ).toBeVisible();

    const webhooks = page.getByRole("region", { name: "Webhooks" });
    await webhooks.getByRole("button", { name: "New webhook" }).click();
    const form = page.getByRole("form", { name: "New webhook" });
    await expect(form.getByRole("group", { name: "Teams" })).toBeVisible();
    await expect(
      form.getByText(
        "None checked sends the events of every team, and events outside teams.",
      ),
    ).toBeVisible();
    await form.getByRole("textbox", { name: "Label" }).fill(label);
    await form.getByRole("textbox", { name: "URL" }).fill(url);
    await form.getByRole("checkbox", { name: /^Tasks / }).check();
    await form.getByRole("checkbox", { name: /^Teams / }).check();
    const creation = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/v1/webhooks",
    );
    await form.getByRole("button", { name: "Create webhook" }).click();
    expect((await creation).postDataJSON().filter.types).toContain("project.*");
    const firstSecret = await copiedSecret(page);

    const listed = webhooks
      .getByRole("list", { name: "Webhooks" })
      .getByRole("listitem")
      .filter({ hasText: label });
    await expect(listed).toContainText(url);
    await expect(listed).toContainText(admin.displayName);
    await expect(listed).toContainText("Enabled");

    await webhooks.getByRole("link", { name: `Open ${label}` }).click();
    await expect(page).toHaveURL(/\/settings\/admin\/webhooks\/[0-9a-f-]{36}$/);
    await expect(
      page.getByRole("heading", { name: label, level: 1 }),
    ).toBeVisible();
    await expect(
      nav.getByRole("link", { name: "Webhooks", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(page.getByText(firstSecret)).toHaveCount(0);

    const deliveries = page.getByRole("region", { name: "Deliveries" });
    await deliveries.getByRole("button", { name: "Send ping" }).click();
    const queued = deliveries.getByRole("status");
    await expect(queued).toHaveText(/^Ping queued as event \d+\.$/);
    const seq = (await queued.textContent())?.match(/\d+/)?.[0] ?? "";
    const pinged = deliveries
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: seq, exact: true }) });
    await expect(pinged).toContainText("Succeeded", { timeout: 20_000 });
    expect(receiver.received.map(({ path }) => path)).toContain(
      `/hooks/${suffix}`,
    );
    expect(receiver.received[0]?.headers["webhook-signature"]).toMatch(/^v1,/);

    const enabled = page.getByRole("switch", { name: "Enabled" });
    await expect(enabled).toHaveAttribute("aria-checked", "true");
    await enabled.click();
    await expect(enabled).toHaveAttribute("aria-checked", "false");
    await page.reload();
    await expect(enabled).toHaveAttribute("aria-checked", "false");
    await enabled.click();
    await expect(enabled).toHaveAttribute("aria-checked", "true");

    const edit = page.getByRole("form", { name: "Edit webhook" });
    await expect(edit.getByRole("checkbox", { name: /^Tasks / })).toBeChecked();
    await edit.getByRole("textbox", { name: "Label" }).fill(`${label} renamed`);
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit.getByRole("status")).toHaveText("Saved.");
    await expect(
      page.getByRole("heading", { name: `${label} renamed`, level: 1 }),
    ).toBeVisible();

    await page
      .getByRole("region", { name: "Signing secret" })
      .getByRole("button", { name: "Rotate secret" })
      .click();
    const rotate = page.getByRole("dialog", { name: "Rotate signing secret" });
    await expect(rotate).toContainText(
      "For 24 hours the old secret also signs deliveries when the server can open it.",
    );
    await rotate.getByRole("button", { name: "Rotate secret" }).click();
    await expect(rotate).toHaveCount(0);
    const rotatedSecret = await copiedSecret(page);
    expect(rotatedSecret).not.toBe(firstSecret);
    await expect(
      page.getByRole("status", { name: "Signing secret" }),
    ).toContainText(
      "For the next 24 hours the old secret also signs deliveries when the server can open it.",
    );

    await deliveries.getByRole("button", { name: "Replay…" }).click();
    const replay = page.getByRole("dialog", { name: "Replay deliveries" });
    await replay.getByLabel("From event").fill(seq);
    await replay.getByLabel("To event").fill(seq);
    await replay.getByRole("button", { name: "Replay", exact: true }).click();
    await expect(replay).toHaveCount(0);
    await expect(deliveries.getByRole("status")).toHaveText(
      "Replay queued 1 delivery.",
    );
    await expect(pinged).toContainText("Succeeded", { timeout: 20_000 });

    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "Delete webhook" });
    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(page).toHaveURL("/settings/admin/webhooks");
    await expect(
      page.getByRole("listitem").filter({ hasText: label }),
    ).toHaveCount(0);
  } finally {
    receiver.close();
  }
});

test("replaying from an event retention already removed offers to start from the oldest event the server kept", async ({
  page,
}) => {
  const suffix = randomBytes(3).toString("hex");
  const api = await signedInApi(admin);
  const webhook = await pausedWebhook(api, {
    url: `http://127.0.0.1:9/pruned/${suffix}`,
    description: `Pruned ${suffix}`,
  });
  await page.route(`**/api/v1/webhooks/${webhook.id}/replay`, (route) =>
    route.fulfill({
      status: 410,
      contentType: "application/problem+json",
      body: JSON.stringify({
        type: problemType("events-pruned"),
        title: "Retention already pruned the requested events",
        status: 410,
        oldestSeq: 4321,
      }),
    }),
  );
  await signIn(page, admin);
  await page.goto(`/settings/admin/webhooks/${webhook.id}`);
  await page.getByRole("button", { name: "Replay…" }).click();
  const replay = page.getByRole("dialog", { name: "Replay deliveries" });
  await replay.getByLabel("From event").fill("1");
  await replay.getByRole("button", { name: "Replay", exact: true }).click();
  await expect(replay.getByRole("alert")).toContainText(
    "Retention removed the events before event 4321.",
  );
  await replay.getByRole("button", { name: "Start from event 4321" }).click();
  await expect(replay.getByLabel("From event")).toHaveValue("4321");
  await expect(replay.getByRole("alert")).toHaveCount(0);
});

const urlChangeWarning =
  "Changing the URL removes the stored headers. Enter them again with Replace headers to keep sending them.";

const webhookPath = /^\/api\/v1\/webhooks(\/[0-9a-f-]{36})?$/;

function webhookWrite(page: Page, method: "POST" | "PATCH") {
  return page.waitForRequest(
    (request) =>
      request.method() === method &&
      webhookPath.test(new URL(request.url()).pathname),
  );
}

function webhookWritesSeen(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() !== "GET" &&
      webhookPath.test(new URL(request.url()).pathname)
    ) {
      seen.push(`${request.method()} ${request.url()}`);
    }
  });
  return seen;
}

function headerRow(headers: Locator, number: number) {
  return headers.getByRole("group", { name: `Header ${number}` });
}

async function headerEditorViolations(page: Page, form: string) {
  const { violations } = await new AxeBuilder({ page })
    .setLegacyMode()
    .include(
      `form[aria-label="${form}"] fieldset:has(input[name="customHeaderName"])`,
    )
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return violations.flatMap((violation) =>
    violation.nodes.map(
      (node) => `${violation.id} at ${node.target.join(" ")}`,
    ),
  );
}

test("an admin adds custom headers to a new webhook from the keyboard, the shared rules refuse a reserved name before sending, a ping carries the headers, and the webhook shows their names but never their values", async ({
  page,
}) => {
  const receiver = await startReceiver();
  const api = await signedInApi(admin);
  let created: string | undefined;
  try {
    const suffix = randomBytes(3).toString("hex");
    const label = `Headers ${suffix}`;
    const token = `fake-token-${suffix}`;
    const tenant = `fake-tenant-${suffix}`;
    await signIn(page, admin);
    await page.goto("/settings/admin/webhooks");
    await page.getByRole("button", { name: "New webhook" }).click();
    const form = page.getByRole("form", { name: "New webhook" });
    const headers = form.getByRole("group", { name: "Custom headers" });
    await expect(headers).toContainText(
      "Sent with every delivery. Each value is stored encrypted and never shown again.",
    );
    await form.getByRole("textbox", { name: "Label" }).fill(label);
    await form
      .getByRole("textbox", { name: "URL" })
      .fill(`${receiver.origin}/hooks/${suffix}`);

    const add = headers.getByRole("button", { name: "Add header" });
    await moveFocusTo(page, "Tab", add);
    await page.keyboard.press("Enter");
    const first = headerRow(headers, 1);
    await expectFocusShown(page, first.getByLabel("Name"));
    await page.keyboard.type("X-Fake-Token");
    await page.keyboard.press("Tab");
    const firstValue = first.getByLabel("Value");
    await expectFocusShown(page, firstValue);
    await expect(firstValue).toHaveAttribute("type", "password");
    await page.keyboard.type(token);
    await page.keyboard.press("Tab");
    await expectFocusShown(
      page,
      first.getByRole("button", { name: "Remove header 1" }),
    );
    await page.keyboard.press("Tab");
    await expectFocusShown(page, add);
    await page.keyboard.press("Enter");
    const second = headerRow(headers, 2);
    await expectFocusShown(page, second.getByLabel("Name"));
    await page.keyboard.type("Content-Type");
    await page.keyboard.press("Tab");
    await page.keyboard.type(tenant);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    const third = headerRow(headers, 3);
    await expectFocusShown(page, third.getByLabel("Name"));
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expectFocusShown(
      page,
      third.getByRole("button", { name: "Remove header 3" }),
    );
    await page.keyboard.press("Enter");
    await expect(third).toHaveCount(0);
    await expectFocusShown(page, add);

    const sent = webhookWritesSeen(page);
    await form.getByRole("button", { name: "Create webhook" }).click();
    await expect(second.getByLabel("Name")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await expect(second).toContainText("The server sets this header itself.");
    expect(sent, "the refused headers never left the browser").toEqual([]);
    expect(await headerEditorViolations(page, "New webhook")).toEqual([]);

    await second.getByLabel("Name").fill("X-Tenant");
    const creation = webhookWrite(page, "POST");
    const createdAnswer = answered(page, "POST", /^\/api\/v1\/webhooks$/);
    await form.getByRole("button", { name: "Create webhook" }).click();
    expect((await creation).postDataJSON().customHeaders).toEqual([
      { name: "X-Fake-Token", value: token },
      { name: "X-Tenant", value: tenant },
    ]);
    created = (await (await createdAnswer).json()).id;
    await expect(
      page.getByRole("status", { name: "Signing secret" }),
    ).toContainText(/whsec_\S+/);

    await page.getByRole("link", { name: `Open ${label}` }).click();
    const edit = page.getByRole("form", { name: "Edit webhook" });
    const shown = edit.getByRole("group", { name: "Custom headers" });
    const stored = shown.getByRole("list", { name: "Stored headers" });
    await expect(stored.getByRole("listitem")).toHaveCount(2);
    await expect(stored).toContainText("X-Fake-Token");
    await expect(stored).toContainText("X-Tenant");
    await expect(shown).toContainText(
      "Sent with every delivery. Their values are stored encrypted and never shown.",
    );
    await expect(shown.getByLabel("Value")).toHaveCount(0);
    for (const value of [token, tenant]) {
      expect(
        await inThePageOrItsFields(page, value),
        "the page holds no header value",
      ).toBe(false);
    }

    const deliveries = page.getByRole("region", { name: "Deliveries" });
    await deliveries.getByRole("button", { name: "Send ping" }).click();
    const queued = deliveries.getByRole("status");
    await expect(queued).toHaveText(/^Ping queued as event \d+\.$/);
    const seq = (await queued.textContent())?.match(/\d+/)?.[0] ?? "";
    await expect(
      deliveries
        .getByRole("row")
        .filter({ has: page.getByRole("cell", { name: seq, exact: true }) }),
    ).toContainText("Succeeded", { timeout: 20_000 });
    const ping = receiver.received.find(
      ({ path }) => path === `/hooks/${suffix}`,
    );
    expect(ping?.headers["x-fake-token"]).toBe(token);
    expect(ping?.headers["x-tenant"]).toBe(tenant);

    const saving = webhookWrite(page, "PATCH");
    await edit.getByRole("textbox", { name: "Label" }).fill(`${label} renamed`);
    await edit.getByRole("button", { name: "Save" }).click();
    expect((await saving).postDataJSON()).not.toHaveProperty("customHeaders");
    await expect(edit.getByRole("status")).toHaveText("Saved.");
    await expect(stored.getByRole("listitem")).toHaveCount(2);
  } finally {
    receiver.close();
    if (created !== undefined) {
      await api.request(deleteWebhookRoute, { params: { id: created } });
    }
  }
});

test("replacing a webhook's custom headers checks them before sending and closes the editor once saved, and removing them sends an empty list", async ({
  page,
}) => {
  const suffix = randomBytes(3).toString("hex");
  const replaced = `fake-new-${suffix}`;
  const api = await signedInApi(admin);
  const webhook = await pausedWebhook(api, {
    url: `http://127.0.0.1:9/replace/${suffix}`,
    description: `Replace ${suffix}`,
    customHeaders: [{ name: "X-Old", value: `fake-old-${suffix}` }],
  });
  await signIn(page, admin);
  await page.goto(`/settings/admin/webhooks/${webhook.id}`);
  const edit = page.getByRole("form", { name: "Edit webhook" });
  const headers = edit.getByRole("group", { name: "Custom headers" });
  const stored = headers.getByRole("list", { name: "Stored headers" });
  await expect(stored).toHaveText("X-Old");

  await headers.getByRole("button", { name: "Replace headers" }).click();
  await expect(stored).toHaveCount(0);
  await expect(headers).toContainText(
    "Saving replaces the stored headers with these.",
  );
  const row = headerRow(headers, 1);
  await expect(row.getByLabel("Name")).toBeFocused();
  await row.getByLabel("Name").fill("X-New");
  await row.getByLabel("Value").fill(` ${replaced}`);
  const sent = webhookWritesSeen(page);
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(row.getByLabel("Value")).toHaveAttribute("aria-invalid", "true");
  await expect(row).toContainText(
    "A header value has printable ASCII characters only, with no line break and no space at either end.",
  );
  expect(sent, "the refused value never left the browser").toEqual([]);

  await row.getByLabel("Value").fill(replaced);
  const replacing = webhookWrite(page, "PATCH");
  await edit.getByRole("button", { name: "Save" }).click();
  expect((await replacing).postDataJSON().customHeaders).toEqual([
    { name: "X-New", value: replaced },
  ]);
  await expect(edit.getByRole("status")).toHaveText("Saved.");
  await expect(stored).toHaveText("X-New");
  await expect(headers.getByLabel("Value")).toHaveCount(0);
  expect(
    await inThePageOrItsFields(page, replaced),
    "the saved value left the page",
  ).toBe(false);

  await headers.getByRole("button", { name: "Remove headers" }).click();
  await expect(headers).toContainText("Saving removes the stored headers.");
  const keep = headers.getByRole("button", { name: "Keep current headers" });
  await expect(keep).toBeFocused();
  await keep.click();
  await expect(stored).toHaveText("X-New");
  await expect(
    headers.getByRole("button", { name: "Replace headers" }),
  ).toBeFocused();

  await headers.getByRole("button", { name: "Remove headers" }).click();
  const removing = webhookWrite(page, "PATCH");
  await edit.getByRole("button", { name: "Save" }).click();
  expect((await removing).postDataJSON().customHeaders).toEqual([]);
  await expect(edit.getByRole("status")).toHaveText("Saved.");
  await expect(stored).toHaveCount(0);
  await expect(
    headers.getByRole("button", { name: "Add header" }),
  ).toBeVisible();
});

test("changing the URL of a webhook with custom headers warns before saving that the headers are removed, unless they are entered again", async ({
  page,
}) => {
  const suffix = randomBytes(3).toString("hex");
  const url = `http://127.0.0.1:9/kept/${suffix}`;
  const moved = `http://127.0.0.1:9/moved/${suffix}`;
  const api = await signedInApi(admin);
  const webhook = await pausedWebhook(api, {
    url,
    description: `Moved ${suffix}`,
    customHeaders: [{ name: "X-Kept", value: `fake-kept-${suffix}` }],
  });
  await signIn(page, admin);
  await page.goto(`/settings/admin/webhooks/${webhook.id}`);
  const edit = page.getByRole("form", { name: "Edit webhook" });
  const headers = edit.getByRole("group", { name: "Custom headers" });
  const stored = headers.getByRole("list", { name: "Stored headers" });
  const warning = headers.getByRole("alert");
  const urlField = edit.getByRole("textbox", { name: "URL" });
  await expect(stored).toHaveText("X-Kept");
  await expect(warning).toHaveCount(0);

  await urlField.fill(moved);
  await expect(warning).toHaveText(urlChangeWarning);
  await urlField.fill(url);
  await expect(warning).toHaveCount(0);
  await urlField.fill(moved);
  await headers.getByRole("button", { name: "Replace headers" }).click();
  await expect(warning).toHaveCount(0);
  await headers.getByRole("button", { name: "Keep current headers" }).click();
  await expect(warning).toHaveText(urlChangeWarning);

  const saving = webhookWrite(page, "PATCH");
  await edit.getByRole("button", { name: "Save" }).click();
  const body = (await saving).postDataJSON();
  expect(body.url).toBe(moved);
  expect(body).not.toHaveProperty("customHeaders");
  await expect(edit.getByRole("status")).toHaveText("Saved.");
  await expect(stored).toHaveCount(0);
  await expect(warning).toHaveCount(0);
});

test("an agent's webhook is listed with its agent as owner, links to the agent, and is edited only on the Agents page", async ({
  page,
}) => {
  const suffix = randomBytes(3).toString("hex");
  const api = await signedInApi(admin);
  const agent = await api.request(createAgentRoute, {
    body: { handle: `relay-${suffix}`, displayName: `Relay ${suffix}` },
  });
  const url = `http://127.0.0.1:9/agent/${suffix}`;
  const agentWebhook = await api.request(setAgentWebhookRoute, {
    params: { id: agent.id },
    body: { url },
  });
  await api.request(updateWebhookRoute, {
    params: { id: agentWebhook.id },
    body: { disabledReason: "paused" },
  });
  await signIn(page, admin);
  await page.goto("/settings/admin/webhooks");
  const listed = page.getByRole("listitem").filter({ hasText: url });
  await expect(listed).toContainText(`Relay ${suffix}`);

  await listed.getByRole("link", { name: url }).click();
  await expect(page.getByRole("form", { name: "Edit webhook" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Details" })).toContainText(
    "its URL is set on the Agents page",
  );
  await page
    .getByRole("region", { name: "Details" })
    .getByRole("link", { name: new RegExp(`^Relay ${suffix}`) })
    .click();
  await expect(page).toHaveURL(`/settings/admin/agents/${agent.id}`);
  await expect(
    page.getByRole("heading", { name: `Relay ${suffix}`, level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Webhook" }).getByLabel("Webhook URL"),
  ).toHaveValue(url);
});

test("a member's settings have no Webhooks item, and the webhook pages show Not found inside the settings without asking for webhooks", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const webhook = await pausedWebhook(api, {
    url: "http://127.0.0.1:9/member-check",
  });
  const reader = await newReader(api, project);
  const webhookRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/webhooks")) webhookRequests.push(pathname);
  });
  await signIn(page, reader.credentials);
  const nav = await openSettings(page);
  await expect(
    nav.getByRole("link", { name: "Webhooks", exact: true }),
  ).toHaveCount(0);
  for (const refused of [
    "/settings/admin/webhooks",
    `/settings/admin/webhooks/${webhook.id}`,
  ]) {
    await page.goto(refused);
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
    await expect(nav).toBeVisible();
  }
  expect(webhookRequests).toEqual([]);
});
