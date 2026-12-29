import {
  NotificationCategory,
  NotificationChannel,
  NotificationSettings,
  NotificationType,
  notificationCategoryOf,
  OutcomeNoticeKind,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import {
  defaultNotificationSettings,
  deliveryChannels,
  mergedSettings,
} from "../src/domain/notification-settings.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { appFor, type Credentials, send } from "./client.ts";
import { setMember, setUpWorkspace, type Workspace } from "./fixtures.ts";
import { newTask, person, projectWithStatuses } from "./task-fixtures.ts";

const emailConfigured = { emailConfigured: true };

const cells = NotificationCategory.options.flatMap((category) =>
  NotificationChannel.options.map((channel) => [category, channel] as const),
);

describe("delivery follows the preference grid", () => {
  test.each(cells)(
    "turning off %s for %s alone stops exactly that channel for that category's types",
    (category, channel) => {
      const settings = mergedSettings(defaultNotificationSettings, {
        notificationCategoryPreferences: { [category]: { [channel]: false } },
      });
      for (const type of NotificationType.options) {
        expect(deliveryChannels(settings, type, emailConfigured), type).toEqual(
          NotificationChannel.options.filter(
            (each) =>
              !(notificationCategoryOf[type] === category && each === channel),
          ),
        );
      }
      const expectedCategory: Record<OutcomeNoticeKind, NotificationCategory> =
        { mention: "mentions", posted: "statusChanges" };
      for (const kind of OutcomeNoticeKind.options) {
        expect(deliveryChannels(settings, kind, emailConfigured), kind).toEqual(
          NotificationChannel.options.filter(
            (each) =>
              !(expectedCategory[kind] === category && each === channel),
          ),
        );
      }
    },
  );

  test.each(NotificationChannel.options)(
    "turning off the %s switch stops that channel for every category",
    (channel) => {
      const settings = mergedSettings(defaultNotificationSettings, {
        notificationChannelPreferences: { [channel]: false },
      });
      for (const type of NotificationType.options) {
        expect(deliveryChannels(settings, type, emailConfigured), type).toEqual(
          NotificationChannel.options.filter((each) => each !== channel),
        );
      }
    },
  );

  test("every category uses every channel by default", () => {
    for (const type of NotificationType.options) {
      expect(
        deliveryChannels(defaultNotificationSettings, type, emailConfigured),
      ).toEqual(NotificationChannel.options);
    }
  });

  test("email delivers nothing while the server has no email configured", () => {
    for (const type of NotificationType.options) {
      expect(
        deliveryChannels(defaultNotificationSettings, type, {
          emailConfigured: false,
        }),
      ).toEqual(["desktop", "mobile"]);
    }
  });
});

async function settingsOf(
  workspace: Workspace,
  as: Credentials,
  app = workspace.app,
): Promise<NotificationSettings> {
  const sent = await send(app, "GET", "/api/v1/me/notification-settings", {
    as,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return NotificationSettings.parse(sent.body);
}

async function patchSettings(
  workspace: Workspace,
  as: Credentials,
  body: unknown,
  app = workspace.app,
): Promise<NotificationSettings> {
  const sent = await send(app, "PATCH", "/api/v1/me/notification-settings", {
    as,
    body,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return NotificationSettings.parse(sent.body);
}

describe("notification settings", () => {
  test("a person starts with every category and channel on, and email shown off while email is not configured", async () => {
    const workspace = await setUpWorkspace();
    const withEmail = appFor(workspace, { emailConfigured: true });
    expect(await settingsOf(workspace, workspace.admin, withEmail)).toEqual(
      defaultNotificationSettings,
    );
    const shown = await settingsOf(workspace, workspace.admin);
    expect(shown.notificationChannelPreferences).toEqual({
      desktop: true,
      mobile: true,
      email: false,
    });
    for (const category of NotificationCategory.options) {
      expect(shown.notificationCategoryPreferences[category].email).toBe(false);
    }
  });

  test("PATCH merges into the stored preferences", async () => {
    const workspace = await setUpWorkspace();
    const withEmail = appFor(workspace, { emailConfigured: true });
    await patchSettings(
      workspace,
      workspace.admin,
      { notificationCategoryPreferences: { mentions: { mobile: false } } },
      withEmail,
    );
    const merged = await patchSettings(
      workspace,
      workspace.admin,
      {
        notificationCategoryPreferences: { statusChanges: { email: false } },
        notificationChannelPreferences: { desktop: false },
      },
      withEmail,
    );
    expect(merged).toEqual(
      mergedSettings(defaultNotificationSettings, {
        notificationCategoryPreferences: {
          mentions: { mobile: false },
          statusChanges: { email: false },
        },
        notificationChannelPreferences: { desktop: false },
      }),
    );
    expect(await settingsOf(workspace, workspace.admin, withEmail)).toEqual(
      merged,
    );
  });

  test("the Inbox gets every notification with every category and channel off", async () => {
    const workspace = await setUpWorkspace();
    const ada = await person(workspace, "ada");
    const bob = await person(workspace, "bob");
    const project = await projectWithStatuses(
      workspace,
      ada.credentials,
      "ENG",
    );
    await setMember(workspace, "ENG", bob.id);
    const off = { desktop: false, mobile: false, email: false };
    await patchSettings(workspace, bob.credentials, {
      notificationCategoryPreferences: Object.fromEntries(
        NotificationCategory.options.map((category) => [category, off]),
      ),
      notificationChannelPreferences: off,
    });
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Export",
      assigneeId: bob.id,
    });
    await fanOut(database(workspace.pool));
    const sent = await send(workspace.app, "GET", "/api/v1/notifications", {
      as: bob.credentials,
    });
    expect(sent.body).toMatchObject({
      data: [{ type: "taskAssignedToYou" }],
    });
  });
});
