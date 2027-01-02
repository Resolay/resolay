import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type CreateWebhook,
  createAgentRoute,
  createProjectRoute,
  createWebhookRoute,
  deleteTeamRoute,
  getTeamDeletionPreviewRoute,
  getWebhookRoute,
  problemType,
  setAgentWebhookRoute,
  setProjectMemberRoute,
  updateWebhookRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { withDatabase } from "./acceptance/world.ts";
import { signedInApi } from "./api.ts";
import { admin, uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openSettings } from "./workspace-menu.ts";

test.use({
  ...unrecorded,
  permissions: ["clipboard-read", "clipboard-write"],
});

test("a webhook needs another team choice when the selected team is deleted", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const suffix = uniqueSuffix();
  const team = await api.request(createProjectRoute, {
    body: { key: `H${suffix.toUpperCase()}`, name: `Relay ${suffix}` },
  });
  const params = { key: team.key };
  await openSignedIn(page, api, "/settings/admin/webhooks");
  await page.getByRole("button", { name: "New webhook" }).click();
  const form = page.getByRole("form", { name: "New webhook" });
  const teamField = form.getByRole("combobox", { name: "Team" });
  await teamField.selectOption(team.id);
  await form.getByLabel("URL").fill("https://example.test/webhook");
  const { token } = await api.request(getTeamDeletionPreviewRoute, { params });
  await api.request(deleteTeamRoute, {
    params,
    body: { key: team.key, token },
    headers: { "idempotency-key": randomUUID() },
  });
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(teamField.locator(`option[value="${team.id}"]`)).toHaveCount(0);
  await expect(
    teamField.locator(`option[value="${project.id}"]`),
  ).toBeAttached();
  await expect(teamField).toHaveValue("");
  await form.getByRole("button", { name: "Create webhook" }).click();
  await expect(teamField).toBeFocused();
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
  body: Pick<CreateWebhook, "url"> & Partial<CreateWebhook>,
) {
  const created = await api.request(createWebhookRoute, {
    body: { resource: "workspace", ...body },
  });
  return api.request(updateWebhookRoute, {
    params: { id: created.id },
    body: { disabledReason: "paused" },
  });
}

async function pausedOlderWebhook(
  api: Client,
  teamIds: string[],
  body: Pick<CreateWebhook, "url"> & Partial<CreateWebhook>,
) {
  const { id } = await pausedWebhook(api, body);
  await withDatabase((database) =>
    database.query(
      "UPDATE webhook_subscription SET resource = 'legacy', event_filter = jsonb_build_object('types', '[]'::jsonb, 'projectIds', $2::jsonb) WHERE id = $1",
      [id, JSON.stringify(teamIds)],
    ),
  );
  return id;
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

test("an admin creates a team webhook to a local receiver and sees its signing secret once, a ping is delivered, the webhook is disabled and enabled again, edited, its secret rotated, a range replayed, and it is deleted", async ({
  page,
}) => {
  const receiver = await startReceiver();
  try {
    const { api, project } = await workspace();
    const suffix = uniqueSuffix();
    const label = `Deploys ${suffix}`;
    const url = `${receiver.origin}/hooks/${suffix}`;
    await openSignedIn(page, api);
    const nav = await openSettings(page);
    await nav.getByRole("link", { name: "Webhooks", exact: true }).click();
    await expect(page).toHaveURL("/settings/admin/webhooks");
    await expect(
      page.getByRole("heading", { name: "Webhooks", level: 1 }),
    ).toBeVisible();

    const webhooks = page.getByRole("region", { name: "Webhooks" });
    await webhooks.getByRole("button", { name: "New webhook" }).click();
    const form = page.getByRole("form", { name: "New webhook" });
    await expect(form.getByRole("group", { name: "Teams" })).toHaveCount(0);
    await expect(form.getByRole("radio", { name: "A team" })).toBeChecked();
    await expect(
      form.getByRole("radio", { name: "A team" }),
    ).toHaveAccessibleDescription(
      "Every event of the team, while it is public and while it is private.",
    );
    await form.getByRole("combobox", { name: "Team" }).selectOption(project.id);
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
    expect((await creation).postDataJSON()).toMatchObject({
      resource: "team",
      teamId: project.id,
      filter: { types: ["task.*", "project.*"], projectIds: [] },
    });
    const firstSecret = await copiedSecret(page);

    const listed = webhooks
      .getByRole("list", { name: "Webhooks" })
      .getByRole("listitem")
      .filter({ hasText: label });
    await expect(listed).toContainText(url);
    await expect(listed).toContainText(`Team webhook: ${project.name}`);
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
    await expect(edit.getByRole("group", { name: "Teams" })).toHaveCount(0);
    await expect(page.getByText(`Team webhook: ${project.name}`)).toBeVisible();
    await expect(page.getByText(/^Created by: /)).toContainText(
      admin.displayName,
    );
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
      page.getByRole("heading", { name: "Webhooks", exact: true, level: 1 }),
    ).toBeVisible();
    await expect(
      page.getByRole("listitem").filter({ hasText: label }),
    ).toHaveCount(0);
  } finally {
    receiver.close();
  }
});

test("the form creates a workspace webhook without a team, and the list names it, a team webhook with its team, and an older webhook with the teams of its filter", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
  const { api, project } = await workspace();
  const older = await pausedOlderWebhook(api, [project.id], {
    url: `http://127.0.0.1:9/older/${suffix}`,
    description: `Older ${suffix}`,
  });
  const ofTeam = await pausedWebhook(api, {
    url: `http://127.0.0.1:9/team/${suffix}`,
    description: `Team ${suffix}`,
    resource: "team",
    teamId: project.id,
  });
  await openSignedIn(page, api, "/settings/admin/webhooks");
  await page.getByRole("button", { name: "New webhook" }).click();
  const form = page.getByRole("form", { name: "New webhook" });
  const ofWorkspace = form.getByRole("radio", { name: "The workspace" });
  await ofWorkspace.check();
  await expect(ofWorkspace).toHaveAccessibleDescription(
    "The events of public teams, and events outside teams, such as labels and people. Private teams send nothing.",
  );
  await expect(form.getByRole("combobox", { name: "Team" })).toHaveCount(0);
  await form
    .getByRole("textbox", { name: "Label" })
    .fill(`Workspace ${suffix}`);
  await form
    .getByRole("textbox", { name: "URL" })
    .fill(`http://127.0.0.1:9/workspace/${suffix}`);
  const creation = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/webhooks",
  );
  await form.getByRole("button", { name: "Create webhook" }).click();
  const sent = (await creation).postDataJSON();
  expect(sent).toMatchObject({ resource: "workspace" });
  expect(sent).not.toHaveProperty("teamId");

  const list = page.getByRole("list", { name: "Webhooks" });
  const kindOf = (label: string) =>
    list.getByRole("listitem").filter({ hasText: `${label} ${suffix}` });
  await expect(kindOf("Workspace")).toContainText("Workspace webhook");
  await expect(kindOf("Team")).toContainText(`Team webhook: ${project.name}`);
  await expect(kindOf("Older")).toContainText(`Older webhook: ${project.name}`);

  await page.goto(`/settings/admin/webhooks/${older}`);
  await expect(page.getByText(`Older webhook: ${project.name}`)).toBeVisible();
  await expect(page.getByText(/^Owner: /)).toContainText(admin.displayName);
  await expect(
    page
      .getByRole("form", { name: "Edit webhook" })
      .getByRole("group", { name: "Teams" })
      .getByRole("checkbox", { name: project.key }),
  ).toBeChecked();
  await page.goto(`/settings/admin/webhooks/${ofTeam.id}`);
  await expect(page.getByText(`Team webhook: ${project.name}`)).toBeVisible();
  await expect(
    page.getByRole("form", { name: "Edit webhook" }).getByRole("group", {
      name: "Teams",
    }),
  ).toHaveCount(0);
});

test("the create form keeps the chosen team while the workspace is chosen, offers each kind only the events it can send, and says when the team refuses the webhook", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: { key: `K${suffix.toUpperCase()}`, name: `Kept ${suffix}` },
  });
  await openSignedIn(page, api, "/settings/admin/webhooks");
  await page.getByRole("button", { name: "New webhook" }).click();
  const form = page.getByRole("form", { name: "New webhook" });
  const ofTeam = form.getByRole("combobox", { name: "Team" });
  const events = form.getByRole("group", { name: "Events" });
  const people = events.getByRole("checkbox", { name: /^Users and agents / });
  const access = events.getByRole("checkbox", { name: /^Agent team access / });

  await ofTeam.selectOption(team.id);
  await expect(events.getByRole("checkbox", { name: /^Tasks / })).toBeVisible();
  await expect(people).toHaveCount(0);
  await expect(access).toHaveCount(0);
  await form.getByRole("radio", { name: "The workspace" }).check();
  await expect(ofTeam).toBeHidden();
  await expect(people).toBeVisible();
  await expect(access).toHaveCount(0);
  await form.getByRole("radio", { name: "A team" }).check();
  await expect(ofTeam).toHaveValue(team.id);
  await expect(people).toHaveCount(0);

  await ofTeam.evaluate((select: HTMLSelectElement, gone) => {
    for (const option of select.selectedOptions) option.value = gone;
  }, randomUUID());
  await form
    .getByRole("textbox", { name: "URL" })
    .fill(`http://127.0.0.1:9/refused/${suffix}`);
  await form.getByRole("button", { name: "Create webhook" }).click();
  await expect(form.getByRole("alert")).toHaveText(
    "The team is gone, or you may not manage its webhooks.",
  );
});

test.describe("with the list of teams answered by the test", () => {
  test.use({ serviceWorkers: "block" });

  test("without any team the create form offers the workspace and no team", async ({
    page,
  }) => {
    await page.route(
      (url) => url.pathname === "/api/v1/projects",
      (route) => route.fulfill({ json: { data: [], nextCursor: null } }),
    );
    await signIn(page, admin);
    await page.goto("/settings/admin/webhooks");
    await page.getByRole("button", { name: "New webhook" }).click();
    const form = page.getByRole("form", { name: "New webhook" });
    await expect(form.getByRole("radio", { name: "A team" })).toBeDisabled();
    await expect(
      form.getByRole("radio", { name: "The workspace" }),
    ).toBeChecked();
    await expect(form.getByRole("combobox", { name: "Team" })).toBeHidden();
  });
});

test("at 390 pixels a team name of 69 characters without a break widens neither the create form, nor the list, nor a webhook's page", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: {
      key: `L${suffix.toUpperCase()}`,
      name: `${"n".repeat(63)}${suffix}`,
    },
  });
  const ofTeam = await pausedWebhook(api, {
    url: `http://127.0.0.1:9/long/${suffix}`,
    resource: "team",
    teamId: team.id,
  });
  const older = await pausedOlderWebhook(api, [team.id], {
    url: `http://127.0.0.1:9/long-older/${suffix}`,
  });
  const width = 390;
  const fits = async (kind: string) => {
    const shown = page.getByText(`${kind}: ${team.name}`, { exact: true });
    await expect(shown).toBeVisible();
    await expect
      .poll(async () => {
        const box = await shown.boundingBox();
        return box !== null && box.x + box.width <= width;
      })
      .toBe(true);
    await expectNoHorizontalScroll(page);
  };
  await page.setViewportSize({ width, height: 844 });
  await openSignedIn(page, api, "/settings/admin/webhooks");
  await fits("Team webhook");
  await fits("Older webhook");
  await page.getByRole("button", { name: "New webhook" }).click();
  await page
    .getByRole("form", { name: "New webhook" })
    .getByRole("combobox", { name: "Team" })
    .selectOption(team.id);
  await expectNoHorizontalScroll(page);
  await page.goto(`/settings/admin/webhooks/${ofTeam.id}`);
  await fits("Team webhook");
  await page.goto(`/settings/admin/webhooks/${older}`);
  await fits("Older webhook");
});

test("a webhook's custom headers are entered once, shown by name only, kept by a new label, and removed by a new URL", async ({
  page,
}) => {
  const receiver = await startReceiver();
  try {
    const suffix = uniqueSuffix();
    const value = `Bearer ${randomBytes(16).toString("hex")}`;
    await signIn(page, admin);
    await page.goto("/settings/admin/webhooks");
    await page.getByRole("button", { name: "New webhook" }).click();
    const create = page.getByRole("form", { name: "New webhook" });
    await create
      .getByRole("textbox", { name: "Label" })
      .fill(`Gateway ${suffix}`);
    const url = create.getByRole("textbox", { name: "URL" });
    await url.fill("ftp://127.0.0.1/first");
    await create.getByRole("button", { name: "Add header" }).click();
    const header = create.getByRole("group", { name: "Header 1" });
    await expect(header.getByLabel("Name")).toBeFocused();
    await header.getByLabel("Name").fill("Host");
    await create.getByRole("button", { name: "Add header" }).click();
    const second = create.getByRole("group", { name: "Header 2" });
    await second.getByLabel("Name").fill("Authorization");
    await second.getByLabel("Value").fill(value);
    await create.getByRole("button", { name: "Create webhook" }).click();
    await expect(header.getByLabel("Name")).toHaveAccessibleDescription(
      "This header name is reserved.",
    );
    await header.getByRole("button", { name: "Remove header" }).click();
    await expect(header.getByLabel("Name")).toHaveValue("Authorization");
    await expect(header.getByLabel("Name")).toHaveAccessibleDescription("");
    await expect(url).toHaveAttribute("aria-invalid", "true");
    await url.fill(`${receiver.origin}/first`);
    await create.getByRole("button", { name: "Create webhook" }).click();

    await page.getByRole("link", { name: `Open Gateway ${suffix}` }).click();
    const edit = page.getByRole("form", { name: "Edit webhook" });
    const headers = edit.getByRole("group", { name: "Custom headers" });
    const stored = headers.getByRole("list", { name: "Stored headers" });
    await expect(stored.getByRole("listitem")).toHaveText(["Authorization"]);
    await expect(headers).toHaveAccessibleDescription(
      /Changing the URL removes the stored headers\./,
    );
    expect(await page.content()).not.toContain(value);

    const ping = async (deliveries: number) => {
      await page.getByRole("button", { name: "Send ping" }).click();
      await expect
        .poll(() => receiver.received.length, { timeout: 20_000 })
        .toBe(deliveries);
      const { path, headers } = receiver.received[deliveries - 1] ?? {};
      return { path, authorization: headers?.authorization };
    };
    await edit
      .getByRole("textbox", { name: "Label" })
      .fill(`Renamed ${suffix}`);
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit.getByRole("status")).toHaveText("Saved.");
    await expect(stored).toBeVisible();
    expect(await ping(1)).toEqual({ path: "/first", authorization: value });

    await edit
      .getByRole("textbox", { name: "URL" })
      .fill(`${receiver.origin}/second`);
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(stored).toHaveCount(0);
    expect(await ping(2)).toEqual({
      path: "/second",
      authorization: undefined,
    });
  } finally {
    receiver.close();
  }
});

test("saving the edit form keeps what another admin changed in other fields since it was opened, shows it, and sends nothing without a change", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
  const { api, project } = await workspace();
  const customHeaders = [{ name: "Authorization", value: "Bearer test" }];
  const id = await pausedOlderWebhook(api, [], {
    url: `http://127.0.0.1:9/opened/${suffix}`,
    description: `Opened ${suffix}`,
    customHeaders,
  });
  const params = { id };
  const changes: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") changes.push(request.postDataJSON());
  });
  await openSignedIn(page, api, `/settings/admin/webhooks/${id}`);
  const edit = page.getByRole("form", { name: "Edit webhook" });
  const label = edit.getByRole("textbox", { name: "Label" });
  const url = edit.getByRole("textbox", { name: "URL" });
  const tasks = edit.getByRole("checkbox", { name: /^Tasks / });
  const team = edit
    .getByRole("group", { name: "Teams" })
    .getByRole("checkbox", { name: project.key });
  await expect(label).toHaveValue(`Opened ${suffix}`);

  const movedUrl = `http://127.0.0.1:9/moved/${suffix}`;
  await api.request(updateWebhookRoute, {
    params,
    body: {
      url: movedUrl,
      customHeaders,
      filter: { types: ["task.*"], projectIds: [] },
    },
  });
  await label.fill(`Edited ${suffix}`);
  await team.check();
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit.getByRole("status")).toHaveText("Saved.");
  const saved = {
    url: movedUrl,
    description: `Edited ${suffix}`,
    filter: { types: ["task.*"], projectIds: [project.id] },
    customHeaders: [{ name: "Authorization" }],
  };
  expect(await api.request(getWebhookRoute, { params })).toMatchObject(saved);
  expect(changes).toEqual([
    { description: saved.description, filter: saved.filter },
  ]);
  await expect(url).toHaveValue(movedUrl);
  await expect(tasks).toBeChecked();
  await expect(team).toBeChecked();
  await expect(label).toHaveValue(saved.description);

  await api.request(updateWebhookRoute, {
    params,
    body: { description: `Renamed ${suffix}` },
  });
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(label).toHaveValue(`Renamed ${suffix}`);
  await expect(
    page.getByRole("heading", { name: `Renamed ${suffix}`, level: 1 }),
  ).toBeVisible();
  await expect(edit.getByRole("status")).toHaveText("Saved.");
  expect(changes).toHaveLength(1);
});

test("the edit form's fields are disabled while a save runs, and usable again afterwards with the focus on Save", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
  const { api, project } = await workspace();
  const id = await pausedOlderWebhook(api, [], {
    url: `http://127.0.0.1:9/held/${suffix}`,
    customHeaders: [{ name: "Authorization", value: "Bearer test" }],
  });
  await openSignedIn(page, api, `/settings/admin/webhooks/${id}`);
  const edit = page.getByRole("form", { name: "Edit webhook" });
  const label = edit.getByRole("textbox", { name: "Label" });
  const url = edit.getByRole("textbox", { name: "URL" });
  const save = edit.getByRole("button", { name: "Save" });
  const fields = [
    label,
    url,
    edit.getByRole("checkbox", { name: /^Tasks / }),
    edit
      .getByRole("group", { name: "Teams" })
      .getByRole("checkbox", { name: project.key }),
    edit.getByRole("button", { name: "Replace headers" }),
  ];
  const saveHeld = async (from: Locator) => {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(`**/api/v1/webhooks/${id}`, async (route) => {
      if (route.request().method() === "PATCH") {
        reached.resolve();
        await release.promise;
      }
      await route.fallback();
    });
    try {
      await from.press("Enter");
      await reached.promise;
      for (const field of fields) await expect(field).toBeDisabled();
    } finally {
      release.resolve();
    }
    for (const field of fields) await expect(field).toBeEnabled();
    await expect(save).toBeFocused();
    await page.unroute(`**/api/v1/webhooks/${id}`);
  };

  await label.fill(`Held ${suffix}`);
  await url.fill("http://10.0.0.1/refused");
  await saveHeld(url);
  await expect(edit.getByRole("alert")).toBeVisible();
  await expect(label).toHaveValue(`Held ${suffix}`);

  await url.fill(`http://127.0.0.1:9/held/${suffix}`);
  await saveHeld(save);
  await expect(edit.getByRole("status")).toHaveText("Saved.");
  await expect(label).toHaveValue(`Held ${suffix}`);
});

test("going back from one webhook's page straight to another's shows the other's own values in the edit form", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
  const api = await signedInApi(admin);
  const names = [`First ${suffix}`, `Second ${suffix}`] as const;
  for (const description of names) {
    await pausedWebhook(api, {
      url: `http://127.0.0.1:9/back/${suffix}`,
      description,
    });
  }
  await openSignedIn(page, api, "/settings/admin/webhooks");
  const label = page
    .getByRole("form", { name: "Edit webhook" })
    .getByRole("textbox", { name: "Label" });
  const list = page.getByRole("list", { name: "Webhooks" });
  await list.getByRole("link", { name: names[0] }).click();
  await expect(label).toHaveValue(names[0]);
  await page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("link", { name: "Webhooks" })
    .click();
  await list.getByRole("link", { name: names[1] }).click();
  await expect(label).toHaveValue(names[1]);
  await page.evaluate("history.go(-2)");
  await expect(
    page.getByRole("heading", { name: names[0], level: 1 }),
  ).toBeVisible();
  await expect(label).toHaveValue(names[0]);
});

test("replaying from an event retention already removed offers to start from the oldest event the server kept", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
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
  await openSignedIn(page, api, `/settings/admin/webhooks/${webhook.id}`);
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

test("a refused webhook delete shows the error, which is gone after the dialog is closed and opened again", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
  const api = await signedInApi(admin);
  const webhook = await pausedWebhook(api, {
    url: `http://127.0.0.1:9/refused/${suffix}`,
  });
  await page.route(`**/api/v1/webhooks/${webhook.id}`, (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          body: JSON.stringify({
            type: problemType("forbidden"),
            title: "The delete was refused",
            status: 403,
          }),
        })
      : route.fallback(),
  );
  await openSignedIn(page, api, `/settings/admin/webhooks/${webhook.id}`);
  const trigger = page.getByRole("button", { name: "Delete", exact: true });
  await trigger.click();
  const confirm = page.getByRole("dialog", { name: "Delete webhook" });
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(confirm.getByRole("alert")).toHaveText("The delete was refused");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(confirm.getByRole("button", { name: "Delete" })).toBeEnabled();
  await expect(confirm.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("an agent's webhook is listed with its agent as owner, links to the agent, and is edited only on the Agents page", async ({
  page,
}) => {
  const suffix = uniqueSuffix();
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
  await openSignedIn(page, api, "/settings/admin/webhooks");
  const listed = page.getByRole("listitem").filter({ hasText: url });
  await expect(listed).toContainText(`Relay ${suffix}`);

  await listed.getByRole("link", { name: url }).click();
  await expect(page.getByRole("form", { name: "Edit webhook" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Details" })).toContainText(
    "its URL and custom headers are set on the Agents page",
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

test("a team owner who is a member creates, sees the creator of, pings, edits, and deletes their team's webhook from Team settings, and cannot open another team's webhook", async ({
  page,
}) => {
  const receiver = await startReceiver();
  try {
    const suffix = uniqueSuffix();
    const { api } = await workspace();
    const owned = await api.request(createProjectRoute, {
      body: { key: `T${suffix.toUpperCase()}`, name: `Owned ${suffix}` },
    });
    const other = await api.request(createProjectRoute, {
      body: { key: `O${suffix.toUpperCase()}`, name: `Other ${suffix}` },
    });
    const teamOwner = await newReader(api, owned);
    await api.request(setProjectMemberRoute, {
      params: { key: owned.key, actorId: teamOwner.user.id },
      body: { role: "admin" },
    });
    const adminHook = await pausedWebhook(api, {
      url: `http://127.0.0.1:9/admin-owned/${suffix}`,
      description: `Admin hook ${suffix}`,
      resource: "team",
      teamId: owned.id,
    });
    const otherHook = await pausedWebhook(api, {
      url: `http://127.0.0.1:9/other/${suffix}`,
      description: `Other hook ${suffix}`,
      resource: "team",
      teamId: other.id,
    });

    const label = `Team deploys ${suffix}`;
    const url = `${receiver.origin}/team/${suffix}`;
    await openSignedIn(
      page,
      teamOwner.api,
      `/teams/${owned.key}/settings/webhooks`,
    );
    const section = page.getByRole("region", { name: "Webhooks" });
    await expect(section).toBeVisible();
    const existingRow = section
      .getByRole("list", { name: "Webhooks" })
      .getByRole("listitem")
      .filter({ hasText: adminHook.description });
    await expect(existingRow).toContainText(`Created by ${admin.displayName}`);
    await expect(
      section.getByRole("listitem").filter({ hasText: otherHook.description }),
    ).toHaveCount(0);

    await section.getByRole("button", { name: "New webhook" }).click();
    const form = section.getByRole("form", { name: "New webhook" });
    await expect(form.getByRole("radio")).toHaveCount(0);
    await expect(form.getByRole("combobox", { name: "Team" })).toHaveCount(0);
    await form.getByRole("textbox", { name: "Label" }).fill(label);
    await form.getByRole("textbox", { name: "URL" }).fill(url);
    await form.getByRole("checkbox", { name: /^Tasks / }).check();
    await form.getByRole("button", { name: "Create webhook" }).click();
    const firstSecret = await copiedSecret(page);

    const listed = section
      .getByRole("list", { name: "Webhooks" })
      .getByRole("listitem")
      .filter({ hasText: label });
    await expect(listed).toContainText(url);
    await expect(listed).toContainText(
      `Created by ${teamOwner.user.displayName}`,
    );
    await expect(listed).toContainText("Enabled");

    await section.getByRole("link", { name: `Open ${label}` }).click();
    await expect(page).toHaveURL(
      new RegExp(`/teams/${owned.key}/settings/webhooks/[0-9a-f-]{36}$`),
    );
    await expect(
      page.getByRole("heading", { name: label, level: 1 }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "Settings" })
        .getByRole("link", { name: "Webhooks", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(page.getByText(/^Created by: /)).toContainText(
      teamOwner.user.displayName,
    );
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
      `/team/${suffix}`,
    );

    const edit = page.getByRole("form", { name: "Edit webhook" });
    await edit.getByRole("textbox", { name: "Label" }).fill(`${label} v2`);
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit.getByRole("status")).toHaveText("Saved.");

    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Delete webhook" })
      .getByRole("button", { name: "Delete" })
      .click();
    await expect(page).toHaveURL(`/teams/${owned.key}/settings/webhooks`);
    await expect(existingRow).toBeVisible();
    await expect(
      section.getByRole("listitem").filter({ hasText: label }),
    ).toHaveCount(0);

    await page.goto(`/teams/${owned.key}/settings/webhooks/${otherHook.id}`);
    await expect(
      page.getByRole("heading", { name: "Not found" }),
    ).toBeVisible();
  } finally {
    receiver.close();
  }
});
