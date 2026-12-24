import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addUser,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { refusedWith } from "./totp-fixtures.ts";

type Person = { credentials: Credentials; id: string };

const pageOf = ({ id }: Person) => ({ "Resolay-Expected-User": id });

async function twoPeople() {
  const workspace = await setUpWorkspace();
  const ada = await addUser(workspace, "ada");
  const grace = await addUser(workspace, "grace");
  return { workspace, ada, grace };
}

async function tokenOwners({ pool }: Workspace): Promise<string[]> {
  const { rows } = await pool.query<{ actor_id: string }>(
    "SELECT actor_id FROM api_token ORDER BY 1",
  );
  return rows.map((row) => row.actor_id);
}

const createToken = (
  { app }: Workspace,
  as: Credentials,
  headers: Record<string, string>,
) =>
  send(app, "POST", "/api/v1/me/tokens", {
    as,
    headers,
    body: { name: "laptop", scopes: ["read"] },
  });

const readMe = (
  { app }: Workspace,
  as: Credentials,
  headers: Record<string, string>,
) => send(app, "GET", "/api/v1/me", { as, headers });

describe("a request that names the person its page shows", () => {
  test("a write sent with the session of another person is refused and stores nothing", async () => {
    const { workspace, ada, grace } = await twoPeople();
    const sent = await createToken(workspace, grace.credentials, pageOf(ada));
    refusedWith(sent, 409, "session-user-changed");
    expect(await tokenOwners(workspace)).toEqual([]);
  });

  test("a read sent with the session of another person is refused with the problem alone", async () => {
    const { workspace, ada, grace } = await twoPeople();
    const sent = await readMe(workspace, grace.credentials, pageOf(ada));
    expect(sent.status).toBe(409);
    expect(sent.headers.get("content-type")).toBe("application/problem+json");
    expect(sent.body).toEqual({
      type: "urn:resolay:problem:session-user-changed",
      title:
        "The session belongs to another person than Resolay-Expected-User names",
      status: 409,
    });
  });

  test("a read that needs no session is refused as well", async () => {
    const { workspace, ada, grace } = await twoPeople();
    const sent = await send(workspace.app, "GET", "/api/v1/instance", {
      as: grace.credentials,
      headers: pageOf(ada),
    });
    refusedWith(sent, 409, "session-user-changed");
  });

  test("a refused request does not renew the session", async () => {
    const { workspace, ada, grace } = await twoPeople();
    await workspace.pool.query(
      "UPDATE web_session SET expires_at = now() + interval '2 days'",
    );
    const sent = await readMe(workspace, grace.credentials, pageOf(ada));
    refusedWith(sent, 409, "session-user-changed");
    expect(sent.headers.get("set-cookie")).toBeNull();
    const { rows } = await workspace.pool.query(
      "SELECT count(*)::int AS renewed FROM web_session WHERE expires_at > now() + interval '3 days'",
    );
    expect(rows).toEqual([{ renewed: 0 }]);
  });

  test("a request sent with that person's own session is processed as that person while another person has a session too", async () => {
    const { workspace, ada, grace } = await twoPeople();
    const me = await readMe(workspace, grace.credentials, {});
    expect(me.body).toMatchObject({ id: grace.id });
    const read = await readMe(workspace, ada.credentials, pageOf(ada));
    expect([read.status, read.body]).toMatchObject([200, { id: ada.id }]);
    const written = await createToken(workspace, ada.credentials, pageOf(ada));
    expect(written.status).toBe(201);
    expect(await tokenOwners(workspace)).toEqual([ada.id]);
  });

  test("a request without the header is processed as the person of the session", async () => {
    const { workspace, grace } = await twoPeople();
    const read = await readMe(workspace, grace.credentials, {});
    expect([read.status, read.body]).toMatchObject([200, { id: grace.id }]);
    const written = await createToken(workspace, grace.credentials, {});
    expect(written.status).toBe(201);
    expect(await tokenOwners(workspace)).toEqual([grace.id]);
  });

  test("a request with a token is processed as the person of the token, whoever the header names", async () => {
    const { workspace, ada, grace } = await twoPeople();
    const token = await personalToken(workspace, grace.credentials, ["read"]);
    const read = await readMe(workspace, token, pageOf(ada));
    expect([read.status, read.body]).toMatchObject([200, { id: grace.id }]);
  });

  test("a request with no session or an ended session answers 401, whoever the header names", async () => {
    const { workspace, ada, grace } = await twoPeople();
    const anonymous = await readMe(
      workspace,
      { kind: "anonymous" },
      pageOf(ada),
    );
    refusedWith(anonymous, 401, "unauthenticated");
    const out = await send(workspace.app, "POST", "/api/v1/auth/logout", {
      as: grace.credentials,
    });
    expect(out.status).toBe(204);
    for (const page of [ada, grace]) {
      const ended = await readMe(workspace, grace.credentials, pageOf(page));
      refusedWith(ended, 401, "unauthenticated");
    }
    const unknown = await createToken(
      workspace,
      { kind: "token", secret: "rsp_unknown" },
      pageOf(ada),
    );
    refusedWith(unknown, 401, "unauthenticated");
  });
});
