import { expect, type Page, test } from "@playwright/test";
import { createInviteRoute, listProjectsRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { admin } from "./instance.ts";

const member = {
  displayName: "Bob Builder",
  handle: "bob",
  email: "bob@example.test",
  password: "another correct horse battery",
};

async function signIn(page: Page, credentials: typeof admin) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "On me" })).toBeVisible();
}

test("an admin sets up a project, delegates a task with a note, and closes it after the member hands it back", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const api = await signedInApi(admin);
  const [project] = await api.requestAll(listProjectsRoute);
  if (!project) throw new Error("Setup creates a first project");
  const invite = await api.request(createInviteRoute, {
    body: { email: member.email },
  });

  const bob = await (await browser.newContext()).newPage();
  await bob.goto(invite.url);
  await bob.getByLabel("Your name").fill(member.displayName);
  await bob.getByLabel("Handle").fill(member.handle);
  await bob.getByLabel("Password").fill(member.password);
  await bob.getByRole("button", { name: "Create account" }).click();
  await expect(bob.getByText("Nothing on you")).toBeVisible();

  const ada = await (await browser.newContext()).newPage();
  await signIn(ada, admin);
  await ada.getByRole("button", { name: "Projects" }).click();
  await ada.getByRole("menuitem", { name: project.name }).click();
  await expect(ada).toHaveURL(`/projects/${project.key}`);
  await ada.getByRole("link", { name: "Settings" }).click();

  const members = ada.getByRole("region", { name: "Members" });
  await members
    .getByLabel("Add member")
    .selectOption({ label: "Bob Builder (@bob)" });
  await members.getByRole("button", { name: "Add", exact: true }).click();
  await expect(members.getByLabel("Role of Bob Builder")).toHaveValue("member");

  const statuses = ada.getByRole("region", { name: "Statuses" });
  await statuses.getByLabel("New status").fill("In Review");
  await statuses.getByLabel("Type").selectOption("started");
  await statuses.getByRole("button", { name: "Add", exact: true }).click();
  await expect(statuses.getByText("In Review")).toBeVisible();

  const labels = ada.getByRole("region", { name: "Labels" });
  await labels.getByLabel("New label group").fill("Area");
  await labels.getByRole("button", { name: "Add group" }).click();
  const group = labels.getByLabel("Group", { exact: true });
  await expect(group).toContainText("Area");
  await labels.getByLabel("New label", { exact: true }).fill("Web");
  await group.selectOption({ label: "Area" });
  await labels.getByRole("button", { name: "Add", exact: true }).click();
  await expect(labels.getByRole("listitem")).toContainText(["Web"]);

  await ada
    .getByRole("link", { name: `${project.key} · ${project.name}` })
    .click();
  await ada.getByRole("button", { name: "New task" }).click();
  const newTask = ada.getByRole("dialog");
  await newTask.getByLabel("Title").fill("Write the launch notes");
  await newTask.getByLabel("Description").fill("Cover the relay trail.");
  await newTask.getByLabel("Priority").selectOption({ label: "High" });
  await newTask
    .getByLabel("Assignee")
    .selectOption({ label: admin.displayName });
  await newTask.getByRole("button", { name: "Create task" }).click();
  await expect(ada).toHaveURL(new RegExp(`/tasks/${project.key}-\\d+$`));
  const identifier = new URL(ada.url()).pathname.split("/").at(-1) ?? "";
  await expect(
    ada.getByRole("heading", { name: "Write the launch notes" }),
  ).toBeVisible();

  await ada.getByRole("button", { name: "Labels" }).click();
  await ada.getByRole("menuitem", { name: "Web" }).click();
  await expect(ada.getByRole("button", { name: "Labels" })).toContainText(
    "Web",
  );

  await ada.getByRole("button", { name: "Delegate to…" }).click();
  const delegate = ada.getByRole("dialog");
  await delegate.getByLabel("Delegate").selectOption({ label: "Bob Builder" });
  await delegate.getByLabel("Hand-off note").fill("Please check the copy.");
  await delegate.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(delegate).toBeHidden();
  const adaRelay = ada.getByRole("region", { name: "Relay trail" });
  await expect(adaRelay).toContainText(
    "Ada Admin delegated the task to Bob Builder",
  );
  await expect(adaRelay).toContainText("Please check the copy.");

  await bob.goto("/");
  const row = bob.getByRole("link", { name: identifier });
  await expect(row).toContainText("Write the launch notes");
  await expect(row).toContainText("Delegate");
  await row.click();
  await bob.getByLabel("Comment").fill("The copy reads well.");
  await bob.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(bob.getByRole("region", { name: "Timeline" })).toContainText(
    "The copy reads well.",
  );
  await bob.getByRole("button", { name: "Hand back" }).click();
  await bob
    .getByRole("dialog")
    .getByLabel("Hand-off note")
    .fill("Ready to ship.");
  await bob
    .getByRole("dialog")
    .getByRole("button", { name: "Hand back" })
    .click();
  const bobRelay = bob.getByRole("region", { name: "Relay trail" });
  await expect(bobRelay.getByRole("listitem")).toHaveCount(3);
  await expect(bobRelay).toContainText(
    "Bob Builder handed the task back to the assignee",
  );
  await expect(bobRelay).toContainText("Ready to ship.");

  await bob.goto(`/projects/${project.key}`);
  await expect(bob.getByRole("link", { name: "Settings" })).toHaveCount(0);
  await bob.goto(`/projects/${project.key}/settings`);
  await expect(bob.getByRole("alert")).toContainText(
    "Only project admins and workspace admins",
  );
  await expect(bob.getByRole("region", { name: "Members" })).toHaveCount(0);

  await ada.goto("/");
  await ada.getByRole("link", { name: identifier }).click();
  await expect(ada.getByRole("region", { name: "Timeline" })).toContainText(
    "The copy reads well.",
  );
  await ada.getByRole("button", { name: "Status" }).click();
  await ada.getByRole("menuitem", { name: "Done" }).click();
  await expect(ada.getByRole("button", { name: "Status" })).toContainText(
    "Done",
  );
  await expect(ada.getByRole("region", { name: "Timeline" })).toContainText(
    "moved the task from Backlog to Done",
  );

  await ada.goto("/");
  await expect(ada.getByRole("link", { name: identifier })).toHaveCount(0);

  await ada.goto(`/projects/${project.key}?view=board`);
  const done = ada.getByRole("region", { name: "Done" });
  await expect(done.getByRole("link", { name: identifier })).toContainText(
    "Write the launch notes",
  );
  await expect(ada.getByRole("region", { name: "In Review" })).toBeVisible();
  await ada.getByRole("link", { name: "List" }).click();
  await expect(
    ada.getByRole("region", { name: "Done" }).getByRole("link", {
      name: identifier,
    }),
  ).toBeVisible();
});
