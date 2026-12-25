import { sessionCookieName, User } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { knownBrowserCookieName } from "../src/auth/known-browsers.ts";
import { issueSignInLink } from "../src/auth/sign-in-link.ts";
import { database } from "../src/db/client.ts";
import { type Sent, send, type TestApp } from "./client.ts";
import { waitersOnLocks } from "./during-lock.ts";
import {
  adminId,
  invite,
  memberPassword,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

type Routes = {
  preview: (app: TestApp, token: string) => Promise<Sent>;
  use: (app: TestApp, token: string, handle?: string) => Promise<Sent>;
};

type Link = {
  name: string;
  table: "sign_in_link" | "invite";
  issue: (workspace: Workspace, email: string) => Promise<string>;
  inPath: Routes;
  inBody: Routes;
};

const account = (handle: string) => ({
  handle,
  displayName: "Ada",
  password: memberPassword,
});

const signInLink: Link = {
  name: "a sign-in link",
  table: "sign_in_link",
  issue: async (workspace) =>
    issueSignInLink(database(workspace.pool), await adminId(workspace)),
  inPath: {
    preview: (app, token) => send(app, "GET", `/api/v1/sign-in-links/${token}`),
    use: (app, token) => send(app, "POST", `/api/v1/sign-in-links/${token}`),
  },
  inBody: {
    preview: (app, token) =>
      send(app, "POST", "/api/v1/sign-in-link-preview", {
        body: { token },
      }),
    use: (app, token) =>
      send(app, "POST", "/api/v1/auth/sign-in-link", { body: { token } }),
  },
};

const inviteLink: Link = {
  name: "an invite",
  table: "invite",
  issue: invite,
  inPath: {
    preview: (app, token) => send(app, "GET", `/api/v1/invite-tokens/${token}`),
    use: (app, token, handle = "ada") =>
      send(app, "POST", `/api/v1/invite-tokens/${token}/accept`, {
        body: account(handle),
      }),
  },
  inBody: {
    preview: (app, token) =>
      send(app, "POST", "/api/v1/invite-preview", { body: { token } }),
    use: (app, token, handle = "ada") =>
      send(app, "POST", "/api/v1/auth/invite/accept", {
        body: { token, ...account(handle) },
      }),
  },
};

const links = [signInLink, inviteLink];

function answer({ status, body, headers }: Sent) {
  return {
    status,
    body,
    contentType: headers.get("content-type"),
    cookie: headers.get("set-cookie"),
  };
}

async function linkAudit({ pool }: Workspace) {
  const { rows } = await pool.query(
    "SELECT action, outcome, user_id, actor_id, detail FROM auth_audit WHERE action IN ('login', 'inviteAccept') ORDER BY id",
  );
  return rows;
}

async function answersOf(link: Link, routes: Routes) {
  const workspace = await setUpWorkspace();
  const { app, pool } = workspace;
  const both = async (token: string) => ({
    preview: answer(await routes.preview(app, token)),
    use: answer(await routes.use(app, token)),
  });
  const unknown = await both("unknown-token");
  const late = await link.issue(workspace, "late@example.test");
  await pool.query(`UPDATE ${link.table} SET expires_at = now()`);
  const expired = await both(late);
  const token = await link.issue(workspace, "ada@example.test");
  const live = await both(token);
  const used = await both(token);
  const { rows } = await pool.query(
    "SELECT count(*)::int AS count FROM auth_audit WHERE row_to_json(auth_audit)::text LIKE '%' || $1 || '%' OR row_to_json(auth_audit)::text LIKE '%' || $2 || '%'",
    [late, token],
  );
  return {
    unknown,
    expired,
    live,
    used,
    audit: await linkAudit(workspace),
    auditEntriesWithAToken: rows[0].count,
  };
}

function withoutRunValues(answers: unknown) {
  return JSON.parse(
    JSON.stringify(answers)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}/g, "<id>")
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
      .replace(new RegExp(`${sessionCookieName}=[^;]+`, "g"), "<session>")
      .replace(
        new RegExp(`(?<=${knownBrowserCookieName("<id>")}=)[^;]+`, "g"),
        "<browser>",
      ),
  );
}

const unusable = {
  status: 404,
  body: {
    type: "urn:resolay:problem:not-found",
    title: "Not found",
    status: 404,
  },
  contentType: "application/problem+json",
  cookie: null,
};
const refused = { preview: unusable, use: unusable };
const json = "application/json";
const sessionCookie = expect.stringMatching(
  new RegExp(`^${sessionCookieName}=[^;]+; .*HttpOnly`),
);

describe("a link token sent in the request body", () => {
  test("a sign-in link is previewed and used while live, and refused when unknown, expired or used", async () => {
    const answers = await answersOf(signInLink, signInLink.inBody);
    const admin = expect.objectContaining({
      email: "root@example.com",
      role: "admin",
    });
    const via = { via: "sign-in-link" };
    const failure = { action: "login", outcome: "failure", actor_id: null };
    const adminId = User.parse(answers.live.use.body).id;
    expect(answers).toEqual({
      unknown: refused,
      expired: refused,
      live: {
        preview: {
          status: 200,
          body: { email: "root@example.com" },
          contentType: json,
          cookie: null,
        },
        use: {
          status: 200,
          body: admin,
          contentType: json,
          cookie: sessionCookie,
        },
      },
      used: refused,
      audit: [
        { ...failure, user_id: null, detail: via },
        { ...failure, user_id: adminId, detail: { ...via, reason: "expired" } },
        {
          action: "login",
          outcome: "success",
          user_id: adminId,
          actor_id: adminId,
          detail: via,
        },
        { ...failure, user_id: null, detail: via },
      ],
      auditEntriesWithAToken: 0,
    });
  });

  test("an invite is previewed and accepted while live, and refused when unknown, expired or used", async () => {
    const answers = await answersOf(inviteLink, inviteLink.inBody);
    const userId = User.parse(answers.live.use.body).id;
    expect(answers).toEqual({
      unknown: refused,
      expired: refused,
      live: {
        preview: {
          status: 200,
          body: {
            email: "ada@example.test",
            role: "member",
            expiresAt: expect.any(String),
            passwordSignIn: true,
          },
          contentType: json,
          cookie: null,
        },
        use: {
          status: 201,
          body: expect.objectContaining({
            email: "ada@example.test",
            handle: "ada",
            displayName: "Ada",
            role: "member",
          }),
          contentType: json,
          cookie: sessionCookie,
        },
      },
      used: refused,
      audit: [
        {
          action: "inviteAccept",
          outcome: "success",
          user_id: userId,
          actor_id: userId,
          detail: { inviteId: expect.any(String) },
        },
      ],
      auditEntriesWithAToken: 0,
    });
  });

  test.each(links)(
    "$name gets the same answers and audit entries as with its token in the path",
    async (link) => {
      const [inBody, inPath] = await Promise.all([
        answersOf(link, link.inBody),
        answersOf(link, link.inPath),
      ]);
      expect(inPath.live.use.cookie).not.toBeNull();
      expect(withoutRunValues(inBody)).toEqual(withoutRunValues(inPath));
    },
  );

  test.each(links)(
    "$name used through both routes at the same time works once",
    async (link) => {
      const workspace = await setUpWorkspace();
      const { app, pool } = workspace;
      const token = await link.issue(workspace, "ada@example.test");
      const lock = await pool.connect();
      let uses: Promise<Sent[]>;
      try {
        await lock.query("BEGIN");
        await lock.query("SELECT FROM app_user FOR UPDATE");
        await lock.query("SELECT FROM invite FOR UPDATE");
        uses = Promise.all([
          link.inPath.use(app, token, "ada"),
          link.inBody.use(app, token, "grace"),
        ]);
        await waitersOnLocks(pool, 2);
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
      const answers = (await uses).map(answer);
      const signedIn = answers.filter(({ cookie }) => cookie !== null);
      expect(signedIn).toHaveLength(1);
      expect(answers.filter((sent) => sent !== signedIn[0])).toEqual([
        unusable,
      ]);
      const successes = (await linkAudit(workspace)).filter(
        ({ outcome }) => outcome === "success",
      );
      expect(successes).toHaveLength(1);
    },
  );
});
