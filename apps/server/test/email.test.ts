import {
  type ActorId,
  Instance,
  NotificationSettings,
  type UpdateNotificationSettings,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { parseConfig } from "../src/config.ts";
import {
  defaultNotificationSettings,
  mergedSettings,
} from "../src/domain/notification-settings.ts";
import { emailUnsubscribeToken } from "../src/email/unsubscribe-token.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import {
  appFor,
  type Credentials,
  publicUrl,
  secretKey,
  send,
  sendForm,
  type TestApp,
} from "./client.ts";
import { setUpWorkspace, type Workspace } from "./fixtures.ts";
import { person, refused } from "./task-fixtures.ts";

const smtpPassword = "hunter2-smtp-password";

const requiredEnvironment = {
  DATABASE_URL: "postgres://resolay@localhost:5432/resolay",
  RESOLAY_PUBLIC_URL: "https://resolay.example.test",
  RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
};

function configError(environment: Record<string, string>): string {
  try {
    parseConfig({ ...requiredEnvironment, ...environment });
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("parseConfig accepted the environment");
}

describe("email configuration", () => {
  test("email is off when both variables are unset or empty", () => {
    expect(parseConfig(requiredEnvironment).email).toBeNull();
    expect(
      parseConfig({
        ...requiredEnvironment,
        RESOLAY_SMTP_URL: "",
        RESOLAY_EMAIL_FROM: "",
      }).email,
    ).toBeNull();
  });

  test("both variables set configure the SMTP URL and the sender", () => {
    const { email } = parseConfig({
      ...requiredEnvironment,
      RESOLAY_SMTP_URL: `smtps://mailer:${smtpPassword}@smtp.example.test:465`,
      RESOLAY_EMAIL_FROM: "Resolay <resolay@example.test>",
    });
    expect(email?.smtpUrl.href).toBe(
      `smtps://mailer:${smtpPassword}@smtp.example.test:465`,
    );
    expect(email?.from).toBe("Resolay <resolay@example.test>");
  });

  test("the server refuses RESOLAY_SMTP_URL without RESOLAY_EMAIL_FROM, naming the missing one, and never echoes the password", () => {
    const message = configError({
      RESOLAY_SMTP_URL: `smtps://mailer:${smtpPassword}@smtp.example.test:465`,
    });
    expect(message).toMatch(/^Invalid configuration: RESOLAY_EMAIL_FROM /);
    expect(message).not.toContain(smtpPassword);
  });

  test("the server refuses RESOLAY_EMAIL_FROM without RESOLAY_SMTP_URL, naming the missing one", () => {
    expect(
      configError({ RESOLAY_EMAIL_FROM: "Resolay <resolay@example.test>" }),
    ).toMatch(/^Invalid configuration: RESOLAY_SMTP_URL /);
  });

  test("an SMTP URL that is not smtp or smtps is refused without echoing the password", () => {
    const message = configError({
      RESOLAY_SMTP_URL: `https://mailer:${smtpPassword}@smtp.example.test`,
      RESOLAY_EMAIL_FROM: "Resolay <resolay@example.test>",
    });
    expect(message).toMatch(/^Invalid configuration:/);
    expect(message).toContain("RESOLAY_SMTP_URL");
    expect(message).not.toContain(smtpPassword);
  });
});

async function settingsOf(
  app: TestApp,
  as: Credentials,
): Promise<NotificationSettings> {
  const sent = await send(app, "GET", "/api/v1/me/notification-settings", {
    as,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return NotificationSettings.parse(sent.body);
}

async function changeSettings(
  app: TestApp,
  as: Credentials,
  change: UpdateNotificationSettings,
): Promise<NotificationSettings> {
  const sent = await send(app, "PATCH", "/api/v1/me/notification-settings", {
    as,
    body: change,
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return NotificationSettings.parse(sent.body);
}

function unsubscribePath(token: string): string {
  return `/api/v1/email-unsubscribe?${new URLSearchParams({ token })}`;
}

async function unsubscribeTeam(): Promise<{
  workspace: Workspace;
  app: TestApp;
  ada: { credentials: Credentials; id: ActorId };
}> {
  const workspace = await setUpWorkspace();
  const ada = await person(workspace, "ada");
  return {
    workspace,
    app: appFor(workspace, { emailConfigured: true }),
    ada: { credentials: ada.credentials, id: ada.id as ActorId },
  };
}

const otherSecretKey = parseSecretKey(
  Buffer.alloc(32, 9).toString("base64"),
) as SecretKey;

describe("one-click unsubscribe", () => {
  test("a mail client's one-click POST, with no Origin and no cookie, turns the email channel off and nothing else", async () => {
    const { app, ada } = await unsubscribeTeam();
    const earlier: UpdateNotificationSettings = {
      notificationCategoryPreferences: { mentions: { mobile: false } },
      notificationChannelPreferences: { desktop: false },
    };
    await changeSettings(app, ada.credentials, earlier);
    const sent = await sendForm(
      app,
      unsubscribePath(emailUnsubscribeToken(secretKey, ada.id)),
      { "List-Unsubscribe": "One-Click" },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(204);
    expect(await settingsOf(app, ada.credentials)).toEqual(
      mergedSettings(mergedSettings(defaultNotificationSettings, earlier), {
        notificationChannelPreferences: { email: false },
      }),
    );
  });

  test("the web page's same-origin POST with the reader's session turns the email channel off", async () => {
    const { app, ada } = await unsubscribeTeam();
    const sent = await send(
      app,
      "POST",
      unsubscribePath(emailUnsubscribeToken(secretKey, ada.id)),
      { as: ada.credentials, origin: publicUrl.origin },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(204);
    expect(
      (await settingsOf(app, ada.credentials)).notificationChannelPreferences,
    ).toEqual({ desktop: true, mobile: true, email: false });
  });

  const spoiled: [string, (token: string, userId: ActorId) => string][] = [
    ["a tampered signature", (token) => `${token.slice(0, -2)}xx`],
    ["no signature", (_, userId) => userId],
    ["an extra part", (token) => `${token}.more`],
    [
      "another key's signature",
      (_, userId) => emailUnsubscribeToken(otherSecretKey, userId),
    ],
  ];

  test.each(spoiled)(
    "a token with %s is refused and changes nothing",
    async (_, spoil) => {
      const { app, ada } = await unsubscribeTeam();
      const sent = await sendForm(
        app,
        unsubscribePath(
          spoil(emailUnsubscribeToken(secretKey, ada.id), ada.id),
        ),
        { "List-Unsubscribe": "One-Click" },
      );
      refused(sent, "forbidden");
      expect(await settingsOf(app, ada.credentials)).toEqual(
        defaultNotificationSettings,
      );
    },
  );

  test("a GET with a valid token changes nothing", async () => {
    const { app, ada } = await unsubscribeTeam();
    const sent = await send(
      app,
      "GET",
      unsubscribePath(emailUnsubscribeToken(secretKey, ada.id)),
      { origin: null },
    );
    refused(sent, "not-found");
    expect(await settingsOf(app, ada.credentials)).toEqual(
      defaultNotificationSettings,
    );
  });
});

describe("the instance", () => {
  test("reports whether email is configured", async () => {
    const { workspace } = await unsubscribeTeam();
    for (const emailConfigured of [true, false]) {
      const sent = await send(
        appFor(workspace, { emailConfigured }),
        "GET",
        "/api/v1/instance",
      );
      expect(Instance.parse(sent.body).emailConfigured).toBe(emailConfigured);
    }
  });
});
