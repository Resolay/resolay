import { randomBytes } from "node:crypto";
import {
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test("a member sees only the participating team and tasks available to them", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const visible = await api.request(createProjectRoute, {
    body: { key: `V${suffix}`, name: `Visible ${suffix}` },
  });
  const hidden = await api.request(createProjectRoute, {
    body: { key: `H${suffix}`, name: `Private ${suffix}` },
  });
  const reader = await newReader(api, visible);
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Shared ${suffix}`,
      leadTeamId: hidden.id,
      teamIds: [visible.id, hidden.id],
    },
  });
  const hiddenOutcome = await api.request(createOutcomeRoute, {
    body: { name: `Hidden ${suffix}`, leadTeamId: hidden.id },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: visible.id,
      outcomeId: outcome.id,
      title: "Visible task",
    },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: hidden.id,
      outcomeId: outcome.id,
      title: "Private task",
    },
  });
  await signIn(page, reader.credentials);
  const response = page.waitForResponse(
    (item) =>
      item.request().method() === "GET" &&
      new URL(item.url()).pathname === `/api/v1/outcomes/${outcome.id}`,
  );
  await page.goto(`/project/${outcome.id}`);
  expect((await response).status()).toBe(200);
  await expect(
    page.getByText(`${visible.name} (${visible.key})`).first(),
  ).toBeVisible();
  await expect(page.getByText("Visible task")).toBeVisible();
  await expect(page.getByText("0 of 1 tasks done").first()).toBeVisible();
  await expect(page.locator("body")).not.toContainText(hidden.name);
  await expect(page.locator("body")).not.toContainText(hidden.key);
  await expect(page.locator("body")).not.toContainText("Private task");
  const refused = page.waitForResponse(
    (item) =>
      item.request().method() === "GET" &&
      new URL(item.url()).pathname === `/api/v1/outcomes/${hiddenOutcome.id}`,
  );
  await page.goto(`/project/${hiddenOutcome.id}`);
  expect((await refused).status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
});
