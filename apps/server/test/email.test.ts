import { spawn } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type ActorId,
  Instance,
  type Notification,
  type NotificationCategory,
  NotificationSettings,
  openApiDocument,
  problemMediaType,
  type UpdateNotificationSettings,
} from "@resolay/schema";
import { SMTPServer } from "smtp-server";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { database } from "../src/db/client.ts";
import {
  lockEmailConfiguration,
  lockNotificationFanOut,
} from "../src/db/locks.ts";
import {
  defaultNotificationSettings,
  mergedSettings,
} from "../src/domain/notification-settings.ts";
import {
  type EmailDelivery,
  emailDelivery,
  prepareEmailAtStart,
  queueEmailDigests,
} from "../src/email/digest.ts";
import { emailUnsubscribeToken } from "../src/email/unsubscribe-token.ts";
import {
  type DispatcherDependencies,
  dispatchOnce,
  fanOut,
  maxAttempts,
  pruneExpired,
  retryDelaysSeconds,
  sendDue,
} from "../src/events/dispatcher.ts";
import { fanOutEventsAfter, inboxCap } from "../src/events/inbox.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import { storeAsAdminNotOwner } from "./admin-not-owner.ts";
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
  heldTransaction,
  raceOfThisTest,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import {
  act,
  commentOn,
  inboxOf,
  newTask,
  oneNotificationPerCategory,
  patchTask,
  person,
  projectWithStatuses,
  refused,
  type TestProject,
  textChanges,
  writeText,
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
  test("OpenAPI lists the 413 problem response for one-click email unsubscribe", () => {
    const operation =
      openApiDocument().paths?.["/api/v1/email-unsubscribe"]?.post;
    expect(operation?.responses?.["413"]).toMatchObject({
      content: {
        [problemMediaType]: {
          schema: { $ref: "#/components/schemas/BodyTooLargeProblem" },
        },
      },
    });
  });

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
  refuseNextAt: (stage: RefusedStage, code: number, text: string) => void;
  holdNext: () => HeldMail;
};

type RefusedStage = "sign-in" | "sender" | "recipient";

type HeldMail = { arrived: Promise<void>; letThrough: () => void };

async function smtpReceiver(): Promise<SmtpReceiver> {
  const received: ReceivedMail[] = [];
  const refusals: { code: number; text: string }[] = [];
  const holds: { arrive: () => void; passed: Promise<void> }[] = [];
  const stageRefusals = new Map<RefusedStage, Error>();
  const takeRefusal = (stage: RefusedStage) => {
    const refusal = stageRefusals.get(stage);
    stageRefusals.delete(stage);
    return refusal;
  };
  let dataAttempts = 0;
  const server = new SMTPServer({
    disabledCommands: ["STARTTLS"],
    allowInsecureAuth: true,
    onMailFrom: (_address, _session, callback) =>
      callback(takeRefusal("sender")),
    onRcptTo: (_address, _session, callback) =>
      callback(takeRefusal("recipient")),
    onAuth(auth, _session, callback) {
      const refusal = takeRefusal("sign-in");
      if (refusal) {
        callback(refusal);
      } else if (auth.username === smtpUser && auth.password === smtpPassword) {
        callback(null, { user: auth.username });
      } else {
        callback(new Error("Authentication failed"));
      }
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", async () => {
        dataAttempts += 1;
        const hold = holds.shift();
        if (hold) {
          hold.arrive();
          await hold.passed;
        }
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
    refuseNextAt: (stage, code, text) =>
      stageRefusals.set(
        stage,
        Object.assign(new Error(text), { responseCode: code }),
      ),
    holdNext: () => {
      const arrival = Promise.withResolvers<void>();
      const passage = Promise.withResolvers<void>();
      holds.push({ arrive: arrival.resolve, passed: passage.promise });
      raceOfThisTest().barriers.push(passage.resolve);
      return { arrived: arrival.promise, letThrough: passage.resolve };
    },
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

describe("email digests", () => {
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
        "Settings > Notifications: https://resolay.test/settings/account/notifications",
        `Unsubscribe: https://resolay.test/email-unsubscribe?token=${token}`,
      ].join("\n"),
    );
    const lines = [
      '<li>ada mentioned you in <a href="https://resolay.test/tasks/ENG-2">ENG-2</a> Import</li>',
      '<li>ada assigned <a href="https://resolay.test/tasks/ENG-1">ENG-1</a> Export to you</li>',
      '<li>ada commented on <a href="https://resolay.test/tasks/ENG-1">ENG-1</a> Export<blockquote style="white-space:pre-wrap">Looks good</blockquote></li>',
      '<a href="https://resolay.test/settings/account/notifications">Settings &gt; Notifications</a>',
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
  pullRequests: "acme/web#7 was merged on ENG-5 Epsilon",
  statusChanges: "ada completed ENG-4 Delta",
  commentsAndReplies: "ada commented on ENG-3 Gamma",
  mentions: "ada mentioned you in ENG-2 Beta",
  assignments: "ada assigned ENG-1 Alpha to you",
};

describe("the email column of the preference grid decides email delivery", () => {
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
    expect(await inboxOf(team.workspace, team.bob.credentials)).toHaveLength(5);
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

  test("a digest for a workspace admin who is not an owner and has left the team sends nothing", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await storeAsAdminNotOwner(workspace, bob.id);
    await act(
      workspace,
      workspace.admin,
      "DELETE",
      `/api/v1/teams/ENG/members/${bob.id}`,
    );
    await sendDue(deps);
    expect(receiver.dataAttempts()).toBe(0);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "dead", lastError: "nothing-to-send" },
    ]);
  });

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

  test("a digest whose send fails on a query stores the statement, code and constraint without the values or a stack", async () => {
    const team = await emailTeam();
    const { workspace, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await workspace.pool.query(`
      UPDATE notification SET read_at = now();
      ALTER TABLE notification_email ADD CONSTRAINT refuse_empty_digest
        CHECK (last_error <> 'nothing-to-send');`);

    expect(await sendDue(deps)).toBe(1);
    const [row] = await digestRows(workspace);
    expect(row).toMatchObject({ state: "pending", attempt: 1 });
    expect(row?.lastError).toMatch(
      /^dispatcher: Failed query: update "notification_email" .*\$1.*\ncode: 23514\nconstraint: refuse_empty_digest$/,
    );
    expect(row?.lastError).not.toContain("nothing-to-send");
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

  test.each(textChanges)(
    "a digest that failed before %s goes out with the text of now",
    async (_, on, changed) => {
      const { workspace, project, ada, bob, receiver, dispatcher } =
        await emailTeam();
      const alpha = await newTask(workspace, bob.credentials, {
        projectId: project.id,
        title: "Alpha",
      });
      const changeText = await writeText(
        workspace,
        ada.credentials,
        alpha,
        bob.id,
        on,
        "At first this",
      );
      receiver.refuseNext(451, "Try again later");
      await dispatchOnce(dispatcher());
      expect(receiver.dataAttempts()).toBe(1);
      await changeText(changed);
      await makeDigestsDue(workspace);
      await sendDue(dispatcher());
      const mail = onlyMail(receiver);
      expect(notificationLines(mail)).toEqual([
        {
          assigneeId: "ada assigned ENG-1 Alpha to you",
          delegateId: "ada delegated ENG-1 Alpha to you",
          comment: "ada commented on ENG-1 Alpha",
        }[on],
      ]);
      expect(mail.text.match(/^> .*$/gm)).toEqual(
        changed === null ? null : [`> ${changed}`],
      );
      expect(mail.html).not.toContain("At first this");
    },
  );
});

async function digestRows(workspace: Workspace) {
  const { rows } = await workspace.pool.query(
    `SELECT state, attempt, last_status AS "lastStatus", last_error AS "lastError" FROM notification_email ORDER BY id`,
  );
  return rows;
}

async function assignToBob(
  { workspace, project, ada, bob }: EmailTeam,
  title: string,
): Promise<void> {
  await newTask(workspace, ada.credentials, {
    projectId: project.id,
    title,
    assigneeId: bob.id,
  });
}

const emailSwitchOff: UpdateNotificationSettings = {
  notificationChannelPreferences: { email: false },
};
const emailSwitchOn: UpdateNotificationSettings = {
  notificationChannelPreferences: { email: true },
};

describe("notifications from before email was turned on are never emailed", () => {
  test("turning the Email switch on does not email notifications that were unread before, and emails the next one after the delay", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await changeSettings(app, bob.credentials, emailSwitchOff);
    await assignToBob(team, "Earlier");
    await dispatchOnce(dispatcher());

    await changeSettings(app, bob.credentials, emailSwitchOn);
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);

    await assignToBob(team, "Later");
    await dispatchOnce(dispatcher(3600));
    expect(receiver.received).toEqual([]);
    await dispatchOnce(dispatcher());
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-2 Later to you",
    ]);
  });

  test("turning the Email switch back on after a one-click unsubscribe does not email notifications that arrived in between", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    const unsubscribed = await sendForm(
      app,
      unsubscribePath(emailUnsubscribeToken(secretKey, bob.id)),
      { "List-Unsubscribe": "One-Click" },
    );
    expect(unsubscribed.status, JSON.stringify(unsubscribed.body)).toBe(204);
    await assignToBob(team, "While unsubscribed");
    await dispatchOnce(dispatcher());

    await changeSettings(app, bob.credentials, emailSwitchOn);
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
  });

  test("turning a category's email cell on does not email that category's earlier notifications, and other categories' pending ones are unaffected", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await changeSettings(app, bob.credentials, {
      notificationCategoryPreferences: { assignments: { email: false } },
    });
    await oneNotificationPerCategory(team);
    await fanOut(database(workspace.pool));

    await changeSettings(app, bob.credentials, {
      notificationCategoryPreferences: { assignments: { email: true } },
    });
    await dispatchOnce(dispatcher());
    expect(notificationLines(onlyMail(receiver))).toEqual([
      lineOfCategory.pullRequests,
      lineOfCategory.statusChanges,
      lineOfCategory.commentsAndReplies,
      lineOfCategory.mentions,
    ]);
  });

  test("a category whose email cell was turned on while the Email switch was off has its earlier notifications left out when the switch is turned on", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await changeSettings(app, bob.credentials, {
      notificationCategoryPreferences: { assignments: { email: false } },
    });
    await assignToBob(team, "Earlier");
    await fanOut(database(workspace.pool));
    await changeSettings(app, bob.credentials, emailSwitchOff);
    await changeSettings(app, bob.credentials, {
      notificationCategoryPreferences: { assignments: { email: true } },
    });
    await changeSettings(app, bob.credentials, emailSwitchOn);
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
  });

  test("saving preferences with email already on, or turning another category's email off, skips nothing, and a pending notification is still emailed", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await assignToBob(team, "Pending");
    await fanOut(database(workspace.pool));

    await changeSettings(app, bob.credentials, {
      notificationCategoryPreferences: {
        assignments: { email: true },
        mentions: { email: false },
      },
      notificationChannelPreferences: { email: true },
    });
    await dispatchOnce(dispatcher());
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-1 Pending to you",
    ]);
  });

  test("a digest waiting for a retry when the Email switch is turned off and on again sends none of its notifications", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await assignToBob(team, "Earlier");
    receiver.refuseNext(451, "Try again later");
    await dispatchOnce(dispatcher());
    expect(await digestRows(workspace)).toMatchObject([
      { state: "pending", attempt: 1, lastStatus: 451 },
    ]);

    await changeSettings(app, bob.credentials, emailSwitchOff);
    await changeSettings(app, bob.credentials, emailSwitchOn);
    await makeDigestsDue(workspace);
    await dispatchOnce(dispatcher());
    expect(receiver.dataAttempts()).toBe(1);
    expect(receiver.received).toEqual([]);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "dead", attempt: 2, lastError: "nothing-to-send" },
    ]);
  });

  test("turning the Email switch on finishes within a second while SMTP holds a digest", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await assignToBob(team, "Being sent");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);

    const held = receiver.holdNext();
    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await reachedSmtp(held, sending);
    await changeSettings(app, bob.credentials, emailSwitchOff);
    const turningOn = changeSettings(app, bob.credentials, emailSwitchOn);
    expect(await beforeMailReply(turningOn)).toMatchObject({
      notificationChannelPreferences: { email: true },
    });
    expect(receiver.received).toEqual([]);
    held.letThrough();
    await sending;

    expect(receiver.received).toHaveLength(1);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: true, skipped: false },
    ]);
  });

  test("a claim that is open when the Email switch is turned off and on again is covered by the skip, and its digest sends nothing", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await assignToBob(team, "Earlier");
    const deps = dispatcher();
    await fanOut(deps.db);

    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT 1 FROM notification WHERE user_id = $1 FOR UPDATE",
      [bob.id],
    );
    const claim = queueEmailDigests(deps.db, emailOf(deps));
    settledBeforeTeardown(claim);
    await untilWaitingOnALock(workspace, {
      waiters: [claim],
      blockedBy: holder.pid,
    });
    await changeSettings(app, bob.credentials, emailSwitchOff);
    const turningOn = changeSettings(app, bob.credentials, emailSwitchOn);
    settledBeforeTeardown(turningOn);
    await untilWaitingOnALock(workspace, {
      waiters: [claim, turningOn],
      atLeast: 2,
    });
    await holder.end("COMMIT");
    expect(await claim).toBe(1);
    await turningOn;

    await sendDue(deps);
    expect(receiver.dataAttempts()).toBe(0);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "dead", attempt: 1, lastError: "nothing-to-send" },
    ]);
  });

  test("a notification that a fan-out batch has inserted and not yet committed when the Email switch is turned on is not emailed", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    const db = database(workspace.pool);
    await changeSettings(app, bob.credentials, emailSwitchOff);
    await assignToBob(team, "In an open fan-out batch");

    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT 1 FROM app_user WHERE actor_id = $1 FOR UPDATE",
      [bob.id],
    );
    const fanningOut = fanOut(db);
    settledBeforeTeardown(fanningOut);
    await untilWaitingOnALock(workspace, {
      waiters: [fanningOut],
      blockedBy: holder.pid,
    });
    const turningOn = changeSettings(app, bob.credentials, emailSwitchOn);
    settledBeforeTeardown(turningOn);
    await untilWaitingOnALock(workspace, {
      waiters: [fanningOut, turningOn],
      atLeast: 2,
    });
    await holder.end("COMMIT");
    await fanningOut;
    await turningOn;

    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: true },
    ]);
  });

  test("no fan-out batch runs inside an open change that turns the Email switch on, and a notification fanned out after it is emailed", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    const db = database(workspace.pool);
    await changeSettings(app, bob.credentials, emailSwitchOff);

    const holder = await heldTransaction(workspace);
    await holder.query("SELECT 1 FROM actor WHERE id = $1 FOR NO KEY UPDATE", [
      bob.id,
    ]);
    const turningOn = changeSettings(app, bob.credentials, emailSwitchOn);
    settledBeforeTeardown(turningOn);
    await untilWaitingOnALock(workspace, {
      waiters: [turningOn],
      blockedBy: holder.pid,
    });
    await assignToBob(team, "Later");
    await fanOut(db);
    expect(await emailMarksOf(workspace, bob)).toEqual([]);

    await holder.end("COMMIT");
    await turningOn;
    await dispatchOnce(dispatcher());
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-1 Later to you",
    ]);
  });

  test("turning the Email switch on skips the unread notifications of every category, also one whose email cell is off, and it is not emailed when the cell is turned on later", async () => {
    const team = await emailTeam();
    const { workspace, project, ada, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await changeSettings(app, bob.credentials, {
      notificationCategoryPreferences: { mentions: { email: false } },
      notificationChannelPreferences: { email: false },
    });
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Beta",
      description: "Over to @bob",
    });
    await fanOut(database(workspace.pool));

    await changeSettings(app, bob.credentials, emailSwitchOn);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: true },
    ]);

    await changeSettings(app, bob.credentials, {
      notificationCategoryPreferences: { mentions: { email: true } },
    });
    const mention = await notificationOn(workspace, bob.credentials, "ENG-1");
    for (const read of [true, false]) {
      await act(
        workspace,
        bob.credentials,
        "PATCH",
        `/api/v1/notifications/${mention.id}`,
        { read },
      );
    }
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
  });

  test("a notification read before the Email switch was turned on is not emailed when it is marked unread while the switch is being turned on", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await changeSettings(app, bob.credentials, emailSwitchOff);
    await assignToBob(team, "Read earlier");
    await assignToBob(team, "Unread");
    await fanOut(database(workspace.pool));
    const readEarlier = await notificationOn(
      workspace,
      bob.credentials,
      "ENG-1",
    );
    const unread = await notificationOn(workspace, bob.credentials, "ENG-2");
    await act(
      workspace,
      bob.credentials,
      "PATCH",
      `/api/v1/notifications/${readEarlier.id}`,
      { read: true },
    );

    const holder = await heldTransaction(workspace);
    await holder.query("SELECT 1 FROM notification WHERE id = $1 FOR UPDATE", [
      unread.id,
    ]);
    const turningOn = changeSettings(app, bob.credentials, emailSwitchOn);
    settledBeforeTeardown(turningOn);
    await untilWaitingOnALock(workspace, {
      waiters: [turningOn],
      blockedBy: holder.pid,
    });
    const markingUnread = act(
      workspace,
      bob.credentials,
      "PATCH",
      `/api/v1/notifications/${readEarlier.id}`,
      { read: false },
    );
    settledBeforeTeardown(markingUnread);
    await Promise.race([
      markingUnread,
      untilWaitingOnALock(workspace, {
        waiters: [turningOn],
        atLeast: 2,
      }).catch(() => undefined),
    ]);
    await holder.end("COMMIT");
    await turningOn;
    await markingUnread;

    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: true },
      { emailed: false, skipped: true },
    ]);
  });

  const writesOfManyNotifications: [
    string,
    (team: EmailTeam, app: TestApp, newest: Notification) => Promise<unknown>,
  ][] = [
    [
      "turning the Email switch on",
      async ({ bob }, app) => {
        await changeSettings(app, bob.credentials, emailSwitchOff);
        return changeSettings(app, bob.credentials, emailSwitchOn);
      },
    ],
    [
      "claiming a digest after locking startup, configuration and the person",
      ({ dispatcher }) => {
        const deps = dispatcher();
        return queueEmailDigests(deps.db, emailOf(deps));
      },
    ],
    [
      "marking every notification read",
      ({ workspace, bob }, _, newest) =>
        act(
          workspace,
          bob.credentials,
          "POST",
          "/api/v1/notifications/read-all",
          { upToId: newest.id },
        ),
    ],
  ];

  test.each(writesOfManyNotifications)(
    "%s locks the person's notifications in ID order, so it holds no later notification while it waits for an earlier one",
    async (_, write) => {
      const team = await emailTeam();
      const { workspace, project, ada, bob } = team;
      const app = appFor(workspace, { emailConfigured: true });
      const [notifiedLater, notifiedEarlier] = [
        await newTask(workspace, ada.credentials, {
          projectId: project.id,
          title: "Notified later",
        }),
        await newTask(workspace, ada.credentials, {
          projectId: project.id,
          title: "Notified earlier",
        }),
      ];
      for (const task of [notifiedEarlier, notifiedLater]) {
        written(
          await patchTask(workspace, ada.credentials, task.id, {
            assigneeId: bob.id,
          }),
        );
        await fanOut(database(workspace.pool));
      }
      const earlier = await notificationOn(workspace, bob.credentials, "ENG-2");
      const later = await notificationOn(workspace, bob.credentials, "ENG-1");
      await workspace.pool.query(
        "UPDATE notification SET created_at = clock_timestamp() WHERE id = $1",
        [earlier.id],
      );

      const holder = await heldTransaction(workspace);
      await holder.query(
        "SELECT 1 FROM notification WHERE id = $1 FOR UPDATE",
        [earlier.id],
      );
      const writing = write(team, app, later);
      settledBeforeTeardown(writing);
      await untilWaitingOnALock(workspace, {
        waiters: [writing],
        blockedBy: holder.pid,
      });
      const { rowCount } = await workspace.pool.query(
        "SELECT 1 FROM notification WHERE id = $1 FOR UPDATE NOWAIT",
        [later.id],
      );
      expect(rowCount).toBe(1);
      await holder.end("COMMIT");
      await writing;
    },
  );

  test.each(["startup", "regular"])(
    "%s fan-out locks the cursor then takes task key shares in ascending ID order before inserting notifications",
    async (mode) => {
      const team = await emailTeam();
      const { workspace, project, ada, bob } = team;
      const db = database(workspace.pool);
      const ids = [];
      for (const title of ["One", "Two"]) {
        const task = await newTask(workspace, ada.credentials, {
          projectId: project.id,
          title,
        });
        ids.push(task.id);
      }
      ids.sort();
      for (const id of ids.toReversed()) {
        written(
          await patchTask(workspace, ada.credentials, id, {
            assigneeId: bob.id,
          }),
        );
      }
      const holder = await heldTransaction(workspace);
      await holder.query("SELECT id FROM task WHERE id = $1 FOR UPDATE", [
        ids[0],
      ]);
      const writing =
        mode === "startup" ? prepareEmailAtStart(db, true) : fanOut(db);
      settledBeforeTeardown(writing);
      await untilWaitingOnALock(workspace, {
        waiters: [writing],
        blockedBy: holder.pid,
      });
      const { rowCount } = await workspace.pool.query(
        "SELECT id FROM task WHERE id = $1 FOR UPDATE NOWAIT",
        [ids[1]],
      );
      expect(rowCount).toBe(1);
      await holder.end("COMMIT");
      await writing;
      expect(
        (
          await workspace.pool.query(
            "SELECT task_id FROM notification ORDER BY event_seq",
          )
        ).rows,
      ).toEqual(ids.toReversed().map((task_id) => ({ task_id })));
    },
  );

  test("fan-out locks the cursor then archives notifications past the Inbox cap in ID order", async () => {
    const team = await emailTeam();
    const { workspace } = team;
    const db = database(workspace.pool);
    await assignToBob(team, "At the cap");
    await fanOut(db);
    const overflow = 32;
    await workspace.pool.query(
      `INSERT INTO notification (id, user_id, event_seq, type, task_id, created_at)
       SELECT ('00000000-0000-7000-8000-' || lpad(i::text, 12, '0'))::uuid,
              user_id, -i, type, task_id, created_at
       FROM notification, generate_series($1::int, 1, -1) AS i`,
      [inboxCap + overflow - 2],
    );
    await assignToBob(team, "Past the cap");
    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT id FROM notification WHERE event_seq = $1 FOR UPDATE",
      [1 - inboxCap],
    );
    const archiving = fanOut(db);
    settledBeforeTeardown(archiving);
    await untilWaitingOnALock(workspace, {
      waiters: [archiving],
      blockedBy: holder.pid,
    });
    const { rowCount } = await workspace.pool.query(
      "SELECT id FROM notification WHERE event_seq < $1 FOR UPDATE NOWAIT",
      [1 - inboxCap],
    );
    expect(rowCount).toBe(overflow - 1);
    await holder.end("COMMIT");
    await archiving;
    expect(
      (
        await workspace.pool.query(
          "SELECT id FROM notification WHERE archived_at IS NOT NULL",
        )
      ).rowCount,
    ).toBe(overflow);
  });

  test("turning the Email switch on and marking every notification read at once both finish", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await changeSettings(app, bob.credentials, emailSwitchOff);
    await assignToBob(team, "Earlier");
    await assignToBob(team, "Later");
    await fanOut(database(workspace.pool));
    const earlier = await notificationOn(workspace, bob.credentials, "ENG-1");
    const later = await notificationOn(workspace, bob.credentials, "ENG-2");

    const holder = await heldTransaction(workspace);
    await holder.query("SELECT 1 FROM notification WHERE id = $1 FOR UPDATE", [
      earlier.id,
    ]);
    const turningOn = changeSettings(app, bob.credentials, emailSwitchOn);
    settledBeforeTeardown(turningOn);
    const readingAll = act(
      workspace,
      bob.credentials,
      "POST",
      "/api/v1/notifications/read-all",
      { upToId: later.id },
    );
    settledBeforeTeardown(readingAll);
    await untilWaitingOnALock(workspace, {
      waiters: [turningOn, readingAll],
      atLeast: 2,
    });
    await holder.end("COMMIT");
    await Promise.all([turningOn, readingAll]);

    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
    expect(await inboxOf(workspace, bob.credentials)).toSatisfy(
      (shown: Notification[]) => shown.every(({ readAt }) => readAt !== null),
    );
  });

  test("the API's emailedAt stays null for a notification left out when email was turned on", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    await changeSettings(app, bob.credentials, emailSwitchOff);
    await assignToBob(team, "Earlier");
    await fanOut(database(workspace.pool));
    await changeSettings(app, bob.credentials, emailSwitchOn);
    await dispatchOnce(dispatcher());

    expect(receiver.received).toEqual([]);
    const earlier = await notificationOn(workspace, bob.credentials, "ENG-1");
    expect(earlier.readAt).toBeNull();
    expect(earlier.emailedAt).toBeNull();
  });
});

describe("the instance gains email", () => {
  test("a server that starts with email configured after running without it does not email earlier notifications, and emails the next one", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    const db = database(workspace.pool);
    await prepareEmailAtStart(db, false);
    await assignToBob(team, "Earlier");
    await fanOut(db);

    await prepareEmailAtStart(db, true);
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);

    await assignToBob(team, "Later");
    await dispatchOnce(dispatcher());
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-2 Later to you",
    ]);
  });

  test("a first start with email configured and no record of an earlier start does not email earlier notifications, and two processes starting at once both start", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    const db = database(workspace.pool);
    await assignToBob(team, "Earlier");
    await fanOut(db);

    await Promise.all([
      prepareEmailAtStart(db, true),
      prepareEmailAtStart(db, true),
    ]);
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
  });

  const witnessesOfEarlierEmail: [
    string,
    (team: EmailTeam) => Promise<unknown>,
  ][] = [
    [
      "a notification that was emailed",
      ({ workspace }) =>
        workspace.pool.query(
          "UPDATE notification SET emailed_at = now(), read_at = now()",
        ),
    ],
    [
      "an email digest",
      async ({ workspace, bob }) => {
        await workspace.pool.query("UPDATE notification SET read_at = now()");
        await workspace.pool.query(
          "INSERT INTO notification_email (user_id, notification_ids, state) VALUES ($1, '{}', 'succeeded')",
          [bob.id],
        );
      },
    ],
  ];

  test.each(witnessesOfEarlierEmail)(
    "a first start with no record on an instance that has only %s from before skips nothing, and a pending notification is still emailed",
    async (_, leaveWitness) => {
      const team = await emailTeam();
      const { workspace, receiver, dispatcher } = team;
      const db = database(workspace.pool);
      await assignToBob(team, "Earlier");
      await fanOut(db);
      await leaveWitness(team);
      await assignToBob(team, "Pending");
      await fanOut(db);

      await prepareEmailAtStart(db, true);
      await dispatchOnce(dispatcher());
      expect(notificationLines(onlyMail(receiver))).toEqual([
        "ada assigned ENG-2 Pending to you",
      ]);
    },
  );

  test("a start waits for a fan-out batch that another process has open, and does not email its notifications", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const db = database(workspace.pool);
    await prepareEmailAtStart(db, false);
    await assignToBob(team, "In an open fan-out batch");

    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT 1 FROM app_user WHERE actor_id = $1 FOR UPDATE",
      [bob.id],
    );
    const fanningOut = fanOut(db);
    settledBeforeTeardown(fanningOut);
    await untilWaitingOnALock(workspace, {
      waiters: [fanningOut],
      blockedBy: holder.pid,
    });
    const starting = prepareEmailAtStart(db, true);
    settledBeforeTeardown(starting);
    await untilWaitingOnALock(workspace, {
      waiters: [fanningOut, starting],
      atLeast: 2,
    });
    await holder.end("COMMIT");
    await fanningOut;
    await starting;

    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: true },
    ]);
  });

  test("a start that gains email fans out a backlog longer than one batch before it records the configuration, and emails none of it", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const db = database(workspace.pool);
    await prepareEmailAtStart(db, false);
    for (const title of ["One", "Two", "Three"]) {
      await assignToBob(team, title);
    }

    const eventsPerBatch = 1;
    await prepareEmailAtStart(db, true, eventsPerBatch);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: true },
      { emailed: false, skipped: true },
      { emailed: false, skipped: true },
    ]);
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
  });

  test("a queued digest claim takes the shared startup lock before checking which deliveries are due", async () => {
    const team = await emailTeam();
    const { workspace, dispatcher, receiver } = team;
    const deps = dispatcher();
    await prepareEmailAtStart(deps.db, true);
    await assignToBob(team, "Queued");
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await assignToBob(team, "Blocking startup");
    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT id FROM task WHERE title = 'Blocking startup' FOR UPDATE",
    );
    const starting = prepareEmailAtStart(deps.db, true);
    settledBeforeTeardown(starting);
    await untilWaitingOnALock(workspace, {
      waiters: [starting],
      blockedBy: holder.pid,
    });
    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await untilWaitingOnALock(workspace, {
      waiters: [starting, sending],
      atLeast: 2,
    });
    const { rows } = await workspace.pool.query(
      "SELECT next_attempt_at <= now() AS due FROM notification_email FOR UPDATE NOWAIT",
    );
    expect(rows).toEqual([{ due: true }]);
    await workspace.pool.query(
      "UPDATE notification_email SET next_attempt_at = clock_timestamp()",
    );
    await holder.end("COMMIT");
    await starting;
    expect(await sending).toBe(1);
    expect(receiver.dataAttempts()).toBe(1);
  });

  test.each([
    ["when the last batch has room for newer events", false],
    [
      "when a later batch fails with 40001 and resumes from the committed cursor",
      true,
    ],
  ] as const)("startup keeps the original cutoff %s", async (_, conflict) => {
    const team = await emailTeam();
    const { workspace, dispatcher, bob, receiver } = team;
    const deps = dispatcher();
    await prepareEmailAtStart(deps.db, false);
    for (const title of ["One", "Two", "Three"]) {
      await assignToBob(team, title);
    }
    await workspace.pool.query(`
        CREATE SEQUENCE notification_writes;
        CREATE FUNCTION count_batch_writes() RETURNS trigger LANGUAGE plpgsql AS $body$
        DECLARE writes bigint := nextval('notification_writes');
        BEGIN
          IF writes = 3 AND ${conflict} THEN
            RAISE EXCEPTION 'later batch failed' USING ERRCODE = '40001';
          END IF;
          RETURN NEW;
        END $body$;
        CREATE TRIGGER count_batch_writes BEFORE INSERT ON notification
          FOR EACH ROW EXECUTE FUNCTION count_batch_writes();`);
    const holder = await heldTransaction(workspace);
    await holder.query("SELECT id FROM task WHERE title = 'One' FOR UPDATE");
    const eventsPerBatch = 4;
    const starting = prepareEmailAtStart(deps.db, true, eventsPerBatch);
    settledBeforeTeardown(starting);
    await untilWaitingOnALock(workspace, {
      waiters: [starting],
      blockedBy: holder.pid,
    });
    await assignToBob(team, "After cutoff");
    await holder.end("COMMIT");
    await starting;
    expect(
      (
        await workspace.pool.query(
          "SELECT last_value::int AS writes FROM notification_writes",
        )
      ).rows,
    ).toEqual([{ writes: conflict ? 4 : 3 }]);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: true },
      { emailed: false, skipped: true },
      { emailed: false, skipped: true },
    ]);
    await dispatchOnce(deps);
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-4 After cutoff to you",
    ]);
  });

  test("startup skips only through its cutoff when another fan-out locks the cursor between batches", async () => {
    const team = await emailTeam();
    const { workspace, dispatcher, bob } = team;
    const { db } = dispatcher();
    await prepareEmailAtStart(db, false);
    await assignToBob(team, "Before cutoff");
    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT id FROM task WHERE title = 'Before cutoff' FOR UPDATE",
    );
    const starting = prepareEmailAtStart(db, true);
    settledBeforeTeardown(starting);
    await untilWaitingOnALock(workspace, {
      waiters: [starting],
      blockedBy: holder.pid,
    });
    await assignToBob(team, "After cutoff");
    const concurrent = db.transaction(async (tx) => {
      const cursor = await lockNotificationFanOut(tx);
      if (cursor === null) throw new Error("Missing fan-out cursor");
      return fanOutEventsAfter(tx, cursor);
    });
    settledBeforeTeardown(concurrent);
    await untilWaitingOnALock(workspace, {
      waiters: [starting, concurrent],
      atLeast: 2,
    });
    await holder.end("COMMIT");
    expect(await concurrent).toBe(1);
    await starting;
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: true },
      { emailed: false, skipped: false },
    ]);
  });

  test("startup locks the cursor then configuration per batch, releases earlier tasks and excludes claims until the final mark", async () => {
    const team = await emailTeam();
    const { workspace, bob, dispatcher } = team;
    const deps = dispatcher();
    await prepareEmailAtStart(deps.db, false);
    await assignToBob(team, "First batch");
    await assignToBob(team, "Second batch");
    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT id FROM task WHERE title = 'Second batch' FOR UPDATE",
    );
    const starting = prepareEmailAtStart(deps.db, true, 1);
    settledBeforeTeardown(starting);
    await untilWaitingOnALock(workspace, {
      waiters: [starting],
      blockedBy: holder.pid,
    });
    const first = await workspace.pool.query(
      "SELECT id FROM task WHERE title = 'First batch' FOR UPDATE NOWAIT",
    );
    expect(first.rowCount).toBe(1);
    expect(
      (
        await workspace.pool.query(
          `SELECT n.event_seq <= f.fanout_seq AS advanced, e.configured
       FROM notification n CROSS JOIN notification_fanout f CROSS JOIN instance_email e`,
        )
      ).rows,
    ).toEqual([{ advanced: true, configured: false }]);
    const claim = queueEmailDigests(deps.db, emailOf(deps));
    settledBeforeTeardown(claim);
    await untilWaitingOnALock(workspace, {
      waiters: [starting, claim],
      atLeast: 2,
    });
    await holder.end("COMMIT");
    await starting;
    expect(await claim).toBe(0);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: true },
      { emailed: false, skipped: true },
    ]);
  });

  test("a start that gains email turns earlier events into notifications first, so they are not emailed either", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const db = database(workspace.pool);
    await prepareEmailAtStart(db, false);
    await assignToBob(team, "Written while no process sent email");

    await prepareEmailAtStart(db, true);
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
    expect(await inboxOf(workspace, bob.credentials)).toHaveLength(1);
  });

  test("a start that archives past the Inbox cap while a claim for the same person waits finishes, and the claim then finds nothing to email", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const db = database(workspace.pool);
    await prepareEmailAtStart(db, false);
    await assignToBob(team, "At the cap");
    await fanOut(db);
    await workspace.pool.query(
      `INSERT INTO notification (user_id, event_seq, type, task_id, created_at)
       SELECT user_id, -filler, type, task_id, created_at - interval '1 day'
       FROM notification, generate_series(1, $1::int) AS filler`,
      [inboxCap - 1],
    );
    await assignToBob(team, "Past the cap");

    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT 1 FROM notification WHERE user_id = $1 FOR UPDATE",
      [bob.id],
    );
    const starting = prepareEmailAtStart(db, true);
    settledBeforeTeardown(starting);
    await untilWaitingOnALock(workspace, {
      waiters: [starting],
      blockedBy: holder.pid,
    });
    const deps = dispatcher();
    const claim = queueEmailDigests(deps.db, emailOf(deps));
    settledBeforeTeardown(claim);
    await untilWaitingOnALock(workspace, {
      waiters: [starting, claim],
      atLeast: 2,
    });
    await holder.end("COMMIT");
    await starting;
    expect(await claim).toBe(0);

    await dispatchOnce(deps);
    expect(receiver.received).toEqual([]);
  }, 15_000);

  async function failWritesOfTheEmailRecord(
    workspace: Workspace,
    code: string,
    failures: number,
  ): Promise<void> {
    await workspace.pool.query(`
      CREATE SEQUENCE email_record_writes;
      CREATE FUNCTION fail_email_record() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF nextval('email_record_writes') <= ${failures} THEN
          RAISE EXCEPTION 'email record failed' USING ERRCODE = '${code}';
        END IF;
        RETURN NEW;
      END $body$;
      CREATE TRIGGER fail_email_record BEFORE INSERT ON instance_email
        FOR EACH ROW EXECUTE FUNCTION fail_email_record();`);
  }

  async function recordAttempts(workspace: Workspace) {
    const { rows } = await workspace.pool.query(
      "SELECT last_value::int AS attempts FROM email_record_writes WHERE is_called",
    );
    return rows[0]?.attempts;
  }

  test.each(["40P01", "40001"])(
    "startup retries %s once after one conflict and records the configuration and mark on attempt two",
    async (code) => {
      const team = await emailTeam();
      const { workspace, bob, receiver, dispatcher } = team;
      const db = database(workspace.pool);
      await assignToBob(team, "Earlier");
      await fanOut(db);
      await failWritesOfTheEmailRecord(workspace, code, 1);

      await prepareEmailAtStart(db, true);
      expect(await recordAttempts(workspace)).toBe(2);
      const { rows } = await workspace.pool.query(
        "SELECT configured FROM instance_email",
      );
      expect(rows).toEqual([{ configured: true }]);
      expect(await emailMarksOf(workspace, bob)).toEqual([
        { emailed: false, skipped: true },
      ]);
      await dispatchOnce(dispatcher());
      expect(receiver.received).toEqual([]);
    },
  );

  test.each([
    ["40P01", 3],
    ["40001", 3],
    ["23514", 1],
  ] as const)(
    "startup stops after SQLSTATE %s on attempt %i without recording configuration or skipping notifications",
    async (code, attempts) => {
      const team = await emailTeam();
      const { workspace, bob } = team;
      const db = database(workspace.pool);
      await assignToBob(team, "Earlier");
      await fanOut(db);
      await failWritesOfTheEmailRecord(workspace, code, 4);

      await expect(prepareEmailAtStart(db, true)).rejects.toMatchObject({
        cause: { code },
      });
      expect(await recordAttempts(workspace)).toBe(attempts);
      const { rows } = await workspace.pool.query(
        "SELECT configured FROM instance_email",
      );
      expect(rows).toEqual([]);
      expect(await emailMarksOf(workspace, bob)).toEqual([
        { emailed: false, skipped: false },
      ]);
    },
  );

  test("a restart with email configured both times skips nothing, and a notification past the delay is still emailed", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    const db = database(workspace.pool);
    await prepareEmailAtStart(db, true);
    await assignToBob(team, "Pending");
    await fanOut(db);
    await workspace.pool.query(
      "UPDATE notification SET created_at = now() - interval '1 day'",
    );

    await prepareEmailAtStart(db, true);
    await dispatchOnce(dispatcher(3600));
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-1 Pending to you",
    ]);
  });

  test("a server that starts without email after running with it, then with it again, does not email what arrived in between", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    const db = database(workspace.pool);
    await prepareEmailAtStart(db, true);
    await prepareEmailAtStart(db, false);
    await assignToBob(team, "While email was off");
    await fanOut(db);

    await prepareEmailAtStart(db, true);
    await dispatchOnce(dispatcher());
    expect(receiver.received).toEqual([]);
  });
});

async function pruneEventsUpToTask(
  workspace: Workspace,
  title: string,
): Promise<void> {
  await workspace.pool.query(
    `UPDATE event SET occurred_at = now() - interval '10 years'
     WHERE seq <= (SELECT max(n.event_seq) FROM notification n JOIN task t ON t.id = n.task_id WHERE t.title = $1)`,
    [title],
  );
  await pruneExpired(database(workspace.pool));
}

describe("a notification whose event was pruned", () => {
  test("is left out of the digest, and the rest is sent", async () => {
    const team = await emailTeam();
    const { workspace, project, ada, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    await newTask(workspace, ada.credentials, {
      projectId: project.id,
      title: "Beta",
      description: "Over to @bob",
    });
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await pruneEventsUpToTask(workspace, "Alpha");
    await sendDue(deps);
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada mentioned you in ENG-2 Beta",
    ]);
  });

  test("a digest with only such notifications sends nothing and ends dead as nothing-to-send", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await pruneEventsUpToTask(workspace, "Alpha");
    await sendDue(deps);
    expect(receiver.dataAttempts()).toBe(0);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "dead", attempt: 1, lastError: "nothing-to-send" },
    ]);
  });
});

describe("a deactivated person", () => {
  async function deactivate(
    { workspace }: EmailTeam,
    { id }: Person,
  ): Promise<void> {
    await act(workspace, workspace.admin, "PATCH", `/api/v1/users/${id}`, {
      deactivated: true,
    });
  }

  test("suspension completes during SMTP and prevents another digest", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    await assignToBob(team, "In flight");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await assignToBob(team, "Already queued");
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    const held = receiver.holdNext();
    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await reachedSmtp(held, sending);
    await beforeMailReply(deactivate(team, bob));
    held.letThrough();
    await sending;
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-1 In flight to you",
    ]);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "succeeded" },
      { state: "dead", lastError: "user-deactivated" },
    ]);
  });

  test("reactivation during SMTP skips earlier notifications if the send needs a retry", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    await assignToBob(team, "In flight");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    const held = receiver.holdNext();
    receiver.refuseNext(451, "Try again later");
    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await reachedSmtp(held, sending);
    await beforeMailReply(
      (async () => {
        await deactivate(team, bob);
        await act(
          workspace,
          workspace.admin,
          "PATCH",
          `/api/v1/users/${bob.id}`,
          {
            deactivated: false,
          },
        );
      })(),
    );
    held.letThrough();
    await sending;
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: true, skipped: true },
    ]);
    await makeDigestsDue(workspace);
    await assignToBob(team, "After reactivation");
    await dispatchOnce(deps);
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-2 After reactivation to you",
    ]);
    expect(receiver.dataAttempts()).toBe(2);
  });

  test("a digest queued before the person was deactivated sends nothing and ends dead as user-deactivated", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await deactivate(team, bob);
    await sendDue(deps);
    expect(receiver.dataAttempts()).toBe(0);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "dead", attempt: 1, lastError: "user-deactivated" },
    ]);
  });

  test("a person deactivated after a dispatcher found them due and before it claims gets no digest, and nothing is marked as emailed", async () => {
    const team = await emailTeam();
    const { workspace, bob, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);

    const held = Promise.withResolvers<void>();
    const letGo = Promise.withResolvers<void>();
    const holding = deps.db.transaction(async (tx) => {
      await lockEmailConfiguration(tx);
      held.resolve();
      await letGo.promise;
    });
    raceOfThisTest().barriers.push(letGo.resolve);
    settledBeforeTeardown(holding);
    await held.promise;
    const claim = queueEmailDigests(deps.db, emailOf(deps));
    settledBeforeTeardown(claim);
    await untilWaitingOnALock(workspace, { waiters: [claim] });
    await deactivate(team, bob);
    letGo.resolve();
    await holding;

    expect(await claim).toBe(0);
    expect(await digestRows(workspace)).toEqual([]);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: false, skipped: false },
    ]);
  });

  test("a reactivated person is not emailed notifications from before the reactivation, and is emailed the next one", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    await assignToBob(team, "Before");
    const deps = dispatcher();
    await fanOut(deps.db);
    await deactivate(team, bob);
    await act(workspace, workspace.admin, "PATCH", `/api/v1/users/${bob.id}`, {
      deactivated: false,
    });
    await dispatchOnce(deps);
    expect(receiver.received).toEqual([]);
    const { rows } = await workspace.pool.query(
      "SELECT emailed_at FROM notification WHERE user_id = $1",
      [bob.id],
    );
    expect(rows).toEqual([{ emailed_at: null }]);

    await assignToBob(team, "After");
    await dispatchOnce(deps);
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-2 After to you",
    ]);
  });

  test("no digest is queued for a deactivated person, and their notification is not marked as emailed", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    await deactivate(team, bob);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(0);
    await dispatchOnce(deps);
    expect(await digestRows(workspace)).toEqual([]);
    expect(receiver.dataAttempts()).toBe(0);
    const { rows } = await workspace.pool.query(
      "SELECT emailed_at FROM notification WHERE user_id = $1",
      [bob.id],
    );
    expect(rows).toEqual([{ emailed_at: null }]);
  });
});

async function beforeMailReply<T>(operation: Promise<T>): Promise<T> {
  const started = performance.now();
  settledBeforeTeardown(operation);
  const deadline = AbortSignal.timeout(1000);
  const result = await Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      deadline.addEventListener(
        "abort",
        () => {
          reject(
            new Error("The request took at least a second with SMTP held"),
          );
        },
        { once: true },
      );
    }),
  ]);
  expect(performance.now() - started).toBeLessThan(1000);
  return result;
}

async function reachedSmtp(
  held: HeldMail,
  sending: Promise<unknown>,
): Promise<void> {
  await Promise.race([
    held.arrived,
    sending.then(() => {
      throw new Error("The send ended before it reached SMTP");
    }),
  ]);
}

async function dispatcherWithItsOwnReceiver({ workspace }: EmailTeam): Promise<{
  deps: DispatcherDependencies;
  receiver: SmtpReceiver;
}> {
  const receiver = await smtpReceiver();
  return {
    receiver,
    deps: dispatcherFor(
      workspace,
      loopbackAllowed,
      emailDelivery({ smtpUrl: receiver.url, from: sender }, 0),
    ),
  };
}

async function emailMarksOf(
  workspace: Workspace,
  { id }: Person,
): Promise<{ emailed: boolean; skipped: boolean }[]> {
  const { rows } = await workspace.pool.query<{
    emailed: boolean;
    skipped: boolean;
  }>(
    `SELECT emailed_at IS NOT NULL AS emailed, email_skipped_at IS NOT NULL AS skipped
     FROM notification WHERE user_id = $1 ORDER BY event_seq`,
    [id],
  );
  return rows;
}

describe("two dispatchers claiming for the same person at once", () => {
  test("the second claim skips the person while the first is open, so one digest is queued and a notification that arrived in between is emailed once, after its own delay", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const digestDelaySeconds = 3600;
    const deps = dispatcher(digestDelaySeconds);
    await assignToBob(team, "Past the delay");
    await fanOut(deps.db);
    await workspace.pool.query(
      "UPDATE notification SET created_at = now() - interval '1 day'",
    );

    const holder = await heldTransaction(workspace);
    await holder.query(
      "SELECT 1 FROM notification WHERE user_id = $1 FOR UPDATE",
      [bob.id],
    );
    const firstClaim = queueEmailDigests(deps.db, emailOf(deps));
    settledBeforeTeardown(firstClaim);
    await untilWaitingOnALock(workspace, {
      waiters: [firstClaim],
      blockedBy: holder.pid,
    });

    await assignToBob(team, "In between");
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(0);

    await holder.end("COMMIT");
    expect(await firstClaim).toBe(1);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(0);
    await dispatchOnce(deps);
    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-1 Past the delay to you",
    ]);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: true, skipped: false },
      { emailed: false, skipped: false },
    ]);

    await workspace.pool.query(
      "UPDATE notification SET created_at = now() - interval '1 day' WHERE emailed_at IS NULL",
    );
    await dispatchOnce(deps);
    await dispatchOnce(deps);
    expect(receiver.received).toHaveLength(2);
    expect(
      notificationLines(parseMail(receiver.received[1]?.raw ?? "")),
    ).toEqual(["ada assigned ENG-2 In between to you"]);
  }, 15_000);
});

describe("two dispatchers sending the same digest", () => {
  test("a second dispatcher skips an expired claim while the first awaits SMTP", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    const other = await dispatcherWithItsOwnReceiver(team);
    const deps = dispatcher();
    await assignToBob(team, "Alpha");
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await workspace.pool.query(`
      CREATE FUNCTION expire_digest_claim() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        NEW.next_attempt_at := now() - interval '1 minute';
        RETURN NEW;
      END $body$;
      CREATE TRIGGER expire_digest_claim BEFORE UPDATE ON notification_email
        FOR EACH ROW WHEN (NEW.state = 'pending' AND NEW.attempt = 0)
        EXECUTE FUNCTION expire_digest_claim();`);
    const held = receiver.holdNext();
    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await reachedSmtp(held, sending);
    expect(await beforeMailReply(sendDue(other.deps))).toBe(0);
    held.letThrough();
    await sending;
    expect(receiver.received).toHaveLength(1);
    expect(other.receiver.dataAttempts()).toBe(0);
  });

  test("a dispatcher that lost its claim on a digest while it waited makes no SMTP attempt, and the new owner sends the digest once", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const newOwner = await dispatcherWithItsOwnReceiver(team);
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);

    const holder = await heldTransaction(workspace);
    await holder.query("SELECT 1 FROM actor WHERE id = $1 FOR NO KEY UPDATE", [
      bob.id,
    ]);
    const stalled = sendDue(deps);
    settledBeforeTeardown(stalled);
    await untilWaitingOnALock(workspace, {
      waiters: [stalled],
      blockedBy: holder.pid,
    });
    await makeDigestsDue(workspace);
    const reclaiming = sendDue(newOwner.deps);
    settledBeforeTeardown(reclaiming);
    await untilWaitingOnALock(workspace, {
      waiters: [stalled, reclaiming],
      atLeast: 2,
    });
    await holder.end("COMMIT");
    await Promise.all([stalled, reclaiming]);

    expect(receiver.dataAttempts()).toBe(0);
    expect(newOwner.receiver.dataAttempts()).toBe(1);
    expect(newOwner.receiver.received).toHaveLength(1);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 1 },
    ]);
  });

  test("a dispatcher whose send fails after another dispatcher reclaimed the digest writes no outcome, and the new owner sends the digest once", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    const newOwner = await dispatcherWithItsOwnReceiver(team);
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);

    const holder = await heldTransaction(workspace);
    await holder.query("SELECT 1 FROM actor WHERE id = $1 FOR NO KEY UPDATE", [
      bob.id,
    ]);
    const stale = sendDue(deps);
    settledBeforeTeardown(stale);
    await untilWaitingOnALock(workspace, {
      waiters: [stale],
      blockedBy: holder.pid,
    });
    const {
      rows: [staleBackend],
    } = await workspace.pool.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
      [holder.pid],
    );
    await makeDigestsDue(workspace);
    const reclaiming = sendDue(newOwner.deps);
    settledBeforeTeardown(reclaiming);
    await untilWaitingOnALock(workspace, {
      waiters: [stale, reclaiming],
      atLeast: 2,
    });
    await workspace.pool.query("SELECT pg_cancel_backend($1)", [
      staleBackend?.pid,
    ]);
    await stale;
    await holder.end("COMMIT");
    await reclaiming;

    expect(receiver.dataAttempts()).toBe(0);
    expect(newOwner.receiver.received).toHaveLength(1);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 1, lastStatus: 250, lastError: null },
    ]);
  });
});

describe("a send under the digest lock", () => {
  test("after a worker stops during SMTP another dispatcher sends the digest once when the claim expires", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    const other = await dispatcherWithItsOwnReceiver(team);
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    const held = receiver.holdNext();
    receiver.refuseNext(451, "Try again later");
    const worker = spawn(
      process.execPath,
      [
        "--conditions=@resolay/source",
        fileURLToPath(new URL("../src/cli/main.ts", import.meta.url)),
        "serve",
      ],
      {
        stdio: ["ignore", "ignore", "inherit"],
        env: {
          DATABASE_URL: workspace.url,
          RESOLAY_ROLE: "worker",
          RESOLAY_MIGRATE: "off",
          RESOLAY_PUBLIC_URL: publicUrl.href,
          RESOLAY_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
          RESOLAY_SMTP_URL: receiver.url.href,
          RESOLAY_EMAIL_FROM: sender,
          TMPDIR: process.env.TMPDIR,
        },
      },
    );
    const exited = once(worker, "exit");
    raceOfThisTest().barriers.push(async () => {
      worker.kill("SIGKILL");
      await exited;
    });
    await reachedSmtp(held, exited);
    worker.kill("SIGKILL");
    expect(await exited).toEqual([null, "SIGKILL"]);
    held.letThrough();
    expect(await sendDue(other.deps)).toBe(0);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "pending", attempt: 0 },
    ]);
    await makeDigestsDue(workspace);
    expect(await sendDue(other.deps)).toBe(1);
    expect(await sendDue(deps)).toBe(0);
    expect(receiver.received).toEqual([]);
    expect(notificationLines(onlyMail(other.receiver))).toEqual([
      "ada assigned ENG-1 Alpha to you",
    ]);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 1, lastStatus: 250 },
    ]);
  }, 15_000);

  test("a send whose database connection is lost while it waits for the SMTP reply ends as a failed attempt, the dispatcher keeps running, and the digest is sent on the retry", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);

    const held = receiver.holdNext();
    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await reachedSmtp(held, sending);
    await workspace.pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND state = 'idle in transaction'`,
    );
    await sending;
    held.letThrough();
    expect(await digestRows(workspace)).toMatchObject([
      { state: "pending", attempt: 1 },
    ]);

    await makeDigestsDue(workspace);
    await dispatchOnce(deps);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 2, lastStatus: 250 },
    ]);
  });

  test("a digest that SMTP accepted is recorded as sent when its first outcome write fails, and is not sent again", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await workspace.pool.query(`
      CREATE SEQUENCE sent_digest_writes;
      CREATE FUNCTION fail_the_first_sent_digest_write() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NEW.state = 'succeeded' AND nextval('sent_digest_writes') = 1 THEN
          RAISE EXCEPTION 'the first write of a sent digest fails';
        END IF;
        RETURN NEW;
      END $body$;
      CREATE TRIGGER fail_the_first_sent_digest_write BEFORE UPDATE ON notification_email
        FOR EACH ROW EXECUTE FUNCTION fail_the_first_sent_digest_write();`);

    await sendDue(deps);
    expect(receiver.received).toHaveLength(1);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 1, lastStatus: 250, lastError: null },
    ]);

    await makeDigestsDue(workspace);
    await dispatchOnce(deps);
    expect(receiver.dataAttempts()).toBe(1);
  });

  test("after three failed success writes the accepted digest ends as failed-to-record in the transaction holding configuration, person and digest locks", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await workspace.pool.query(`
      CREATE SEQUENCE sent_digest_writes;
      CREATE SEQUENCE sending_transaction;
      CREATE FUNCTION fail_sent_digest_writes() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NEW.state = 'succeeded' THEN
          IF nextval('sent_digest_writes') = 1 THEN
            PERFORM setval('sending_transaction', txid_current());
          END IF;
          RAISE EXCEPTION 'cannot record success';
        END IF;
        IF NEW.state = 'dead' AND txid_current() <> (SELECT last_value FROM sending_transaction) THEN
          RAISE EXCEPTION 'send locks released';
        END IF;
        RETURN NEW;
      END $body$;
      CREATE TRIGGER fail_sent_digest_writes BEFORE UPDATE ON notification_email
        FOR EACH ROW EXECUTE FUNCTION fail_sent_digest_writes();`);

    expect(await sendDue(deps)).toBe(1);
    expect(
      (
        await workspace.pool.query(
          "SELECT last_value::int AS attempts FROM sent_digest_writes",
        )
      ).rows,
    ).toEqual([{ attempts: 3 }]);
    expect(await digestRows(workspace)).toMatchObject([
      {
        state: "dead",
        attempt: 1,
        lastStatus: 250,
        lastError: "failed-to-record",
      },
    ]);
    await makeDigestsDue(workspace);
    expect(await sendDue(deps)).toBe(0);
    expect(receiver.dataAttempts()).toBe(1);
  });

  test("when the transaction holding the send locks fails at commit, a separate guarded write records SMTP acceptance", async () => {
    const team = await emailTeam();
    const { workspace, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await workspace.pool.query(`
      CREATE SEQUENCE sent_digest_commits;
      CREATE FUNCTION fail_first_sent_digest_commit() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF nextval('sent_digest_commits') = 1 THEN
          RAISE EXCEPTION 'send transaction cannot commit';
        END IF;
        RETURN NEW;
      END $body$;
      CREATE CONSTRAINT TRIGGER fail_first_sent_digest_commit AFTER UPDATE ON notification_email
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state = 'succeeded')
        EXECUTE FUNCTION fail_first_sent_digest_commit();`);

    expect(await sendDue(deps)).toBe(1);
    expect(
      (
        await workspace.pool.query(
          "SELECT last_value::int AS attempts FROM sent_digest_commits",
        )
      ).rows,
    ).toEqual([{ attempts: 2 }]);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 1, lastStatus: 250, lastError: null },
    ]);
    await makeDigestsDue(workspace);
    expect(await sendDue(deps)).toBe(0);
    expect(receiver.dataAttempts()).toBe(1);
  });

  test("an accepted digest that cannot be recorded logs the failed commit without the database error values", async () => {
    const team = await emailTeam();
    const { workspace, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await workspace.pool.query(`
      CREATE FUNCTION fail_sent_digest_commits() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        RAISE EXCEPTION 'cannot record %', NEW.state;
      END $body$;
      CREATE CONSTRAINT TRIGGER fail_sent_digest_commits AFTER UPDATE ON notification_email
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state = 'succeeded')
        EXECUTE FUNCTION fail_sent_digest_commits();`);
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    onTestFinished(() => write.mockRestore());

    expect(await sendDue(deps)).toBe(1);
    const logged = write.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(logged).toContain(
      "was accepted and not recorded: Failed query: commit",
    );
    expect(logged).toContain("\ncode: P0001\n");
    expect(logged).toMatch(/\n {4}at .+:\d+:\d+/);
    expect(logged).not.toContain("succeeded");
  });

  test("a competing scan skips the locked accepted digest despite its expired lease and claims the other person's due digest", async () => {
    const team = await emailTeam();
    const { workspace, ada, bob, receiver, dispatcher } = team;
    const app = appFor(workspace, { emailConfigured: true });
    const other = await dispatcherWithItsOwnReceiver(team);
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    const laterSentWrites = 8500085;
    await workspace.pool.query(`
      CREATE FUNCTION expire_first_digest_claim() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        NEW.next_attempt_at := now() - interval '1 minute';
        RETURN NEW;
      END $body$;
      CREATE TRIGGER expire_first_digest_claim BEFORE UPDATE ON notification_email
        FOR EACH ROW WHEN (NEW.state = 'pending' AND NEW.attempt = 0)
        EXECUTE FUNCTION expire_first_digest_claim();
      CREATE SEQUENCE sent_digest_writes;
      CREATE FUNCTION fail_the_first_sent_digest_write_and_hold_the_next() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NEW.state = 'succeeded' THEN
          IF nextval('sent_digest_writes') = 1 THEN
            RAISE EXCEPTION 'the first write of a sent digest fails';
          END IF;
          PERFORM pg_advisory_xact_lock(${laterSentWrites});
        END IF;
        RETURN NEW;
      END $body$;
      CREATE TRIGGER fail_the_first_sent_digest_write_and_hold_the_next BEFORE UPDATE ON notification_email
        FOR EACH ROW EXECUTE FUNCTION fail_the_first_sent_digest_write_and_hold_the_next();`);
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT pg_advisory_xact_lock($1)", [laterSentWrites]);

    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await untilWaitingOnALock(workspace, {
      waiters: [sending],
      blockedBy: gate.pid,
    });
    await changeSettings(app, bob.credentials, emailSwitchOff);
    const turningOn = changeSettings(app, bob.credentials, emailSwitchOn);
    settledBeforeTeardown(turningOn);
    await untilWaitingOnALock(workspace, {
      waiters: [sending, turningOn],
      atLeast: 2,
    });
    await workspace.pool.query(
      `INSERT INTO notification_email (user_id, notification_ids, next_attempt_at)
       VALUES ($1, '{}', now() - interval '1 minute')`,
      [ada.id],
    );
    expect(
      (
        await workspace.pool.query(
          "SELECT id FROM notification_email WHERE state = 'pending' AND next_attempt_at < now()",
        )
      ).rowCount,
    ).toBe(2);
    const competing = sendDue(other.deps);
    settledBeforeTeardown(competing);
    expect(await competing).toBe(1);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "pending", attempt: 0 },
      { state: "dead", attempt: 1, lastError: "nothing-to-send" },
    ]);
    await gate.end("COMMIT");
    await Promise.all([sending, turningOn]);

    expect(receiver.received).toHaveLength(1);
    expect(other.receiver.dataAttempts()).toBe(0);
    expect(await digestRows(workspace)).toMatchObject([
      { state: "succeeded", attempt: 1, lastStatus: 250, lastError: null },
      { state: "dead", attempt: 1, lastError: "nothing-to-send" },
    ]);
    expect(await emailMarksOf(workspace, bob)).toEqual([
      { emailed: true, skipped: false },
    ]);
  });

  test("a notification whose snooze ends while the send waits for the person's lock is sent", async () => {
    const team = await emailTeam();
    const { workspace, bob, receiver, dispatcher } = team;
    await assignToBob(team, "Alpha");
    const deps = dispatcher();
    await fanOut(deps.db);
    expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
    await workspace.pool.query(
      "UPDATE notification SET snoozed_until_at = now() + interval '1 day'",
    );

    const holder = await heldTransaction(workspace);
    await holder.query("SELECT 1 FROM actor WHERE id = $1 FOR NO KEY UPDATE", [
      bob.id,
    ]);
    const sending = sendDue(deps);
    settledBeforeTeardown(sending);
    await untilWaitingOnALock(workspace, {
      waiters: [sending],
      blockedBy: holder.pid,
    });
    await workspace.pool.query(
      "UPDATE notification SET snoozed_until_at = clock_timestamp()",
    );
    await holder.end("COMMIT");
    await sending;

    expect(notificationLines(onlyMail(receiver))).toEqual([
      "ada assigned ENG-1 Alpha to you",
    ]);
  });
});

describe("SMTP replies", () => {
  async function oneDigest(team: EmailTeam): Promise<DispatcherDependencies> {
    await assignToBob(team, "Alpha");
    return team.dispatcher();
  }

  async function databaseSeconds(workspace: Workspace): Promise<number> {
    const {
      rows: [clock],
    } = await workspace.pool.query<{ seconds: number }>(
      "SELECT extract(epoch FROM clock_timestamp())::float8 AS seconds",
    );
    return clock?.seconds ?? Number.NaN;
  }

  test("a 4xx reply on every attempt waits the schedule's delay before each retry, uses up the schedule, and ends dead with no further attempt", async () => {
    const team = await emailTeam();
    const { workspace, receiver } = team;
    const deps = await oneDigest(team);
    for (let attempt = 1; attempt <= maxAttempts + 1; attempt += 1) {
      receiver.refuseNext(451, "Try again later");
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const before = await databaseSeconds(workspace);
      await dispatchOnce(deps);
      const after = await databaseSeconds(workspace);
      expect(receiver.dataAttempts()).toBe(attempt);
      const scheduledDelay = retryDelaysSeconds[attempt - 1];
      if (scheduledDelay === undefined) continue;
      const {
        rows: [retry],
      } = await workspace.pool.query<{ due: number }>(
        "SELECT extract(epoch FROM next_attempt_at)::float8 AS due FROM notification_email WHERE state = 'pending'",
      );
      expect(retry?.due).toBeGreaterThanOrEqual(before + scheduledDelay);
      expect(retry?.due).toBeLessThanOrEqual(after + scheduledDelay);

      await dispatchOnce(deps);
      expect(receiver.dataAttempts()).toBe(attempt);
      await makeDigestsDue(workspace);
    }
    expect(await digestRows(workspace)).toMatchObject([
      { state: "dead", attempt: maxAttempts, lastStatus: 451 },
    ]);
    await makeDigestsDue(workspace);
    await dispatchOnce(deps);
    expect(receiver.dataAttempts()).toBe(maxAttempts);
    expect(receiver.received).toEqual([]);
  }, 15_000);

  test("the wait before a retry counts from when the 4xx reply was recorded, not from when the send began", async () => {
    const team = await emailTeam();
    const { workspace, receiver } = team;
    const deps = await oneDigest(team);
    const held = receiver.holdNext();
    receiver.refuseNext(451, "Try again later");
    const sending = dispatchOnce(deps);
    settledBeforeTeardown(sending);
    await reachedSmtp(held, sending);
    const beforeTheReply = await databaseSeconds(workspace);
    held.letThrough();
    await sending;

    const [firstDelay = Number.NaN] = retryDelaysSeconds;
    const {
      rows: [retry],
    } = await workspace.pool.query<{ due: number }>(
      "SELECT extract(epoch FROM next_attempt_at)::float8 AS due FROM notification_email WHERE state = 'pending'",
    );
    expect(retry?.due).toBeGreaterThanOrEqual(beforeTheReply + firstDelay);
  });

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

  test("a digest that waits for a retry does not hold back a later digest of the same person", async () => {
    const team = await emailTeam();
    const deps = await oneDigest(team);
    team.receiver.refuseNext(451, "Try again later");
    await dispatchOnce(deps);
    await assignToBob(team, "Beta");
    await dispatchOnce(deps);
    expect(notificationLines(onlyMail(team.receiver))).toEqual([
      "ada assigned ENG-2 Beta to you",
    ]);
    expect(await digestRows(team.workspace)).toMatchObject([
      { state: "pending", attempt: 1, lastStatus: 451 },
      { state: "succeeded", attempt: 1, lastStatus: 250 },
    ]);
  });

  test.each([
    ["sign-in", 535, "Authentication credentials invalid"],
    ["sender", 530, "Authentication required"],
  ] as const)(
    "a refused %s with the reply %i is retried on the schedule, and the next attempt delivers the digest",
    async (stage, code, text) => {
      const team = await emailTeam();
      const deps = await oneDigest(team);
      team.receiver.refuseNextAt(stage, code, text);
      await dispatchOnce(deps);
      expect(team.receiver.received).toEqual([]);
      expect(await digestRows(team.workspace)).toMatchObject([
        {
          state: "pending",
          attempt: 1,
          lastStatus: code,
          lastError: expect.stringContaining(text),
        },
      ]);
      await makeDigestsDue(team.workspace);
      await dispatchOnce(deps);
      expect(onlyMail(team.receiver).headers.get("subject")).toBe(
        "1 unread notification in Resolay",
      );
      expect(await digestRows(team.workspace)).toMatchObject([
        { state: "succeeded", attempt: 2, lastStatus: 250, lastError: null },
      ]);
    },
  );

  test("a refused recipient is dead at once with its reply code and text, and is never retried", async () => {
    const team = await emailTeam();
    const deps = await oneDigest(team);
    team.receiver.refuseNextAt("recipient", 550, "Mailbox unavailable");
    await dispatchOnce(deps);
    await makeDigestsDue(team.workspace);
    await dispatchOnce(deps);
    expect(team.receiver.received).toEqual([]);
    const [row] = await digestRows(team.workspace);
    expect(row).toMatchObject({ state: "dead", attempt: 1, lastStatus: 550 });
    expect(row.lastError).toContain("Mailbox unavailable");
  });

  test("a message refused with a 5xx reply is dead at once with its reply code and text, and is never retried", async () => {
    const team = await emailTeam();
    const deps = await oneDigest(team);
    team.receiver.refuseNext(554, "Message refused");
    await dispatchOnce(deps);
    await makeDigestsDue(team.workspace);
    await dispatchOnce(deps);
    expect(team.receiver.dataAttempts()).toBe(1);
    expect(team.receiver.received).toEqual([]);
    const [row] = await digestRows(team.workspace);
    expect(row).toMatchObject({ state: "dead", attempt: 1, lastStatus: 554 });
    expect(row.lastError).toContain("Message refused");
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
      "Use `<b>bold</b>` & 'quotes'",
    );
    await dispatchOnce(dispatcher());
    const mail = onlyMail(receiver);
    expect(mail.html).toContain(
      `<a href="https://resolay.test/tasks/ENG-1">ENG-1</a> &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co`,
    );
    expect(mail.html).toContain(
      `<blockquote style="white-space:pre-wrap">Use &lt;b&gt;bold&lt;/b&gt; &amp; &#39;quotes&#39;</blockquote>`,
    );
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).not.toContain("<b>");
    expect(mail.text).toContain(`ada commented on ENG-1 ${title}`);
  });
});

test("the query that reads task summaries for an email digest checks the recipient", async () => {
  const team = await emailTeam();
  const { workspace, project, bob, receiver, dispatcher } = team;
  await assignToBob(team, "Alpha");
  const deps = dispatcher();
  await fanOut(deps.db);
  expect(await queueEmailDigests(deps.db, emailOf(deps))).toBe(1);
  const gate = await heldTransaction(workspace);
  await gate.query("LOCK TABLE status IN ACCESS EXCLUSIVE MODE");
  const sending = sendDue(deps);
  settledBeforeTeardown(sending);
  await untilWaitingOnALock(workspace, {
    waiters: [sending],
    blockedBy: gate.pid,
  });
  await gate.query(
    "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [project.id, bob.id],
  );
  await gate.end("COMMIT");
  expect(await sending).toBe(1);
  expect(receiver.received).toEqual([]);
  expect(await digestRows(workspace)).toMatchObject([
    { state: "dead", attempt: 1, lastError: "nothing-to-send" },
  ]);
});

function emailOf(deps: DispatcherDependencies): EmailDelivery {
  if (!deps.email) throw new Error("The dispatcher has no email delivery");
  return deps.email;
}
