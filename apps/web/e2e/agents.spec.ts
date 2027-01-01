import { randomUUID } from "node:crypto";
import {
  createAgentRoute,
  createCommentRoute,
  createTaskRoute,
  createTeamRoute,
  listAgentsRoute,
  listAgentTokensRoute,
  listOAuthGrantsRoute,
  listStatusesRoute,
  meRoute,
  problemType,
  setAgentWebhookRoute,
  setProjectMemberRoute,
  updateAgentRoute,
  updateTaskRoute,
  updateUserRoute,
} from "@resolay/schema";
import { expectFocusShown, moveFocusTo } from "./acceptance/keyboard.ts";
import { withDatabase } from "./acceptance/world.ts";
import { agentApi, answered, signedInApi } from "./api.ts";
import { test } from "./empty-workspace.ts";
import { admin, serverUrl, uniqueSuffix } from "./instance.ts";
import {
  cellsOf,
  expectExplicitRoles,
  keyRows,
  namedRevokeFor,
  onThePage,
  rowShowing,
  showsPrefix,
  stacked,
} from "./key-tables.ts";
import { expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { callMcp, chooseFullAccess, testClient } from "./mcp-client.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Locator, type Page } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { openSettings } from "./workspace-menu.ts";

test.use({
  ...unrecorded,
  locale: "en-US",
  timezoneId: "UTC",
  permissions: ["clipboard-read", "clipboard-write"],
  serviceWorkers: "block",
});

function agentNamed(name: string) {
  const suffix = uniqueSuffix();
  return {
    displayName: `${name} ${suffix}`,
    handle: `${name.toLowerCase()}-${suffix}`,
  };
}

async function copied(page: Page, shown: Locator, label: string) {
  const button = shown.getByRole("button", { name: label });
  await button.click();
  await expect(button).toHaveText("Copied");
  return page.evaluate<string>("navigator.clipboard.readText()");
}

test("an admin opens Administration > Agents after Security, and creating an agent there shows its client ID and secret once", async ({
  page,
}) => {
  await signIn(page, admin);
  const nav = await openSettings(page);
  await expect(nav.getByRole("list").nth(1).getByRole("link")).toHaveText([
    "Workspace",
    "Members",
    "Security",
    "Agents",
    "Webhooks",
    "GitHub",
    "OAuth clients",
    "Audit log",
  ]);
  await nav.getByRole("link", { name: "Agents" }).click();
  await expect(page).toHaveURL("/settings/admin/agents");
  await expect(
    page.getByRole("heading", { name: "Agents", level: 1 }),
  ).toBeVisible();

  const coder = agentNamed("Coder");
  const create = page.getByRole("region", { name: "New agent" });
  await create.getByLabel("Name").fill(coder.displayName);
  await create.getByLabel("Handle").fill(coder.handle);
  await create.getByRole("button", { name: "Create agent" }).click();

  const shown = create.getByRole("status");
  await expect(shown).toContainText(
    "Copy the client secret now. You will not see it again.",
  );
  const clientId = await copied(page, shown, "Copy client ID");
  const clientSecret = await copied(page, shown, "Copy client secret");
  expect(
    /^rss_\w+$/.test(clientSecret),
    "the copied text is a client secret",
  ).toBe(true);
  await expect(shown).toContainText(clientId);
  await expect
    .poll(
      async () => ((await shown.textContent()) ?? "").includes(clientSecret),
      { message: "the shown secret is the copied one" },
    )
    .toBe(true);
  await expect(
    page
      .getByRole("list", { name: "Agents" })
      .getByRole("listitem")
      .filter({ hasText: coder.displayName }),
  ).toContainText("Added by: Ada Admin");
  await agentApi({ clientId, clientSecret });

  await page.reload();
  await expect(
    page.getByRole("region", { name: "New agent" }).getByRole("status"),
  ).toHaveCount(0);
  expect(
    await onThePage(page, clientSecret),
    "the reloaded page shows no secret",
  ).toBe(false);

  const api = await signedInApi(admin);
  const created = (await api.requestAll(listAgentsRoute)).find(
    (candidate) => candidate.clientId === clientId,
  );
  if (!created) throw new Error("The created agent appears in the agent list");
  const { project } = await workspace();
  const memberTeams = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const team = await api.request(createTeamRoute, {
        body: {
          key: `A${uniqueSuffix(8).toUpperCase()}`,
          name: `Agent membership ${uniqueSuffix()} ${"W".repeat(64)}`,
          visibility: "private",
        },
      });
      await api.request(setProjectMemberRoute, {
        params: { key: team.key, actorId: created.id },
        body: { role: "member" },
      });
      return team;
    }),
  );
  await page.reload();
  let releaseMembers = () => {};
  const membersReleased = new Promise<void>((resolve) => {
    releaseMembers = resolve;
  });
  let memberReadStarted = () => {};
  const memberReadStartedPromise = new Promise<void>((resolve) => {
    memberReadStarted = resolve;
  });
  const memberKeys = new Set<string>(memberTeams.map(({ key }) => key));
  const memberPath = /\/api\/v1\/projects\/([^/]+)\/members(?:\?.*)?$/;
  await page.route(memberPath, async (route) => {
    const key = new URL(route.request().url()).pathname.match(memberPath)?.[1];
    if (key === undefined || !memberKeys.has(key)) return route.fallback();
    memberReadStarted();
    await membersReleased;
    await route.continue();
  });
  await page.getByRole("link", { name: coder.displayName }).click();
  await expect(
    page.getByRole("heading", { name: coder.displayName, level: 1 }),
  ).toBeVisible();
  const rotateSecret = page
    .getByRole("region", { name: "Client ID" })
    .getByRole("button", { name: "Rotate secret" });
  const teams = page.getByRole("region", { name: "Teams" });
  await expect(rotateSecret).toBeVisible();
  await memberReadStartedPromise;
  await expect(teams).toContainText("Loading…");
  const before = await rotateSecret.boundingBox();
  if (before === null) throw new Error("The Rotate secret button has a box");
  releaseMembers();
  for (const team of memberTeams) await expect(teams).toContainText(team.name);
  await expect(teams).toContainText(project.name);
  await expect.poll(() => rotateSecret.boundingBox()).toEqual(before);
  await expect(
    nav.getByRole("link", { name: "Agents", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: "Agents" }),
  ).toHaveAttribute("href", "/settings/admin/agents");
  await expect(page.getByText("Added by: Ada Admin")).toBeVisible();
  await expect(page.getByRole("region", { name: "Client ID" })).toContainText(
    clientId,
  );
  expect(
    await onThePage(page, clientSecret),
    "the agent's page shows no secret",
  ).toBe(false);
});

async function newAgent(name: string, base?: URL) {
  const api = await signedInApi(admin, undefined, base);
  const agent = await api.request(createAgentRoute, {
    body: agentNamed(name),
  });
  return { api, agent };
}

async function agentWithToken(name: string) {
  const { api, agent } = await newAgent(name);
  return { api, agent, asAgent: await agentApi(agent) };
}

const revokeButtons = { name: /^Revoke rso_/ };

test("rotating the secret revokes every listed token and the old secret stops working", async ({
  page,
}) => {
  const { api, agent, asAgent } = await agentWithToken("Rotor");
  await openSignedIn(page, api, `/settings/admin/agents/${agent.id}`);
  const clientIdRegion = page.getByRole("region", { name: "Client ID" });
  const tokens = page.getByRole("region", { name: "Access tokens" });
  await expect(tokens.getByRole("button", revokeButtons)).toHaveCount(1);

  await clientIdRegion.getByRole("button", { name: "Rotate secret" }).click();
  const dialog = page.getByRole("dialog", { name: "Rotate secret" });
  await expect(dialog).toContainText(
    "The current secret stops working at once, and every access token the agent got with it is revoked. App connections that act as the agent keep working.",
  );
  await dialog.getByRole("button", { name: "Rotate secret" }).click();
  await expect(dialog).toBeHidden();
  const shown = clientIdRegion.getByRole("status");
  await expect(shown).toContainText(
    "Copy the client secret now. You will not see it again.",
  );
  const rotated = {
    clientId: await copied(page, shown, "Copy client ID"),
    clientSecret: await copied(page, shown, "Copy client secret"),
  };
  expect(rotated.clientId).toBe(agent.clientId);
  expect(
    /^rss_\w+$/.test(rotated.clientSecret),
    "the copied text is a client secret",
  ).toBe(true);
  expect(
    rotated.clientSecret === agent.clientSecret,
    "the rotated secret is the old one",
  ).toBe(false);
  await expect(tokens.getByText("No access tokens.")).toBeVisible();
  await expect(asAgent.request(meRoute)).rejects.toMatchObject({
    status: 401,
  });
  await expect(agentApi(agent)).rejects.toThrow("answered 401");
  await agentApi(rotated);
});

test("revoking a token removes it from the list and the token stops authenticating", async ({
  page,
}) => {
  const { api, agent, asAgent: first } = await agentWithToken("Revoker");
  const [issued] = await api.requestAll(listAgentTokensRoute, {
    params: { id: agent.id },
  });
  if (!issued) throw new Error("The agent got a token");
  const second = await agentApi(agent);
  await openSignedIn(page, api, `/settings/admin/agents/${agent.id}`);
  const tokens = page.getByRole("region", { name: "Access tokens" });
  const rows = keyRows(tokens.getByRole("table"));
  await expect(tokens.getByRole("button", revokeButtons)).toHaveCount(2);

  const revoke = (await rowShowing(rows, issued.prefix)).getByRole(
    "button",
    revokeButtons,
  );
  expect(
    await namedRevokeFor(revoke, issued.prefix),
    "Revoke is named for its token",
  ).toBe(true);
  await revoke.click();
  await expect(tokens.getByRole("button", revokeButtons)).toHaveCount(1);
  expect(
    await onThePage(page, issued.prefix),
    "the revoked token's prefix is gone",
  ).toBe(false);
  await expect(first.request(meRoute)).rejects.toMatchObject({ status: 401 });
  await second.request(meRoute);
});

const time = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

test("an agent's access token list shows prefix, scopes, created, expires and last used, and at 390 pixels stacks inside its own box without scrolling sideways", async ({
  page,
}) => {
  const { api, agent } = await newAgent("Lister");
  await (await agentApi(agent, "read")).request(meRoute);
  await agentApi(agent, "read");
  const listed = await api.requestAll(listAgentTokensRoute, {
    params: { id: agent.id },
  });
  expect(listed.map((token) => token.lastUsedAt === null).sort()).toEqual([
    false,
    true,
  ]);

  await openSignedIn(page, api, `/settings/admin/agents/${agent.id}`);
  const table = page
    .getByRole("region", { name: "Access tokens" })
    .getByRole("table");
  await expect(table.getByRole("columnheader")).toHaveText([
    "Prefix",
    "Scopes",
    "Created",
    "Expires",
    "Last used",
    "Actions",
  ]);
  const rows = keyRows(table);
  await expect(rows).toHaveCount(listed.length);
  const shown = (at: string) => time.format(new Date(at));
  for (const token of listed) {
    const row = await rowShowing(rows, token.prefix);
    await expect
      .poll(() => cellsOf(row, token.prefix))
      .toEqual([
        "its prefix",
        "read",
        shown(token.createdAt),
        shown(token.expiresAt),
        token.lastUsedAt === null ? "Not yet" : shown(token.lastUsedAt),
        "Revoke",
      ]);
  }

  await resizeApp(page, { width: 390, height: 844 });
  await expect(
    page.getByRole("button", { name: "Settings", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Settings", exact: true }),
  ).toBeHidden();
  await expect(table).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expect
    .poll(() =>
      table.evaluate((element) => {
        const container = element.parentElement;
        return {
          stacked:
            container?.ownerDocument.defaultView?.getComputedStyle(element)
              .display === "block",
          fits:
            container !== null &&
            container.scrollWidth <= container.clientWidth,
        };
      }),
    )
    .toEqual({ stacked: true, fits: true });
});

test("at 390 pixels wide an agent's access token table exposes its rows and cells, and each token's Revoke shows whole, enabled and named for its token, and revokes it from the keyboard", async ({
  emptyWorkspace: { page, url },
}) => {
  const { api, agent } = await newAgent("Stacker", url);
  await agentApi(agent, "read", url);
  await agentApi(agent, "read", url);
  const listed = await api.requestAll(listAgentTokensRoute, {
    params: { id: agent.id },
  });
  expect(listed).toHaveLength(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api, `/settings/admin/agents/${agent.id}`);
  const table = page
    .getByRole("region", { name: "Access tokens" })
    .getByRole("table");
  await expect(table.getByRole("columnheader")).toHaveText([
    "Prefix",
    "Scopes",
    "Created",
    "Expires",
    "Last used",
    "Actions",
  ]);
  await expect(table.getByRole("row")).toHaveCount(listed.length + 1);
  expect(await stacked(table), "the table stacks below 768 pixels").toBe(true);
  await expectExplicitRoles(table, { rows: listed.length, columns: 6 });
  expect(
    await table.evaluate((element) => {
      const box = element.parentElement;
      return box !== null && box.scrollWidth <= box.clientWidth;
    }),
    "the table fits without scrolling sideways",
  ).toBe(true);

  const rows = keyRows(table);
  for (const token of listed) {
    const row = await rowShowing(rows, token.prefix);
    await expect(row.getByRole("cell")).toHaveCount(6);
    await expect(
      row.getByRole("cell", { name: /^rso_[0-9A-Za-z]{8}…$/ }),
      "the cell's accessible name leaves out its visual column label",
    ).toHaveCount(1);
    const revoke = row.getByRole("button", revokeButtons);
    expect(
      await namedRevokeFor(revoke, token.prefix),
      "Revoke is named for its token",
    ).toBe(true);
    await expect(revoke).toBeEnabled();
    await revoke.scrollIntoViewIfNeeded();
    await expect(revoke).toBeInViewport({ ratio: 1 });
  }

  const [revoked, kept] = listed;
  if (revoked === undefined || kept === undefined) {
    throw new Error("The agent holds two tokens");
  }
  await page.evaluate("window.scrollTo(0, 0)");
  await moveFocusTo(
    page,
    "Tab",
    (await rowShowing(rows, revoked.prefix)).getByRole("button", revokeButtons),
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(() => showsPrefix(rows, revoked.prefix), {
      message: "the revoked token's row is gone",
    })
    .toBe(false);
  await expect(rows).toHaveCount(1);
  expect(
    await showsPrefix(rows, kept.prefix),
    "the other token's row stays",
  ).toBe(true);
});

test("an admin can revoke a token, rename and suspend an agent, but must join its private team for the webhook and secret even after becoming an owner", async ({
  page,
}) => {
  const { api, agent } = await agentWithToken("Closed");
  const { project } = await workspace();
  const reader = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: reader.user.id },
    body: { role: "admin" },
  });
  const team = await api.request(createTeamRoute, {
    body: {
      key: `C${uniqueSuffix(8).toUpperCase()}`,
      name: agent.displayName,
      visibility: "private",
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  await api.request(setAgentWebhookRoute, {
    params: { id: agent.id },
    body: { url: "http://127.0.0.1:9/closed" },
  });
  await openSignedIn(page, reader.api, `/settings/admin/agents/${agent.id}`);

  const webhook = page.getByRole("region", { name: "Webhook" });
  await expect(webhook).toContainText(
    "Join every private team this agent belongs to before you see or change its webhook.",
  );
  await expect(webhook.getByRole("textbox")).toHaveCount(0);
  await expect(webhook.getByRole("button")).toHaveCount(0);
  const clientId = page.getByRole("region", { name: "Client ID" });
  await expect(clientId).toContainText(agent.clientId);
  await expect(clientId).toContainText(
    "Join every private team this agent belongs to before you rotate its secret.",
  );
  await expect(
    clientId.getByRole("button", { name: "Rotate secret" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "App connections" }),
  ).toContainText("No app connections.");
  const tokens = page.getByRole("region", { name: "Access tokens" });
  await tokens.getByRole("button", revokeButtons).click();
  await expect(tokens.getByText("No access tokens.")).toBeVisible();

  const displayName = `Renamed ${agent.handle}`;
  await reader.api.request(updateAgentRoute, {
    params: { id: agent.id },
    body: { displayName },
  });
  const deactivated = await reader.api.request(updateAgentRoute, {
    params: { id: agent.id },
    body: { deactivated: true },
  });
  expect(deactivated.deactivatedAt).not.toBeNull();
  await page.reload();
  await expect(
    page.getByRole("heading", { level: 1, name: displayName }),
  ).toBeVisible();
  await expect(webhook).toContainText("Join every private team");

  await page.route(/\/webhook$/, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: problemType("forbidden"),
        title: "Refused for another reason",
        status: 403,
      },
    }),
  );
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Something went wrong" }),
  ).toBeVisible();
  await page.unroute(/\/webhook$/);
  await api.request(updateUserRoute, {
    params: { id: reader.user.id },
    body: { workspaceRole: "owner" },
  });
  await page.reload();
  await expect(webhook).toContainText("Join every private team");
  await expect(clientId).toContainText("Join every private team");
  await expect(
    clientId.getByRole("button", { name: "Rotate secret" }),
  ).toHaveCount(0);
});

test("setting an agent's webhook URL shows its signing secret once", async ({
  page,
}) => {
  const { api, agent } = await newAgent("Hooked");
  await openSignedIn(page, api, `/settings/admin/agents/${agent.id}`);

  const webhook = page.getByRole("region", { name: "Webhook" });
  await webhook.getByLabel("Webhook URL").fill("http://127.0.0.1:9/hooked");
  await webhook.getByRole("button", { name: "Save" }).click();
  await expect(webhook.getByRole("status")).toContainText(/whsec_\S+/);

  await page.reload();
  const reloaded = page.getByRole("region", { name: "Webhook" });
  await expect(reloaded.getByLabel("Webhook URL")).toHaveValue(
    "http://127.0.0.1:9/hooked",
  );
  await expect(reloaded.getByRole("status")).toHaveCount(0);
});

test("an agent's custom headers are kept, replaced and removed on its page, which shows only their names", async ({
  page,
}) => {
  const { api, agent } = await newAgent("Gateway");
  const oldValue = randomUUID();
  const newValue = randomUUID();
  await api.request(setAgentWebhookRoute, {
    params: { id: agent.id },
    body: {
      url: "http://127.0.0.1:9/gateway",
      customHeaders: [{ name: "Authorization", value: oldValue }],
    },
  });
  await openSignedIn(page, api, `/settings/admin/agents/${agent.id}`);
  const webhook = page.getByRole("region", { name: "Webhook" });
  const headers = webhook.getByRole("group", { name: "Custom headers" });
  const stored = headers.getByRole("list", { name: "Stored headers" });
  await expect(stored.getByRole("listitem")).toHaveText(["Authorization"]);
  await expect(headers).toHaveAccessibleDescription(
    /Changing the URL removes the stored headers\./,
  );

  await headers.getByRole("button", { name: "Replace headers" }).click();
  await headers.getByLabel("Name").fill("X-Abandoned");
  await headers.getByRole("button", { name: "Keep current headers" }).click();
  const refetched = answered(page, "GET", /\/webhook$/);
  await webhook.getByRole("button", { name: "Save" }).click();
  await refetched;
  await expect(webhook.getByRole("button", { name: "Save" })).toBeEnabled();
  await expect(stored.getByRole("listitem")).toHaveText(["Authorization"]);

  await headers.getByRole("button", { name: "Replace headers" }).click();
  await headers.getByLabel("Value").fill(newValue);
  const url = "http://127.0.0.1:9/moved";
  await api.request(setAgentWebhookRoute, {
    params: { id: agent.id },
    body: { url, customHeaders: [{ name: "Authorization", value: oldValue }] },
  });
  await page.clock.setFixedTime(Date.now() + 31_000);
  await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  await expect(webhook.getByLabel("Webhook URL")).toHaveValue(url);
  await expect(headers.getByLabel("Value")).toHaveCount(0);

  await headers.getByRole("button", { name: "Replace headers" }).click();
  await headers.getByLabel("Name").fill("X-Gateway-Key");
  await headers.getByLabel("Value").fill(newValue);
  await webhook.getByRole("button", { name: "Save" }).click();
  await expect(stored.getByRole("listitem")).toHaveText(["X-Gateway-Key"]);
  const shown = await page.content();
  expect(shown).not.toContain(oldValue);
  expect(shown).not.toContain(newValue);

  await headers.getByRole("button", { name: "Replace headers" }).click();
  await headers.getByRole("button", { name: "Remove header" }).click();
  const addHeader = headers.getByRole("button", { name: "Add header" });
  await expect(addHeader).toBeFocused();
  await webhook.getByRole("button", { name: "Save" }).click();
  await expect(
    headers.getByRole("button", { name: "Replace headers" }),
  ).toHaveCount(0);
  await page.reload();
  await expect(headers).toBeVisible();
  await expect(stored).toHaveCount(0);

  await addHeader.click();
  await webhook.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(webhook.getByLabel("Webhook URL")).toHaveValue("");
  await expect(headers.getByLabel("Name")).toHaveCount(0);
});

test("a member sees no Agents item, /settings/admin/agents and its details show Not found inside the settings without asking for agents, and the API refuses the member's new agent with 403", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const agentRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/agents")) agentRequests.push(pathname);
  });
  await openSignedIn(page, reader.api);
  const nav = await openSettings(page);
  await expect(
    nav.getByRole("heading", { name: "Administration" }),
  ).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Agents" })).toHaveCount(0);

  await page.goto("/settings/admin/agents");
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(nav).toBeVisible();

  await page.goto(`/settings/admin/agents/${randomUUID()}`);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(nav).toBeVisible();
  expect(agentRequests).toEqual([]);

  await expect(
    reader.api.request(createAgentRoute, {
      body: agentNamed("Mine"),
    }),
  ).rejects.toMatchObject({ status: 403 });
});

test("a task links its agent delegate to the agent's page, and folds runs of progress updates into one row that opens, before and after close", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const me = await api.request(meRoute);
  const { agent } = await newAgent("Planner");
  const planner = agent.displayName;
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const asAgent = await agentApi(agent);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Plan the export",
      assigneeId: me.id,
      delegateId: agent.id,
      handoffNote: "Plan it.",
    },
  });
  const progress = (body: string) =>
    asAgent.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { type: "agent_progress", body },
    });
  await progress("Reading the spec.");
  await progress("Drafting the plan.");
  await progress("Plan posted.");
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Looks good." },
  });
  await progress("Waiting for review.");

  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  await expect(
    page
      .getByRole("region", { name: "Properties" })
      .getByRole("link", { name: planner, exact: true }),
  ).toHaveAttribute("href", `/agents?agent=${agent.id}`);

  const timeline = page.getByRole("region", { name: "Activity" });
  const run = timeline.getByText(`${planner} posted 3 progress updates`);
  await expect(run).toBeVisible();
  await expect(
    timeline.getByText(`${planner} posted a progress update`),
  ).toBeVisible();
  await expect(timeline.getByText("Looks good.")).toBeVisible();
  await expect(timeline.getByText("Drafting the plan.")).toBeHidden();
  await run.click();
  await expect(timeline.getByText("Reading the spec.")).toBeVisible();
  await expect(timeline.getByText("Drafting the plan.")).toBeVisible();
  const cards = timeline.getByRole("article");
  await expect(cards.getByText("Plan posted.")).toBeVisible();

  const statuses = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const done = statuses.data.find((status) => status.type === "completed");
  if (!done) throw new Error("A project has a completed status");
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { statusId: done.id },
  });
  await page.reload();
  const closed = page.getByRole("region", { name: "Activity" });
  await expect(
    closed.getByText(`${planner} posted 3 progress updates`),
  ).toBeVisible();
  await expect(closed.getByText("Drafting the plan.")).toBeHidden();
  await closed.getByText(`${planner} posted a progress update`).click();
  await expect(
    closed.getByRole("article").getByText("Waiting for review."),
  ).toBeVisible();
});

test("an agent's page lists the app connections that act as the agent with their approver, access and last use, a revoke there or under Authorized applications shows on both pages at once, and App connections on a task and the audit log name the agent after its deactivation", async ({
  page,
}) => {
  const { api, agent } = await newAgent("Coder");
  const { project } = await workspace();
  const reader = await newReader(api, project);
  await api.request(updateUserRoute, {
    params: { id: reader.user.id },
    body: { workspaceRole: "owner" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  await openSignedIn(page, reader.api, `/settings/admin/agents/${agent.id}`);
  const connections = page.getByRole("region", { name: "App connections" });
  await expect(connections.getByText("No app connections.")).toBeVisible();

  const tokens = new Map<string, string>();
  for (const name of ["Release helper", "Report writer", "Own client"]) {
    const client = await testClient(name);
    const connected = await client
      .connect(page, "/mcp", () =>
        chooseFullAccess(
          page,
          name === "Own client" ? undefined : agent.handle,
        ),
      )
      .finally(client.close);
    tokens.set(name, connected.access_token);
  }
  const call = (name: string, tool?: Parameters<typeof callMcp>[2]) =>
    callMcp(
      new URL("/mcp", serverUrl).href,
      `Bearer ${tokens.get(name)}`,
      tool,
    );
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Draft the release notes" },
  });
  const saved = await call("Release helper", {
    name: "save_comment",
    arguments: { taskId: task.id, body: "Drafted" },
  });
  expect(saved.status).toBe(200);
  const { data: grants } = await reader.api.request(listOAuthGrantsRoute);
  const approver = reader.user.displayName;
  const rowOf = (name: string) => {
    const grant = grants.find(({ client }) => client.name === name);
    if (!grant) throw new Error(`${name} is connected`);
    return [
      `${name} registered /mcp`,
      approver,
      "Full access",
      time.format(new Date(grant.createdAt)),
      grant.lastUsedAt ? time.format(new Date(grant.lastUsedAt)) : "Not yet",
      "Revoke",
    ];
  };

  await page.goto(`/settings/admin/agents/${agent.id}`);
  const rows = keyRows(connections.getByRole("table"));
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByRole("cell")).toHaveText(
    rowOf("Report writer"),
    { useInnerText: true },
  );
  await expect(rows.nth(1).getByRole("cell")).toHaveText(
    rowOf("Release helper"),
    { useInnerText: true },
  );
  await resizeApp(page, { width: 390, height: 844 });
  await expectNoHorizontalScroll(page);
  await resizeApp(page, { width: 1280, height: 800 });

  await page
    .getByRole("navigation", { name: "Settings", exact: true })
    .getByRole("link", { name: "Security & access" })
    .click();
  const applications = page
    .getByRole("region", { name: "Authorized applications" })
    .getByRole("listitem");
  await expect(applications).toHaveCount(3);
  await expect(applications.filter({ hasText: "Report writer" })).toContainText(
    `Acts as ${agent.displayName} (@${agent.handle})`,
  );
  await expect(
    applications.filter({ hasText: "Own client" }),
  ).not.toContainText("Acts as");
  const agentList = /\/oauth-grants\?/;
  await page.route(agentList, (route) => route.fulfill({ status: 500 }));
  await applications
    .getByRole("button", {
      name: `Revoke access for Release helper on /mcp as @${agent.handle}, authorized`,
    })
    .click();
  await page
    .getByRole("dialog", { name: "Revoke access" })
    .getByRole("button", { name: "Revoke access" })
    .click();
  await expect(applications).toHaveCount(2);
  expect((await call("Release helper")).status).toBe(401);
  expect((await call("Report writer")).status).toBe(200);
  await page.goBack();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Report writer");
  await page.unroute(agentList);
  await page.goForward();
  await expect(applications).toHaveCount(2);
  await withDatabase((database) =>
    database.query(
      "UPDATE oauth_client SET registration = 'admin', created_by = $1, disabled_at = now() WHERE id = (SELECT client_id FROM oauth_grant JOIN oauth_client ON oauth_client.id = client_id WHERE user_id = $1 AND name = 'Report writer')",
      [reader.user.id],
    ),
  );

  await page.goBack();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Report writer");
  await expect(rows).toContainText(
    "A workspace admin does not allow this app now.",
  );
  await page.route(/\/oauth-grants\?/, (route) =>
    route.fulfill({ status: 500 }),
  );
  await rows
    .getByRole("button", {
      name: `Revoke Report writer on /mcp, approved by ${approver}, authorized`,
    })
    .focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Revoke app connection" }),
  ).toContainText(
    `Report writer can no longer act as ${agent.displayName} on /mcp`,
  );
  const ownList = `**${listOAuthGrantsRoute.path}`;
  await page.route(ownList, (route) => route.fulfill({ status: 500 }));
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(connections.getByText("No app connections.")).toBeVisible();
  await expectFocusShown(
    page,
    connections.getByRole("heading", { name: "App connections" }),
  );
  await page.goForward();
  await expect(applications).toHaveCount(1);
  await expect(applications).toContainText("Own client");
  await page.unroute(ownList);

  await api.request(updateAgentRoute, {
    params: { id: agent.id },
    body: { deactivated: true },
  });
  await page.goto(`/tasks/${task.identifier}`);
  const changes = page
    .getByRole("group")
    .filter({ hasText: "App connections" });
  const agentsList = /\/api\/v1\/agents\?/;
  await page.route(agentsList, (route) => route.fulfill({ status: 500 }));
  await changes.getByText("App connections").click();
  await expect(changes.getByRole("listitem")).toContainText(
    `Release helper as ${agent.displayName} (suspended), approved by ${approver} (ended)`,
  );
  await expect(changes.getByRole("alert")).toBeVisible();
  await page.unroute(agentsList);
  await page.reload();
  await changes.getByText("App connections").click();
  await expect(changes.getByRole("listitem")).toContainText(
    `Release helper as ${agent.displayName} (suspended), approved by ${approver} (ended)`,
  );
  await page.goto("/settings/admin/audit-log?type=oauthRevoke");
  await expect(page.getByRole("table")).toContainText(
    `agentId: ${agent.displayName} (@${agent.handle})`,
  );
});
