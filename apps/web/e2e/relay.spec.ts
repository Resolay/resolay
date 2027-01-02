import {
  createInviteRoute,
  createProjectRoute,
  createTaskRoute,
  meRoute,
} from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { admin, uniqueSuffix } from "./instance.ts";
import { boxesOf, resizeApp } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, fromItsOwnAddress, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

test("an admin sets up a project, delegates a task with a note, and closes it after the member hands it back", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const api = await signedInApi(admin);
  const suffix = uniqueSuffix();
  const member = {
    displayName: "Bob Builder",
    handle: `bob${suffix}`,
    email: `bob${suffix}@example.test`,
    password: passphrases.invitee,
  };
  const project = await api.request(createProjectRoute, {
    body: { key: `K${suffix.toUpperCase()}`, name: `Relay ${suffix}` },
  });
  const invite = await api.request(createInviteRoute, {
    body: { email: member.email },
  });

  const bob = await (await browser.newContext()).newPage();
  await fromItsOwnAddress(bob.context());
  await bob.goto(invite.url);
  await bob.getByLabel("Your name").fill(member.displayName);
  await bob.getByLabel("Handle").fill(member.handle);
  await bob.getByLabel("Password").fill(member.password);
  await bob.getByRole("button", { name: "Create account" }).click();
  await expect(bob.getByText("You are not in a team yet")).toBeVisible();

  const ada = await (await browser.newContext()).newPage();
  await signIn(ada, admin);
  await ada
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: project.name, exact: true })
    .click();
  await expect(ada).toHaveURL(`/teams/${project.key}`);
  await ada.getByRole("link", { name: "Team settings", exact: true }).click();

  const settings = ada
    .getByRole("navigation", { name: "Settings" })
    .getByRole("list", { name: project.name, exact: true });
  await settings.getByRole("link", { name: "Members", exact: true }).click();
  const members = ada.getByRole("region", { name: "Members" });
  await members
    .getByLabel("Add member")
    .selectOption({ label: `Bob Builder (@${member.handle})` });
  await members.getByRole("button", { name: "Add", exact: true }).click();
  await expect(members.getByLabel("Role of Bob Builder")).toHaveValue("member");

  await settings.getByRole("link", { name: "Statuses", exact: true }).click();
  const statuses = ada.getByRole("region", { name: "Statuses" });
  await statuses.getByLabel("New status").fill("In Review");
  await statuses.getByLabel("Type").selectOption("started");
  await statuses.getByRole("button", { name: "Add", exact: true }).click();
  await expect(statuses.getByText("In Review")).toBeVisible();

  await settings.getByRole("link", { name: "Labels", exact: true }).click();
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
  await ada
    .locator("main header")
    .getByRole("button", { name: "New task", exact: true })
    .click();
  const newTask = ada.getByRole("dialog");
  await newTask.getByLabel("Title").fill("Write the launch notes");
  await newTask.getByLabel("Description").fill("Cover the relay trail.");
  await chooseFromChip(propertyChip(newTask, "Priority"), "High");
  await chooseFromChip(propertyChip(newTask, "Assignee"), admin.displayName);
  await expect(
    newTask.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await newTask.getByRole("button", { name: "Create task" }).click();
  await ada.getByRole("link", { name: "Open", exact: true }).click();
  await expect(ada).toHaveURL(new RegExp(`/tasks/${project.key}-\\d+$`));
  const identifier = new URL(ada.url()).pathname.split("/").at(-1) ?? "";
  await expect(
    ada.getByRole("heading", { name: "Write the launch notes" }),
  ).toBeVisible();

  await ada.getByRole("button", { name: /^Labels(?::|$)/ }).click();
  await ada.getByRole("menuitemcheckbox", { name: "Web" }).click();
  await ada.keyboard.press("Escape");
  await expect(
    ada.getByRole("button", { name: /^Labels(?::|$)/ }),
  ).toContainText("Web");

  await ada.getByRole("button", { name: "Delegate to…" }).click();
  await resizeApp(ada, { width: 390, height: 844 });
  const delegate = ada.getByRole("dialog");
  await delegate.getByLabel("Delegate").selectOption({ label: "Bob Builder" });
  await delegate.getByLabel("Hand-off note").fill("Please check the copy.");
  const note = delegate.getByLabel("Hand-off note");
  await note.press("ControlOrMeta+A");
  await note.press("Alt+F10");
  await expect(delegate.getByRole("button", { name: "Bold" })).toBeFocused();
  await ada.keyboard.press("Escape");
  await expect(delegate).toBeVisible();
  await expect(note).toBeFocused();
  await note.press("ControlOrMeta+K");
  const linkInput = delegate.getByLabel("Link", { exact: true });
  await linkInput.fill("https://example.test");
  await linkInput.press("Enter");
  await note.press("ControlOrMeta+K");
  const [dialogBox, ...controls] = await boxesOf(
    delegate,
    linkInput,
    delegate.getByRole("button", { name: "Apply" }),
    delegate.getByRole("button", { name: "Remove link" }),
  );
  if (!dialogBox) throw new Error("Dialog has no bounds");
  for (const box of controls) {
    if (!box) throw new Error("Control has no bounds");
    expect(box.x).toBeGreaterThanOrEqual(dialogBox.x);
    expect(box.y).toBeGreaterThanOrEqual(dialogBox.y);
    expect(box.x + box.width).toBeLessThanOrEqual(
      dialogBox.x + dialogBox.width,
    );
    expect(box.y + box.height).toBeLessThanOrEqual(
      dialogBox.y + dialogBox.height,
    );
  }
  await ada.keyboard.press("Escape");
  await expect(delegate).toBeVisible();
  await expect(note).toBeFocused();
  await expect(note).toContainText("Please check the copy.");
  await note.press("ControlOrMeta+K");
  await delegate.getByRole("button", { name: "Remove link" }).click();
  await note.press("ControlOrMeta+Enter");
  await expect(delegate).toBeHidden();
  await ada.setViewportSize({ width: 1280, height: 720 });
  const adaActivity = ada.getByRole("region", { name: "Activity" });
  await expect(adaActivity).toContainText(
    "Ada Admin delegated the task to Bob Builder",
  );
  await expect(adaActivity).toContainText("Please check the copy.");

  await bob.goto("/");
  const link = bob.getByRole("link", { name: identifier });
  await expect(link).toContainText("Write the launch notes");
  await expect(bob.getByRole("listitem").filter({ has: link })).toContainText(
    "Delegated to you",
  );
  await link.click();
  await bob.getByLabel("Comment").fill("The copy reads well.");
  await bob.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(bob.getByRole("region", { name: "Activity" })).toContainText(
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
  const bobActivity = bob.getByRole("region", { name: "Activity" });
  await expect(bobActivity).toContainText(
    "Bob Builder handed the task back to the assignee",
  );
  await expect(bobActivity).toContainText("Ready to ship.");

  await bob.goto(`/teams/${project.key}`);
  await expect(bob.getByRole("link", { name: identifier })).toBeVisible();
  await expect(
    bob.getByRole("link", { name: "Team settings", exact: true }),
  ).toHaveCount(0);
  await bob.goto(`/teams/${project.key}/settings/members`);
  await expect(bob.getByRole("alert")).toContainText(
    "Only team owners and workspace admins",
  );
  await expect(bob.getByRole("region", { name: "Members" })).toHaveCount(0);

  await ada.goto("/");
  await ada.getByRole("link", { name: identifier }).click();
  await expect(ada.getByRole("region", { name: "Activity" })).toContainText(
    "The copy reads well.",
  );
  await ada.getByRole("button", { name: /^Status:/ }).click();
  await ada.getByRole("menuitem", { name: "Done" }).click();
  await expect(ada.getByRole("button", { name: /^Status:/ })).toContainText(
    "Done",
  );
  await expect(ada.getByRole("region", { name: "Activity" })).toContainText(
    "moved the task from Backlog to Done",
  );

  const next = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Send the launch notes",
      assigneeId: (await api.request(meRoute)).id,
    },
  });
  await ada.goto("/");
  await expect(
    ada.getByRole("link", { name: next.task.identifier }),
  ).toBeVisible();
  await expect(ada.getByRole("link", { name: identifier })).toHaveCount(0);

  await ada.goto(`/teams/${project.key}?view=board`);
  const done = ada.getByRole("region", { name: "Done" });
  await expect(done.getByRole("link", { name: identifier })).toContainText(
    "Write the launch notes",
  );
  await expect(ada.getByRole("region", { name: "In Review" })).toBeVisible();
  await ada.goto(`/teams/${project.key}?view=list`);
  await expect(
    ada.getByRole("region", { name: "Done" }).getByRole("link", {
      name: identifier,
    }),
  ).toBeVisible();
});
