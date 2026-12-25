import { randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import {
  archiveOutcomeRoute,
  createAgentRoute,
  createOutcomeRoute,
  createProjectChatIntegrationRoute,
  createTaskRoute,
  createTeamRoute,
  createTokenRoute,
  createWebhookRoute,
  getTaskRoute,
  getTeamRoute,
  listProjectMembersRoute,
  listStatusesRoute,
  problemMediaType,
  problemType,
  setProjectMemberRoute,
  type TeamKey,
  type TeamVisibility,
  updateTeamRoute,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { answered } from "./api.ts";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

const privateHint =
  "Only its members and workspace owners can open this team. Workspace admins can see its name and join it.";
const publicHint =
  "Everyone in the workspace can open this team and work in it.";

const teamKeys: TeamKey[] = [];

test.afterEach(async () => {
  const { api } = await workspace();
  for (const key of teamKeys.splice(0)) {
    await api.request(updateTeamRoute, {
      params: { key },
      body: { visibility: "private" },
    });
  }
});

async function newTeam(visibility: TeamVisibility) {
  const { api, project } = await workspace();
  const suffix = randomBytes(4).toString("hex").toUpperCase();
  const owner = await newReader(api, project);
  const team = await owner.api.request(createTeamRoute, {
    body: { key: `V${suffix}`, name: `Orchard ${suffix}`, visibility },
  });
  teamKeys.push(team.key);
  return { api, project, owner, team, suffix };
}

function keyOf(reader: Reader) {
  return reader.api
    .request(createTokenRoute, {
      body: {
        name: "Orchard script",
        scopes: ["read", "tasks:write"],
        expiresInDays: 1,
      },
    })
    .then(({ secret }) =>
      createClient({
        baseUrl: serverUrl.origin,
        token: secret,
        headers: { [forwardedFor]: ownAddress() },
      }),
    );
}

function access(page: Page) {
  return page.getByRole("region", { name: "Access" });
}

test("Create team offers Public, already chosen, and Private, and creates the team that was chosen", async ({
  page,
}) => {
  const { api, project, suffix } = await newTeam("private");
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  const dialog = page.getByRole("dialog", { name: "Create team" });
  for (const [name, key, visibility] of [
    ["Pear", `P${suffix}`, "public"],
    ["Quince", `Q${suffix}`, "private"],
  ] as const) {
    await page.getByRole("button", { name: "Create team" }).click();
    const open = dialog.getByRole("radio", { name: "Public" });
    const closed = dialog.getByRole("radio", { name: "Private" });
    await expect(open).toBeChecked();
    await expect(open).toHaveAccessibleDescription(publicHint);
    await expect(closed).toHaveAccessibleDescription(privateHint);
    await dialog.getByLabel("Name").fill(name);
    await dialog.getByLabel("Key").fill(key);
    if (visibility === "private") {
      await open.focus();
      await page.keyboard.press("ArrowDown");
      await expect(closed).toBeChecked();
    }
    await dialog.getByRole("button", { name: "Create team" }).click();
    await expect(page).toHaveURL(`/teams/${key}`);
    const created = await reader.api.request(getTeamRoute, { params: { key } });
    expect(created.visibility).toBe(visibility);
    teamKeys.push(created.key);
  }
});

test("the API key of a person reaches a public team only after they join it", async ({
  page,
}) => {
  const { api, project, team } = await newTeam("public");
  const visitor = await newReader(api, project);
  const asKey = await keyOf(visitor);
  const params = { key: team.key };
  await expect(asKey.request(getTeamRoute, { params })).rejects.toMatchObject({
    status: 404,
  });

  await signIn(page, visitor.credentials);
  await page.goto(`/teams/${team.key}`);
  const join = answered(page, "POST", /\/teams\/[^/]+\/join$/);
  await page.getByRole("button", { name: `Join ${team.name}` }).click();
  expect((await join).status()).toBe(204);

  expect(await asKey.request(getTeamRoute, { params })).toMatchObject({
    id: team.id,
    myRole: "member",
  });
  const { task } = await asKey.request(createTaskRoute, {
    body: { projectId: team.id, title: "Prune the pear tree" },
  });
  await page.reload();
  await expect(page.getByText(task.title)).toBeVisible();
});

test("at 390 pixels and with the keyboard, Make public names the projects people can then read, and a refused request keeps the dialog and the setting", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { owner, team, suffix } = await newTeam("private");
  const names = [`Harvest ${suffix}`, `Old harvest ${suffix}`];
  for (const name of names) {
    const outcome = await owner.api.request(createOutcomeRoute, {
      body: { name, leadTeamId: team.id },
    });
    if (name.startsWith("Old")) {
      await owner.api.request(archiveOutcomeRoute, {
        params: { id: outcome.id },
      });
    }
  }
  await signIn(page, owner.credentials);
  await page.goto(`/teams/${team.key}/settings`);
  await expect(access(page)).toContainText(`Private. ${privateHint}`);
  await access(page).getByRole("button", { name: "Make public" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", {
    name: `Make ${team.name} public?`,
  });
  await expect(dialog).toHaveAccessibleDescription(/older ones included/);
  await expect(
    dialog
      .getByRole("region", { name: "Projects everyone can then read" })
      .getByRole("listitem"),
  ).toHaveText([names[0] ?? "", `${names[1]}Archived`]);
  await expectNoHorizontalScroll(page);

  const refusal = "The orchard gate is stuck.";
  const path = `/api/v1/projects/${team.key}`;
  await page.route(
    (url) => url.pathname === path,
    (route) =>
      route.fulfill({
        status: 403,
        contentType: problemMediaType,
        json: {
          type: problemType("forbidden"),
          title: "Forbidden",
          status: 403,
          detail: refusal,
        },
      }),
    { times: 1 },
  );
  const confirm = dialog.getByRole("button", { name: "Make public" });
  await confirm.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText(refusal);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(access(page)).toContainText("Private.");

  await access(page).getByRole("button", { name: "Make public" }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(access(page)).toContainText(`Public. ${publicHint}`);
  await expect(
    access(page).getByRole("button", { name: "Make private" }),
  ).toBeFocused();
});

test("Make private lists the people with open tasks who have not joined, adds one as a member first, and names what keeps reading with who set it up", async ({
  page,
}) => {
  const { api, project, owner, team, suffix } = await newTeam("public");
  const [assignee, delegate, finished] = [
    await newReader(api, project),
    await newReader(api, project),
    await newReader(api, project),
  ];
  const agent = await api.request(createAgentRoute, {
    body: {
      handle: `scout-${suffix.toLowerCase()}`,
      displayName: `Scout ${suffix}`,
    },
  });
  await owner.api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  const statuses = await owner.api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const done = statuses.data.find(({ type }) => type === "completed");
  if (!done) throw new Error("A team starts with a completed status");
  const { task } = await owner.api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Graft the plum",
      assigneeId: assignee.user.id,
      delegateId: delegate.user.id,
    },
  });
  await owner.api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Rake the leaves",
      assigneeId: finished.user.id,
      statusId: done.id,
    },
  });
  await owner.api.request(createProjectChatIntegrationRoute, {
    params: { key: team.key },
    body: {
      target: "slack",
      url: "http://127.0.0.1:9/services/T0001/B0001/orchardAbcd",
    },
  });
  await owner.api.request(createWebhookRoute, {
    body: {
      resource: "team",
      teamId: team.id,
      url: "http://127.0.0.1:9/orchard",
      description: "Orchard log",
    },
  });
  await signIn(page, owner.credentials);
  await page.goto(`/teams/${team.key}/settings`);
  await access(page).getByRole("button", { name: "Make private" }).click();
  const dialog = page.getByRole("dialog", {
    name: `Make ${team.name} private?`,
  });
  const people = dialog
    .getByRole("region", { name: "People with open tasks who have not joined" })
    .getByRole("listitem");
  await expect(people).toHaveCount(2);
  for (const { user } of [assignee, delegate]) {
    await expect(people.filter({ hasText: user.displayName })).toContainText(
      "1 open task",
    );
  }
  const readers = dialog
    .getByRole("region", {
      name: "Agents, chat channels and webhooks that keep reading",
    })
    .getByRole("listitem");
  await expect(readers).toHaveCount(3);
  const { displayName: ownerName } = owner.user;
  for (const [name, setUpBy] of [
    [`Agent ${agent.displayName}`, /Set up by (?!a former member)/],
    ["Slack channel 127.0.0.1:9…Abcd", `Set up by ${ownerName}`],
    ["Webhook Orchard log", `Set up by ${ownerName}`],
  ] as const) {
    await expect(readers.filter({ hasText: name })).toContainText(setUpBy);
  }

  await dialog
    .getByRole("button", {
      name: `Add ${assignee.user.displayName} as a member`,
    })
    .click();
  await expect(people).toHaveCount(1);
  await expect(people).toContainText(delegate.user.displayName);
  await expect(dialog.getByRole("status")).toHaveText(
    `${assignee.user.displayName} is now a member.`,
  );
  await dialog.getByRole("button", { name: "Make private" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(access(page)).toContainText(`Private. ${privateHint}`);

  const members = await owner.api.requestAll(listProjectMembersRoute, {
    params: { key: team.key },
  });
  expect(members.map(({ actor }) => actor.id).sort()).toEqual(
    [owner.user.id, assignee.user.id, agent.id].sort(),
  );
  const read = { params: { ref: task.identifier } };
  expect(await assignee.api.request(getTaskRoute, read)).toMatchObject({
    assigneeId: assignee.user.id,
    delegateId: null,
  });
  await expect(delegate.api.request(getTaskRoute, read)).rejects.toMatchObject({
    status: 404,
  });
});

function savedOffline(page: Page): Promise<string> {
  return page.evaluate<string>(`(async () => {
    const saved = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        if (!new URL(request.url).pathname.startsWith("/assets/"))
          saved.push(request.url, await (await cache.match(request)).text());
      }
    }
    return saved.join("\\n");
  })()`);
}

test("a person who loses access to an open team sees Not found at the next request, and a reload leaves nothing of the team in the offline store", async ({
  page,
}) => {
  const { api, project, owner, team } = await newTeam("public");
  const visitor = await newReader(api, project);
  const { task } = await owner.api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Thin the apples" },
  });
  await signIn(page, visitor.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect.poll(() => savedOffline(page)).toContain(task.title);
  await page.goto(`/teams/${team.key}`);
  await expect(page.getByText(task.title)).toBeVisible();
  await expect
    .poll(() => savedOffline(page))
    .toContain(`/projects/${team.key}/members`);

  await owner.api.request(updateTeamRoute, {
    params: { key: team.key },
    body: { visibility: "private" },
  });
  await page.getByRole("button", { name: "Display options" }).click();
  await page
    .getByRole("menu", { name: "Display options" })
    .getByRole("group", { name: "Ordering" })
    .getByRole("menuitemradio", { name: "Newest created" })
    .click();
  const notFound = page.getByRole("heading", { name: "Not found" });
  await expect(notFound).toBeVisible();
  await expect(page.locator("body")).not.toContainText(team.name);

  await page.reload();
  await expect(notFound).toBeVisible();
  await expect
    .poll(async () => {
      const saved = await savedOffline(page);
      return [team.id, team.key, team.name, task.title].filter((text) =>
        saved.includes(text),
      );
    })
    .toEqual([]);
  expect(await savedOffline(page)).toContain(project.name);
});
