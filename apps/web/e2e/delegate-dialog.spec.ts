import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createTaskRoute,
  createTeamRoute,
  getTaskRoute,
  meRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { admin } from "./instance.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test("delegate dialog groups people before agents, marks agents with their owner, and omits headings when only one group exists", async ({
  page,
}) => {
  const { api } = await workspace();
  const me = await api.request(meRoute);
  const suffix = randomBytes(3).toString("hex");
  const team = await api.request(createTeamRoute, {
    body: {
      key: `D${suffix.toUpperCase()}`,
      name: `Delegate ${suffix}`,
      visibility: "private",
    },
  });
  const person = await joinByInvite(api, {
    displayName: `Zed Person ${suffix}`,
    handle: `zed-${suffix}`,
    email: `zed-${suffix}@example.test`,
    password: passphrases.reader,
    role: "member",
  });
  const agent = await api.request(createAgentRoute, {
    body: {
      displayName: `AAA Agent ${suffix}`,
      handle: `aaa-agent-${suffix}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: person.id },
    body: { role: "member" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: `Delegate groups ${suffix}`,
      assigneeId: me.id,
    },
  });

  const agentLabel = `${agent.displayName} · agent of ${me.displayName}`;
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  await page.getByRole("button", { name: "Delegate to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  const select = dialog.getByLabel("Delegate");
  await expect(select.locator("option")).toHaveText([
    "Choose a person or agent",
    person.displayName,
    agentLabel,
  ]);
  await expect(
    select
      .locator("optgroup")
      .evaluateAll((groups) => groups.map((g) => g.getAttribute("label"))),
  ).resolves.toEqual(["People", "Agents"]);
  await expect(select.locator('optgroup[label="People"] option')).toHaveText([
    person.displayName,
  ]);
  await expect(select.locator('optgroup[label="Agents"] option')).toHaveText([
    agentLabel,
  ]);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: person.id },
  });
  await page.reload();
  await page.getByRole("button", { name: "Delegate to…" }).click();
  await expect(select.locator("optgroup")).toHaveCount(0);
  await expect(select.locator("option")).toHaveText([
    "Choose a person or agent",
    agentLabel,
  ]);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: person.id },
    body: { role: "member" },
  });
  await page.reload();
  await page.getByRole("button", { name: "Delegate to…" }).click();
  await expect(select.locator("optgroup")).toHaveCount(0);
  await expect(select.locator("option")).toHaveText([
    "Choose a person or agent",
    person.displayName,
  ]);
});

test("Cancel closes Delegate and Take back without changing the task, returns focus to the opener, and keeps the draft note", async ({
  page,
}) => {
  const { api } = await workspace();
  const me = await api.request(meRoute);
  const suffix = randomBytes(3).toString("hex");
  const team = await api.request(createTeamRoute, {
    body: {
      key: `C${suffix.toUpperCase()}`,
      name: `Cancel ${suffix}`,
      visibility: "private",
    },
  });
  const person = await joinByInvite(api, {
    displayName: `Pat Helper ${suffix}`,
    handle: `pat-${suffix}`,
    email: `pat-${suffix}@example.test`,
    password: passphrases.reader,
    role: "member",
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: person.id },
    body: { role: "member" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: `Cancel handoff ${suffix}`,
      assigneeId: me.id,
    },
  });
  const stored = () =>
    api.request(getTaskRoute, { params: { ref: task.id }, query: {} });

  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  const delegateTrigger = page.getByRole("button", { name: "Delegate to…" });
  await delegateTrigger.click();
  const delegateDialog = page.getByRole("dialog", { name: "Delegate to…" });
  await delegateDialog.getByLabel("Delegate").selectOption(person.id);
  await delegateDialog
    .getByLabel("Hand-off note")
    .fill("Keep this delegate draft.");
  await delegateDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(delegateDialog).toHaveCount(0);
  await expect(delegateTrigger).toBeFocused();
  expect((await stored()).delegateId).toBeNull();

  await delegateTrigger.click();
  await expect(delegateDialog.getByLabel("Hand-off note")).toContainText(
    "Keep this delegate draft.",
  );
  await delegateDialog
    .getByRole("button", { name: "Delegate", exact: true })
    .click();
  await expect(delegateDialog).toHaveCount(0);
  await expect.poll(async () => (await stored()).delegateId).toBe(person.id);

  const handBackTrigger = page.getByRole("button", { name: "Take back" });
  await handBackTrigger.click();
  const handBackDialog = page.getByRole("dialog", { name: "Take back" });
  await handBackDialog
    .getByLabel("Hand-off note")
    .fill("Keep this hand-back draft.");
  await handBackDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(handBackDialog).toHaveCount(0);
  await expect(handBackTrigger).toBeFocused();
  expect((await stored()).delegateId).toBe(person.id);

  await handBackTrigger.click();
  await expect(handBackDialog.getByLabel("Hand-off note")).toContainText(
    "Keep this hand-back draft.",
  );
});

test("closing the task page's Delegate dialog clears an earlier error", async ({
  page,
}) => {
  const { api } = await workspace();
  const me = await api.request(meRoute);
  const suffix = randomBytes(3).toString("hex");
  const team = await api.request(createTeamRoute, {
    body: {
      key: `E${suffix.toUpperCase()}`,
      name: `Errors ${suffix}`,
      visibility: "private",
    },
  });
  const person = await joinByInvite(api, {
    displayName: `Rae Helper ${suffix}`,
    handle: `rae-${suffix}`,
    email: `rae-${suffix}@example.test`,
    password: passphrases.reader,
    role: "member",
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: person.id },
    body: { role: "member" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: `Stale error ${suffix}`,
      assigneeId: me.id,
    },
  });

  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  const trigger = page.getByRole("button", { name: "Delegate to…" });
  await expect(trigger).toBeVisible();

  await page.route(`**/api/v1/tasks/${task.identifier}`, (route) => {
    const request = route.request();
    return request.method() === "PATCH"
      ? route.fallback({ headers: { ...request.headers(), "if-match": '"2"' } })
      : route.fallback();
  });

  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await dialog.getByLabel("Delegate").selectOption(person.id);
  await dialog.getByLabel("Hand-off note").fill("Check the task.");
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  await trigger.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});
