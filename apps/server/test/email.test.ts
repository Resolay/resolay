import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type ActorId,
  Comment,
  Instance,
  Notification,
  type NotificationCategory,
  NotificationSettings,
  page,
  type UpdateNotificationSettings,
} from "@resolay/schema";
import { SMTPServer } from "smtp-server";
import { describe, expect, onTestFinished, test } from "vitest";
import { parseConfig } from "../src/config.ts";
import { database } from "../src/db/client.ts";
import {
  defaultNotificationSettings,
  mergedSettings,
} from "../src/domain/notification-settings.ts";
import {
  type EmailDelivery,
  emailDelivery,
  queueEmailDigests,
} from "../src/email/digest.ts";
import { emailUnsubscribeToken } from "../src/email/unsubscribe-token.ts";
import {
  type DispatcherDependencies,
  dispatchOnce,
  fanOut,
  sendDue,
} from "../src/events/dispatcher.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import {
  appFor,
  type Credentials,
  dispatcherFor,
  loopbackAllowed,
  publicUrl,
  secretKey,
  send,
  sendForm,
  type TestApp,
} from "./client.ts";
import {
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  refused,
  type TestProject,
  written,
} from "./task-fixtures.ts";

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

async function workspaceForThisTest(): Promise<Workspace> {
  const workspace = await setUpWorkspace();
  onTestFinished(() => workspace.pool.end());
  return workspace;
}

async function unsubscribeTeam(): Promise<{
  workspace: Workspace;
  app: TestApp;
  ada: { credentials: Credentials; id: ActorId };
}> {
  const workspace = await workspaceForThisTest();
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

const smtpUser = "mailer";
const sender = "Resolay <resolay@example.test>";

type ReceivedMail = { mailFrom: string; rcptTo: string[]; raw: string };

type SmtpReceiver = {
  url: URL;
  received: ReceivedMail[];
  dataAttempts: () => number;
  refuseNext: (code: number, text: string) => void;
};

async function smtpReceiver(): Promise<SmtpReceiver> {
  const received: ReceivedMail[] = [];
  const refusals: { code: number; text: string }[] = [];
  let dataAttempts = 0;
  const server = new SMTPServer({
    disabledCommands: ["STARTTLS"],
    allowInsecureAuth: true,
    onAuth(auth, _session, callback) {
      if (auth.username === smtpUser && auth.password === smtpPassword) {
        callback(null, { user: auth.username });
      } else {
        callback(new Error("Authentication failed"));
      }
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        dataAttempts += 1;
        const refusal = refusals.shift();
        if (refusal) {
          callback(
            Object.assign(new Error(refusal.text), {
              responseCode: refusal.code,
            }),
          );
          return;
        }
        const { mailFrom, rcptTo } = session.envelope;
        received.push({
          mailFrom: mailFrom ? mailFrom.address : "",
          rcptTo: rcptTo.map(({ address }) => address),
          raw: Buffer.concat(chunks).toString("utf8"),
        });
        callback();
      });
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(resolve)));
  const { port } = server.server.address() as AddressInfo;
  return {
    url: new URL(`smtp://${smtpUser}:${smtpPassword}@127.0.0.1:${port}`),
    received,
    dataAttempts: () => dataAttempts,
    refuseNext: (code, text) => refusals.push({ code, text }),
  };
}

type ParsedMail = {
  headers: Map<string, string>;
  text: string;
  html: string;
};

function headersOf(block: string): Map<string, string> {
  return new Map(
    block
      .replace(/\r\n[ \t]+/g, " ")
      .split("\r\n")
      .map((line) => {
        const colon = line.indexOf(":");
        return [
          line.slice(0, colon).toLowerCase(),
          line.slice(colon + 1).trim(),
        ];
      }),
  );
}

function decodedBody(headers: Map<string, string>, body: string): string {
  switch (headers.get("content-transfer-encoding")?.toLowerCase()) {
    case "quoted-printable":
      return Buffer.from(
        body
          .replace(/=\r\n/g, "")
          .replace(/=([0-9A-F]{2})/g, (_, hex: string) =>
            String.fromCharCode(Number.parseInt(hex, 16)),
          ),
        "latin1",
      ).toString("utf8");
    case "base64":
      return Buffer.from(body, "base64").toString("utf8");
    default:
      return body;
  }
}

function parseMail(raw: string): ParsedMail {
  const split = (text: string) => {
    const end = text.indexOf("\r\n\r\n");
    return [text.slice(0, end), text.slice(end + 4)] as const;
  };
  const [head, body] = split(raw);
  const headers = headersOf(head);
  const boundary = /boundary="?([^";]+)"?/.exec(
    headers.get("content-type") ?? "",
  )?.[1];
  const parts = body
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((part) => {
      const [partHead, partBody] = split(part.replace(/^\r\n/, ""));
      const partHeaders = headersOf(partHead);
      return {
        type: partHeaders.get("content-type") ?? "",
        body: decodedBody(partHeaders, partBody.replace(/\r\n$/, "")).replace(
          /\r\n/g,
          "\n",
        ),
      };
    });
  const partOf = (type: string) =>
    parts.find((part) => part.type.startsWith(type))?.body ?? "";
  return { headers, text: partOf("text/plain"), html: partOf("text/html") };
}

function notificationLines(mail: ParsedMail): string[] {
  const [groups = ""] = mail.text.split("\n-- \n");
  return groups
    .split("\n")
    .filter((line) => line && !line.startsWith("> ") && !/^https:/.test(line));
}

type Person = { credentials: Credentials; id: ActorId };

type EmailTeam = {
  workspace: Workspace;
  project: TestProject;
  ada: Person;
  bob: Person;
  receiver: SmtpReceiver;
  dispatcher: (digestDelaySeconds?: number) => DispatcherDependencies;
};

async function emailTeam(): Promise<EmailTeam> {
  const workspace = await workspaceForThisTest();
  const ada = await person(workspace, "ada");
  const bob = await person(workspace, "bob");
  const project = await projectWithStatuses(workspace, ada.credentials, "ENG");
  await setMember(workspace, "ENG", bob.id);
  const receiver = await smtpReceiver();
  return {
    workspace,
    project,
    ada: { credentials: ada.credentials, id: ada.id as ActorId },
    bob: { credentials: bob.credentials, id: bob.id as ActorId },
    receiver,
    dispatcher: (digestDelaySeconds = 0) =>
      dispatcherFor(
        workspace,
        loopbackAllowed,
        emailDelivery(
          { smtpUrl: receiver.url, from: sender },
          digestDelaySeconds,
        ),
      ),
  };
}

async function commentOn(
  workspace: Workspace,
  as: Credentials,
  ref: string,
  body: string,
): Promise<Comment> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${ref}/comments`,
    { as, body: { body } },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return Comment.parse(sent.body);
}

async function inboxOf(
  workspace: Workspace,
  as: Credentials,
): Promise<Notification[]> {
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/notifications?includeSnoozed=true",
    { as },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return page(Notification).parse(sent.body).data;
}

async function notificationOn(
  workspace: Workspace,
  as: Credentials,
  identifier: string,
): Promise<Notification> {
  const found = (await inboxOf(workspace, as)).find(
    (each) => each.task.identifier === identifier,
  );
  if (!found) throw new Error(`No notification on ${identifier}`);
  return found;
}

async function act(
  workspace: Workspace,
  as: Credentials,
  method: string,
  path: string,
  body?: unknown,
): Promise<void> {
  const sent = await send(workspace.app, method, path, {
    as,
    ...(body === undefined ? {} : { body }),
  });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
}

async function makeDigestsDue(workspace: Workspace): Promise<void> {
  await workspace.pool.query(
    "UPDATE notification_email SET next_attempt_at = now() WHERE state = 'pending'",
  );
}

function onlyMail(receiver: SmtpReceiver): ParsedMail {
  expect(receiver.received).toHaveLength(1);
  const [mail] = receiver.received;
  return parseMail(mail?.raw ?? "");
}

describe("exit criterion 5: email digests", () => {
  test("an unread notification sends one digest after the delay, grouped by task with task links, Settings and unsubscribe links, both parts, and both List-Unsubscribe headers, and nothing before the delay", async () => {
    const { workspace, project, ada, bob, receiver, dispatcher } =
      await emailTeam();
    const digestDelaySeconds = 2;
    const deps = dispatcher(digestDelaySeconds);
    const exported = await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Export",
      assigneeId: bob.id,
    });
    await commentOn(workspace, ada.credentials, exported.id, "Looks good");
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Import",
      description: "Ask @bob",
    });
    await dispatchOnce(deps);
    expect(receiver.received).toEqual([]);

    await sleep(digestDelaySeconds * 1000 + 200);
    await dispatchOnce(deps);
    await dispatchOnce(deps);

    expect(
      receiver.received.map(({ mailFrom, rcptTo }) => ({ mailFrom, rcptTo })),
    ).toEqual([
      { mailFrom: "resolay@example.test", rcptTo: ["bob@example.test"] },
    ]);
    const mail = onlyMail(receiver);
    expect(mail.headers.get("subject")).toBe(
      "3 unread notifications in Resolay",
    );
    expect(mail.headers.get("from")).toBe(sender);
    expect(mail.headers.get("to")).toBe("bob@example.test");
    expect(mail.headers.get("list-unsubscribe-post")).toBe(
      "List-Unsubscribe=One-Click",
    );
    const oneClick = /^<(.+)>$/.exec(
      mail.headers.get("list-unsubscribe") ?? "",
    )?.[1];
    const token = new URL(oneClick ?? "").searchParams.get("token");
    expect(oneClick).toBe(
      `https://resolay.test/api/v1/email-unsubscribe?token=${token}`,
    );
    expect(mail.text).toBe(
      [
        "ada mentioned you in ENG-2 Import",
        "https://resolay.test/tasks/ENG-2",
        "",
        "ada assigned ENG-1 Export to you",
        "ada commented on ENG-1 Export",
        "> Looks good",
        "https://resolay.test/tasks/ENG-1",
        "",
        "-- ",
        "Settings > Notifications: https://resolay.test/settings/notifications",
        `Unsubscribe: https://resolay.test/email-unsubscribe?token=${token}`,
      ].join("\n"),
    );
    const lines = [
      '<li>ada mentioned you in <a href="https://resolay.test/tasks/ENG-2">ENG-2</a> Import</li>',
      '<li>ada assigned <a href="https://resolay.test/tasks/ENG-1">ENG-1</a> Export to you</li>',
      '<li>ada commented on <a href="https://resolay.test/tasks/ENG-1">ENG-1</a> Export<blockquote>Looks good</blockquote></li>',
      '<a href="https://resolay.test/settings/notifications">Settings &gt; Notifications</a>',
      `<a href="https://resolay.test/email-unsubscribe?token=${token}">Unsubscribe</a>`,
    ];
    const positions = lines.map((line) => mail.html.indexOf(line));
    expect(
      positions.every((position) => position >= 0),
      mail.html,
    ).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    for (const shown of await inboxOf(workspace, bob.credentials)) {
      expect(shown.emailedAt).not.toBeNull();
    }
  }, 20_000);

  test("a notification read before the delay sends no digest, and neither does one archived or snoozed", async () => {
    const { workspace, project, ada, bob, receiver, dispatcher } =
      await emailTeam();
    const digestDelaySeconds = 2;
    const deps = dispatcher(digestDelaySeconds);
    for (const title of ["Read", "Archived", "Snoozed"]) {
      await newTask(workspace, ada.credentials, {
        projectId: project.id,
        title,
        assigneeId: bob.id,
      });
    }
    await dispatchOnce(deps);
    const [read, archived, snoozed] = await Promise.all(
      ["ENG-1", "ENG-2", "ENG-3"].map((identifier) =>
        notificationOn(workspace, bob.credentials, identifier),
      ),
    );
    await act(
      workspace,
      bob.credentials,
      "PATCH",
      `/api/v1/notifications/${read?.id}`,
      {
        read: true,
      },
    );
    await act(
      workspace,
      bob.credentials,
      "POST",
      `/api/v1/notifications/${archived?.id}/archive`,
    );
    await act(
      workspace,
      bob.credentials,
      "PATCH",
      `/api/v1/notifications/${snoozed?.id}`,
      {
        snoozedUntilAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    );

    await sleep(digestDelaySeconds * 1000 + 200);
    await dispatchOnce(deps);

    expect(receiver.received).toEqual([]);
  }, 20_000);

  test("two dispatchers running at once send one digest, once", async () => {
    const { workspace, project, ada, bob, receiver, dispatcher } =
      await emailTeam();
    for (const title of ["One", "Two"]) {
      await newTask(workspace, ada.credentials, {
        projectId: project.id,
        title,
        assigneeId: bob.id,
      });
    }
    await fanOut(database(workspace.pool));
    await Promise.all(
      [dispatcher(), dispatcher(), dispatcher()].map((deps) =>
        dispatchOnce(deps),
      ),
    );
    await dispatchOnce(dispatcher());
    expect(onlyMail(receiver).headers.get("subject")).toBe(
      "2 unread notifications in Resolay",
    );
  });

  test("the one-click unsubscribe in a digest's List-Unsubscribe header turns the email channel off, and the next notification sends nothing", async () => {
    const { workspace, project, ada, bob, receiver, dispatcher } =
      await emailTeam();
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "First",
      assigneeId: bob.id,
    });
    await dispatchOnce(dispatcher());
    const oneClick = new URL(
      /^<(.+)>$/.exec(
        onlyMail(receiver).headers.get("list-unsubscribe") ?? "",
      )?.[1] ?? "",
    );
    const app = appFor(workspace, { emailConfigured: true });
    const sent = await sendForm(app, `${oneClick.pathname}${oneClick.search}`, {
      "List-Unsubscribe": "One-Click",
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(204);
    expect(await settingsOf(app, bob.credentials)).toEqual(
      mergedSettings(defaultNotificationSettings, {
        notificationChannelPreferences: { email: false },
      }),
    );

    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Second",
      assigneeId: bob.id,
    });
    await dispatchOnce(dispatcher());
    expect(receiver.received).toHaveLength(1);
  });
});

const lineOfCategory: Record<NotificationCategory, string> = {
  statusChanges: "ada completed ENG-4 Delta",
  commentsAndReplies: "ada commented on ENG-3 Gamma",
  mentions: "ada mentioned you in ENG-2 Beta",
  assignments: "ada assigned ENG-1 Alpha to you",
};

async function oneNotificationPerCategory({
  workspace,
  project,
  ada,
  bob,
}: EmailTeam): Promise<void> {
  await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Alpha",
    assigneeId: bob.id,
  });
  await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title: "Beta",
    description: "Over to @bob",
  });
  const gamma = await newTask(workspace, bob.credentials, {
    projectId: project.id,
    title: "Gamma",
  });
  const delta = await newTask(workspace, bob.credentials, {
    projectId: project.id,
    title: "Delta",
  });
  await commentOn(workspace, ada.credentials, gamma.id, "Noted");
  written(
    await patchTask(workspace, ada.credentials, delta.id, {
      statusId: project.statuses.done,
    }),
  );
}

describe("exit criterion 3: the email column of the preference grid", () => {
  test.each(Object.keys(lineOfCategory) as NotificationCategory[])(
    "turning off email for %s alone stops exactly that category's email, and the Inbox still gets it",
    async (category) => {
      const team = await emailTeam();
      const app = appFor(team.workspace, { emailConfigured: true });
      await changeSettings(app, team.bob.credentials, {
        notificationCategoryPreferences: { [category]: { email: false } },
      });
      await oneNotificationPerCategory(team);
      await dispatchOnce(team.dispatcher());
      expect(notificationLines(onlyMail(team.receiver))).toEqual(
        Object.entries(lineOfCategory).flatMap(([each, line]) =>
          each === category ? [] : [line],
        ),
      );
      expect(
        (await inboxOf(team.workspace, team.bob.credentials))
          .map(({ category: each }) => each)
          .sort(),
      ).toEqual(Object.keys(lineOfCategory).sort());
    },
  );

  test("turning off the email switch stops every email, and the Inbox still gets every notification", async () => {
    const team = await emailTeam();
    const app = appFor(team.workspace, { emailConfigured: true });
    await changeSettings(app, team.bob.credentials, {
      notificationChannelPreferences: { email: false },
    });
    await oneNotificationPerCategory(team);
    await dispatchOnce(team.dispatcher());
    expect(team.receiver.received).toEqual([]);
    expect(await inboxOf(team.workspace, team.bob.credentials)).toHaveLength(4);
  });
});

describe("a send re-reads the notifications", () => {
  const changes: [
    string,
    (team: EmailTeam, alpha: Notification) => Promise<void>,
  ][] = [
    [
      "read",
      ({ workspace, bob }, alpha) =>
        act(
          workspace,
          bob.credentials,
          "PATCH",
          `/api/v1/notifications/${alpha.id}`,
          {
            read: true,
          },
        ),
    ],
    [
      "archived",
      ({ workspace, bob }, alpha) =>
        act(
          workspace,
          bob.credentials,
          "POST",
          `/api/v1/notifications/${alpha.id}/archive`,
        ),
    ],
    [
      "snoozed",
      ({ workspace, bob }, alpha) =>
        act(
          workspace,
          bob.credentials,
          "PATCH",
          `/api/v1/notifications/${alpha.id}`,
          {
            snoozedUntilAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
        ),
    ],
    [
      "no longer allowed for email by its category",
      ({ workspace, bob }) =>
        act(
          workspace,
          bob.credentials,
          "PATCH",
          "/api/v1/me/notification-settings",
          {
            notificationCategoryPreferences: { assignments: { email: false } },
          },
        ),
    ],
    [
      "on a task the person can no longer read",
      async ({ workspace }) => {
        const ops = await createProject(workspace, workspace.admin, "OPS");
        written(
          await patchTask(workspace, workspace.admin, "ENG-1", {
            projectId: ops.id,
          }),
        );
      },
    ],
  ];

  test.each(changes)(
    "a notification %s after the digest was queued is left out",
    async (_, change) => {
      const team = await emailTeam();
      const { workspace, project, ada, bob, receiver, dispatcher } = team;
      await newTask(workspace, ada.credentials, {
        projectId: project.id,
        title: "Alpha",
        assigneeId: bob.id,
      });
      await newTask(workspace, ada.credentials, {
        projectId: project.id,
        title: "Beta",
        description: "Over to @bob",
      });
      const deps = dispatcher();
      await fanOut(deps.db);
      expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
      await change(
        team,
        await notificationOn(workspace, bob.credentials, "ENG-1"),
      );
      await sendDue(deps);
      const mail = onlyMail(receiver);
      expect(mail.headers.get("subject")).toBe(
        "1 unread notification in Resolay",
      );
      expect(notificationLines(mail)).toEqual([
        "ada mentioned you in ENG-2 Beta",
      ]);
    },
  );

  test("a digest whose notifications were all read before the send sends nothing, and is not retried", async () => {
    const { workspace, project, ada, bob, receiver, dispatcher } =
      await emailTeam();
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Alpha",
      assigneeId: bob.id,
    });
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    const alpha = await notificationOn(workspace, bob.credentials, "ENG-1");
    await act(
      workspace,
      bob.credentials,
      "POST",
      "/api/v1/notifications/read-all",
      {
        upToId: alpha.id,
      },
    );
    await sendDue(deps);
    await makeDigestsDue(workspace);
    await dispatchOnce(deps);
    expect(receiver.dataAttempts()).toBe(0);
  });

  test("a digest queued before the person turned the email switch off sends nothing", async () => {
    const { workspace, project, ada, bob, receiver, dispatcher } =
      await emailTeam();
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Alpha",
      assigneeId: bob.id,
    });
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await changeSettings(
      appFor(workspace, { emailConfigured: true }),
      bob.credentials,
      { notificationChannelPreferences: { email: false } },
    );
    await sendDue(deps);
    expect(receiver.dataAttempts()).toBe(0);
  });

  test("a comment deleted before the send keeps its line and leaves its text out", async () => {
    const { workspace, project, ada, bob, receiver, dispatcher } =
      await emailTeam();
    const alpha = await newTask(workspace, bob.credentials, {
      projectId: project.id,
      title: "Alpha",
    });
    const posted = await commentOn(
      workspace,
      ada.credentials,
      alpha.id,
      "the deploy key is swordfish",
    );
    const deps = dispatcher();
    await fanOut(deps.db);
    await queueEmailDigests(deps.db, emailOf(deps));
    await act(
      workspace,
      ada.credentials,
      "DELETE",
      `/api/v1/comments/${posted.id}`,
    );
    await sendDue(deps);
    const mail = onlyMail(receiver);
    expect(notificationLines(mail)).toEqual(["ada commented on ENG-1 Alpha"]);
    expect(mail.text).not.toContain("swordfish");
    expect(mail.html).not.toContain("swordfish");
  });
});

describe("SMTP replies", () => {
  async function oneDigest(team: EmailTeam): Promise<DispatcherDependencies> {
    await newTask(team.workspace, team.ada.credentials, {
      projectId: team.project.id,
      title: "Alpha",
      assigneeId: team.bob.id,
    });
    return team.dispatcher();
  }

  async function digestRows(workspace: Workspace) {
    const { rows } = await workspace.pool.query(
      `SELECT state, attempt, last_status AS "lastStatus", last_error AS "lastError" FROM notification_email`,
    );
    return rows;
  }

  test("a 4xx reply is retried on the schedule, and a later attempt delivers the digest", async () => {
    const team = await emailTeam();
    const deps = await oneDigest(team);
    team.receiver.refuseNext(451, "Try again later");
    await dispatchOnce(deps);
    expect(team.receiver.received).toEqual([]);
    expect(await digestRows(team.workspace)).toMatchObject([
      { state: "pending", attempt: 1, lastStatus: 451 },
    ]);
    await makeDigestsDue(team.workspace);
    await dispatchOnce(deps);
    expect(team.receiver.dataAttempts()).toBe(2);
    expect(onlyMail(team.receiver).headers.get("subject")).toBe(
      "1 unread notification in Resolay",
    );
    expect(await digestRows(team.workspace)).toMatchObject([
      { state: "succeeded", attempt: 2, lastStatus: 250, lastError: null },
    ]);
  });

  test("a 5xx reply is dead at once with its reply code and text, and is never retried", async () => {
    const team = await emailTeam();
    const deps = await oneDigest(team);
    team.receiver.refuseNext(550, "Mailbox unavailable");
    await dispatchOnce(deps);
    await makeDigestsDue(team.workspace);
    await dispatchOnce(deps);
    expect(team.receiver.dataAttempts()).toBe(1);
    expect(team.receiver.received).toEqual([]);
    const [row] = await digestRows(team.workspace);
    expect(row).toMatchObject({ state: "dead", attempt: 1, lastStatus: 550 });
    expect(row.lastError).toContain("Mailbox unavailable");
  });
});

describe("the digest's HTML part", () => {
  test("escapes a task title and a comment in text and attributes", async () => {
    const { workspace, project, ada, bob, receiver, dispatcher } =
      await emailTeam();
    const title = `<script>alert("x")</script> & co`;
    const task = await newTask(workspace, bob.credentials, {
      projectId: project.id,
      title,
    });
    await commentOn(
      workspace,
      ada.credentials,
      task.id,
      "Use <b>bold</b> & 'quotes'",
    );
    await dispatchOnce(dispatcher());
    const mail = onlyMail(receiver);
    expect(mail.html).toContain(
      `<a href="https://resolay.test/tasks/ENG-1">ENG-1</a> &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co`,
    );
    expect(mail.html).toContain(
      "<blockquote>Use &lt;b&gt;bold&lt;/b&gt; &amp; &#39;quotes&#39;</blockquote>",
    );
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).not.toContain("<b>");
    expect(mail.text).toContain(`ada commented on ENG-1 ${title}`);
  });
});

function emailOf(deps: DispatcherDependencies): EmailDelivery {
  if (!deps.email) throw new Error("The dispatcher has no email delivery");
  return deps.email;
}
