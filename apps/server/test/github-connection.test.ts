import { createPrivateKey } from "node:crypto";
import {
  AuditEntry,
  GitHubConnection,
  page,
  problemType,
} from "@resolay/schema";
import { expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { saveRepositoryList } from "../src/db/github.ts";
import { githubApp, githubRepository } from "../src/db/schema.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import {
  adminWhoIsNotAnOwner,
  storeAsAdminNotOwner,
} from "./admin-not-owner.ts";
import { appFor, type Credentials, type Sent, send } from "./client.ts";
import type { FakeGitHubRequest } from "./fake-github.ts";
import {
  addAgent,
  addUser,
  agentToken,
  personalToken,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  ageList,
  connect,
  connectionOf,
  connectionPath,
  type HostedGitHub,
  keyPath,
  manifestFor,
  manifestPath,
  rsaKeys,
  startGitHubWithApp,
} from "./github-fixtures.ts";

vi.setConfig({ testTimeout: 30_000 });

const hour = 60 * 60_000;
const acmeRepositories = [
  { id: 43, owner: "acme", name: "api", private: false },
  { id: 42, owner: "acme", name: "web", private: true },
];

async function serverWithGitHub() {
  const workspace = await setUpWorkspace();
  const clock = { ahead: 0 };
  const now = () => Date.now() + clock.ahead;
  const hosted = await startGitHubWithApp({ now });
  const app = appFor(workspace, {
    githubApiUrl: hosted.github.url,
    now: () => new Date(now()),
  });
  const db = database(workspace.pool);
  return {
    workspace,
    app,
    owner: workspace.admin,
    hosted,
    clock,
    listAgain: async () => {
      await ageList(workspace);
      return connectionOf(app, workspace.admin);
    },
    stored: async () => ({
      apps: await db.select().from(githubApp),
      repositories: await db.select().from(githubRepository),
    }),
  };
}

function expectProblem(sent: Sent, status: number, slug: string) {
  expect([sent.status, sent.body]).toMatchObject([
    status,
    { type: problemType(slug as Parameters<typeof problemType>[0]) },
  ]);
}

function holdAnswers(
  { github }: HostedGitHub,
  path: string,
  until: (held: number) => Promise<unknown>,
) {
  const answer = github.answer;
  let held = 0;
  github.answer = async (request: FakeGitHubRequest) => {
    const answered = await answer(request);
    if (!request.path.startsWith(path)) return answered;
    held += 1;
    await until(held);
    return answered;
  };
}

function holdFirstAnswer(hosted: HostedGitHub, path: string) {
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  holdAnswers(hosted, path, async (held) => {
    if (held > 1) return;
    arrived.resolve();
    await released.promise;
  });
  return { arrived: arrived.promise, release: () => released.resolve() };
}

function written() {
  const lines: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const spy = vi.spyOn(stream, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    onTestFinished(() => spy.mockRestore());
  }
  return lines;
}

async function auditOf(
  app: Parameters<typeof send>[0],
  as: Credentials,
  type: string,
) {
  const sent = await send(app, "GET", `/api/v1/audit-entries?type=${type}`, {
    as,
  });
  expect(sent.status).toBe(200);
  return { text: sent.text, entries: page(AuditEntry).parse(sent.body).data };
}

test("the manifest asks for four read permissions and four events, keeps the webhook off and the app private, and goes to the organization or to the personal account", async () => {
  const { app, owner } = await serverWithGitHub();

  const personal = await manifestFor(app, owner);
  const organization = await manifestFor(app, owner, { organization: "Acme" });

  expect(JSON.parse(personal.manifest)).toEqual({
    name: "Resolay resolay.test",
    url: "https://resolay.test",
    redirect_url: "https://resolay.test/settings/admin/github",
    hook_attributes: {
      url: "https://resolay.test/integrations/github/webhook",
      active: false,
    },
    public: false,
    default_permissions: {
      metadata: "read",
      pull_requests: "read",
      checks: "read",
      statuses: "read",
    },
    default_events: [
      "pull_request",
      "pull_request_review",
      "check_suite",
      "status",
      "repository",
    ],
  });
  expect(personal.url).toBe(
    `https://github.com/settings/apps/new?state=${personal.state}`,
  );
  expect(organization.url).toBe(
    `https://github.com/organizations/Acme/settings/apps/new?state=${organization.state}`,
  );
  const refused = await send(app, "POST", manifestPath, {
    as: owner,
    body: { organization: "acme/../settings" },
  });
  expectProblem(refused, 400, "validation");
});

test("an owner connects with the code that GitHub hands back, and the connection lists the repositories of the app's own installation", async () => {
  const { app, owner, hosted } = await serverWithGitHub();

  const connected = await connect(app, owner);

  expect([connected.status, connected.body]).toEqual([
    201,
    {
      appId: 4711,
      slug: "resolay-acme",
      account: "Acme",
      installed: false,
      listedAt: null,
      lastDeliveryAt: null,
      repositories: [],
    },
  ]);
  const [conversion] = hosted.requestsTo("/app-manifests/");
  expect(hosted.requestsTo("/app-manifests/")).toHaveLength(1);
  expect(conversion).toMatchObject({
    method: "POST",
    path: "/app-manifests/first-code/conversions",
    credential: "",
  });
  const connection = await connectionOf(app, owner);
  expect(connection).toMatchObject({
    installed: true,
    repositories: acmeRepositories,
  });
  expect(connection.listedAt).not.toBeNull();
  expect(hosted.github.tokenRequests()).toEqual([
    {
      path: "/app/installations/7/access_tokens",
      body: { permissions: { metadata: "read" } },
    },
  ]);
  const { entries } = await auditOf(app, owner, "githubConnect");
  expect(entries.map(({ metadata }) => metadata)).toEqual([
    { outcome: "success", appId: 4711, slug: "resolay-acme", account: "Acme" },
  ]);
});

test("a state of another session, an expired state and an altered state connect nothing and ask nothing of GitHub", async () => {
  const { workspace, app, owner, hosted, clock, stored } =
    await serverWithGitHub();
  const olga = await addUser(workspace, "olga", "admin");
  const code = "first-code";
  const { state } = await manifestFor(app, owner);
  const altered = state.slice(0, -1) + (state.endsWith("A") ? "B" : "A");

  const ofAnotherSession = await send(app, "POST", connectionPath, {
    as: olga.credentials,
    body: { code, state },
  });
  const afterChange = await send(app, "POST", connectionPath, {
    as: owner,
    body: { code, state: altered },
  });
  clock.ahead = hour;
  const afterAnHour = await send(app, "POST", connectionPath, {
    as: owner,
    body: { code, state },
  });

  for (const sent of [ofAnotherSession, afterChange, afterAnHour]) {
    expectProblem(sent, 400, "github-state-invalid");
  }
  expect(hosted.github.requests).toEqual([]);
  expect((await stored()).apps).toEqual([]);
  clock.ahead = hour - 1000;
  const inTime = await send(app, "POST", connectionPath, {
    as: owner,
    body: { code, state },
  });
  expect(inTime.status).toBe(201);
});

test("a code that GitHub does not know is refused, and GitHub's failure is reported as GitHub being out of reach", async () => {
  const { app, owner, hosted, stored } = await serverWithGitHub();

  expectProblem(
    await connect(app, owner, "unknown-code"),
    422,
    "github-refused",
  );
  const answer = hosted.github.answer;
  hosted.github.answer = () => ({ status: 500, body: {} });
  expectProblem(await connect(app, owner), 502, "github-unavailable");
  hosted.github.answer = answer;

  expect((await stored()).apps).toEqual([]);
  expect((await auditOf(app, owner, "githubConnect")).entries).toEqual([]);
  expect((await connect(app, owner)).status).toBe(201);
});

test("two owners who connect at once make one connection, and the other gets 409 github-already-connected", async () => {
  const { workspace, app, owner, hosted, stored } = await serverWithGitHub();
  const olga = await addUser(workspace, "olga", "admin");
  hosted.codes.add("second-code");
  const both = Promise.withResolvers<void>();
  holdAnswers(hosted, "/app-manifests/", (held) => {
    if (held === 2) both.resolve();
    return both.promise;
  });

  const answers = await Promise.all([
    connect(app, owner, "first-code"),
    connect(app, olga.credentials, "second-code"),
  ]);

  expect(hosted.requestsTo("/app-manifests/")).toHaveLength(2);
  const refused = answers.filter(({ status }) => status !== 201);
  expect(refused).toHaveLength(1);
  expectProblem(refused[0] as Sent, 409, "github-already-connected");
  expect((await stored()).apps).toHaveLength(1);
  expect((await auditOf(app, owner, "githubConnect")).entries).toHaveLength(1);

  hosted.codes.add("third-code");
  const later = await connect(app, owner, "third-code");
  expectProblem(later, 409, "github-already-connected");
  expect(hosted.requestsTo("/app-manifests/")).toHaveLength(2);
});

test("an installation on another account with the same login, and a suspended one, give no repositories and get no token", async () => {
  const { app, owner, hosted, listAgain } = await serverWithGitHub();
  const [ofAcme] = hosted.installations;
  if (!ofAcme) throw new Error("Expected the installation of Acme");
  const ofAnother = { ...ofAcme, id: 9, account: { id: 502, login: "Acme" } };
  await connect(app, owner);

  hosted.installations = [ofAnother];
  const onAnotherAccount = await connectionOf(app, owner);
  hosted.installations = [
    ofAnother,
    { ...ofAcme, suspended_at: "2027-01-08T09:00:00Z" },
  ];
  const suspended = await listAgain();

  for (const connection of [onAnotherAccount, suspended]) {
    expect(connection).toMatchObject({ installed: false, repositories: [] });
    expect(connection.listedAt).not.toBeNull();
  }
  expect(hosted.github.tokenRequests()).toEqual([]);
  hosted.installations = [ofAnother, ofAcme];
  expect(await listAgain()).toMatchObject({
    installed: true,
    repositories: acmeRepositories,
  });
  expect(hosted.github.tokenRequests().map(({ path }) => path)).toEqual([
    "/app/installations/7/access_tokens",
  ]);
});

test("a renamed account keeps its installation, and the connection shows the new login", async () => {
  const { app, owner, hosted, listAgain } = await serverWithGitHub();
  await connect(app, owner);
  await connectionOf(app, owner);
  const renamed = { login: "Acme-Labs" };
  hosted.installations = hosted.installations.map((installation) => ({
    ...installation,
    account: { ...installation.account, ...renamed },
  }));
  hosted.repositories = hosted.repositories.map((repository) => ({
    ...repository,
    owner: renamed,
  }));

  expect(await listAgain()).toMatchObject({
    account: "Acme-Labs",
    installed: true,
    repositories: acmeRepositories.map((repository) => ({
      ...repository,
      owner: "acme-labs",
    })),
  });
});

test("a list younger than 30 seconds is answered as it is, calls at the same time share one read, a token is used again, and nothing is sent while GitHub asks to wait", async () => {
  const { app, owner, hosted, clock, listAgain } = await serverWithGitHub();
  await connect(app, owner);
  const paths = () => hosted.github.requests.slice(1).map(({ path }) => path);
  const oneRead = [
    "/app/installations?per_page=100",
    "/app/installations/7/access_tokens",
    "/installation/repositories?per_page=100&page=1",
  ];

  const [first, second] = await Promise.all([
    connectionOf(app, owner),
    connectionOf(app, owner),
  ]);

  expect(second).toEqual(first);
  expect(paths()).toEqual(oneRead);
  expect(await connectionOf(app, owner)).toEqual(first);
  expect(paths()).toEqual(oneRead);
  await listAgain();
  expect(paths()).toEqual([...oneRead, oneRead[0], oneRead[2]]);

  const answer = hosted.github.answer;
  hosted.github.answer = () => ({
    status: 429,
    headers: { "retry-after": "60" },
    body: {},
  });
  await listAgain();
  hosted.github.answer = answer;
  hosted.repositories = hosted.repositories.slice(0, 1);
  const waiting = await listAgain();
  expect(paths()).toHaveLength(6);
  expect(waiting.repositories).toEqual(acmeRepositories);
  clock.ahead = 61_000;
  expect((await listAgain()).repositories).toHaveLength(1);
});

test("the list follows GitHub over more than one page, and the last list stays while GitHub does not answer", async () => {
  const { app, owner, hosted, listAgain } = await serverWithGitHub();
  await connect(app, owner);
  hosted.repositories = Array.from({ length: 150 }, (_, index) => ({
    id: 1000 + index,
    name: `Repository-${index}`,
    private: index % 2 === 0,
    owner: { login: "Acme" },
  }));

  const full = await connectionOf(app, owner);

  expect(full.repositories).toHaveLength(150);
  expect(full.repositories).toContainEqual({
    id: 1149,
    owner: "acme",
    name: "repository-149",
    private: false,
  });
  hosted.repositories = hosted.repositories.slice(0, 1);
  const answer = hosted.github.answer;
  hosted.github.answer = () => ({ status: 500, body: {} });
  expect(await listAgain()).toMatchObject({
    installed: true,
    repositories: full.repositories,
  });
  hosted.github.answer = answer;
  const shrunk = await listAgain();
  expect(shrunk.repositories.map(({ name }) => name)).toEqual(["repository-0"]);
});

test("a list of more than 100 pages, or one that takes more than 30 seconds, is given up, and the last list stays", async () => {
  const lines = written();
  const { app, owner, hosted, clock, listAgain } = await serverWithGitHub();
  await connect(app, owner);
  const { repositories } = await connectionOf(app, owner);
  const pages = () => hosted.requestsTo("/installation/repositories").length;
  hosted.repositories = Array.from({ length: 10_000 }, (_, index) => ({
    id: 1000 + index,
    name: `repository-${index}`,
    private: false,
    owner: { login: "Acme" },
  }));

  expect(await listAgain()).toMatchObject({ installed: true, repositories });
  expect(pages()).toBe(1 + 100);
  hosted.repositories = hosted.repositories.slice(0, 150);
  holdAnswers(hosted, "/installation/repositories", async () => {
    clock.ahead += 30_000;
  });
  expect(await listAgain()).toMatchObject({ installed: true, repositories });
  expect(pages()).toBe(1 + 100 + 1);
  expect(lines).toEqual([
    "github list: too large\n",
    "github list: too slow\n",
  ]);
});

test("a list that began before the list of another server, or at the same time as the stored one, does not replace it", async () => {
  const { workspace, app, owner, hosted } = await serverWithGitHub();
  const other = appFor(workspace, { githubApiUrl: hosted.github.url });
  await connect(app, owner);
  const earlier = holdFirstAnswer(hosted, "/installation/repositories");
  const reading = send(app, "GET", connectionPath, { as: owner });
  await earlier.arrived;
  hosted.repositories = hosted.repositories.slice(0, 1);

  const later = await connectionOf(other, owner);
  earlier.release();
  const answered = GitHubConnection.parse((await reading).body);

  expect(later.repositories.map(({ name }) => name)).toEqual(["web"]);
  expect(answered).toEqual(later);
  await saveRepositoryList(
    database(workspace.pool),
    4711,
    new Date(later.listedAt as string),
    { installation: null, repositories: [] },
  );
  expect(await connectionOf(app, owner)).toEqual(later);
});

test("a new key is stored only when GitHub accepts it for this app, and then replaces the old one", async () => {
  const { app, owner, hosted, listAgain } = await serverWithGitHub();
  await connect(app, owner);
  const replace = (privateKey: string) =>
    send(app, "PUT", keyPath, { as: owner, body: { privateKey } });
  const ofAnotherApp = rsaKeys();
  const fresh = rsaKeys();

  expectProblem(await replace(ofAnotherApp.pem), 422, "github-refused");
  expectProblem(await replace("not a key"), 422, "github-refused");
  const otherApp = hosted.github.answer;
  hosted.github.keys.push(ofAnotherApp.publicKey);
  hosted.github.answer = (request) =>
    request.path === "/app"
      ? { status: 200, body: { id: 4712 } }
      : otherApp(request);
  expectProblem(await replace(ofAnotherApp.pem), 422, "github-refused");
  hosted.github.answer = () => ({ status: 500, body: {} });
  expectProblem(await replace(hosted.pem), 502, "github-unavailable");
  hosted.github.answer = otherApp;
  expect((await auditOf(app, owner, "githubSecretChange")).entries).toEqual([]);
  hosted.github.keys = [
    hosted.github.keys[0] as (typeof hosted.github.keys)[0],
  ];
  expect((await connectionOf(app, owner)).installed).toBe(true);

  hosted.github.keys.push(fresh.publicKey);
  expect((await replace(fresh.pem)).status).toBe(204);

  hosted.github.keys = [fresh.publicKey];
  hosted.repositories = hosted.repositories.slice(0, 1);
  const listed = await listAgain();
  expect(listed.repositories.map(({ name }) => name)).toEqual(["web"]);
  const { entries } = await auditOf(app, owner, "githubSecretChange");
  expect(entries.map(({ metadata }) => metadata)).toEqual([
    { outcome: "success", appId: 4711, secret: "privateKey" },
  ]);
});

test("after the server's secret key changed, the connection is still answered, and pasting a key makes the list work again", async () => {
  const { workspace, app, owner, hosted } = await serverWithGitHub();
  await connect(app, owner);
  const { repositories } = await connectionOf(app, owner);
  await ageList(workspace);
  const otherSecret = parseSecretKey(Buffer.alloc(32, 9).toString("base64"));
  const rekeyed = appFor(workspace, {
    githubApiUrl: hosted.github.url,
    secretKey: otherSecret as SecretKey,
  });
  hosted.repositories = hosted.repositories.slice(0, 1);

  expect(await connectionOf(rekeyed, owner)).toMatchObject({
    installed: true,
    repositories,
  });
  expect(hosted.requestsTo("/app/installations")).toHaveLength(2);
  const repaired = await send(rekeyed, "PUT", keyPath, {
    as: owner,
    body: { privateKey: hosted.pem },
  });

  expect(repaired.status).toBe(204);
  const listed = await connectionOf(rekeyed, owner);
  expect(listed.repositories.map(({ name }) => name)).toEqual(["web"]);
});

test("disconnecting deletes the key, the secrets and the repositories, and a list that was under way stores nothing", async () => {
  const { workspace, app, owner, hosted, stored } = await serverWithGitHub();
  await connect(app, owner);
  await connectionOf(app, owner);
  expect((await stored()).repositories).toHaveLength(2);
  await ageList(workspace);
  const underWay = holdFirstAnswer(hosted, "/installation/repositories");
  const reading = send(app, "GET", connectionPath, { as: owner });
  await underWay.arrived;

  const disconnected = await send(app, "DELETE", connectionPath, { as: owner });
  underWay.release();

  expect(disconnected.status).toBe(204);
  expectProblem(await reading, 404, "not-found");
  expect(await stored()).toEqual({ apps: [], repositories: [] });
  const again = await send(app, "DELETE", connectionPath, { as: owner });
  expect(again.status).toBe(204);
  const { entries } = await auditOf(app, owner, "githubDisconnect");
  expect(entries.map(({ metadata }) => metadata)).toEqual([
    { outcome: "success", appId: 4711, slug: "resolay-acme", account: "Acme" },
  ]);
  expectProblem(
    await send(app, "PUT", keyPath, {
      as: owner,
      body: { privateKey: hosted.pem },
    }),
    404,
    "not-found",
  );
});

test("a list and a key that were under way for a disconnected app are not stored for the app connected after it", async () => {
  const { app, owner, hosted, stored } = await serverWithGitHub();
  await connect(app, owner);
  const list = holdFirstAnswer(hosted, "/installation/repositories");
  const reading = send(app, "GET", connectionPath, { as: owner });
  await list.arrived;
  const check = holdFirstAnswer(hosted, "/app");
  const replacing = send(app, "PUT", keyPath, {
    as: owner,
    body: { privateKey: hosted.pem },
  });
  await check.arrived;

  await send(app, "DELETE", connectionPath, { as: owner });
  hosted.appId = 4712;
  hosted.codes.add("second-code");
  expect((await connect(app, owner, "second-code")).status).toBe(201);
  list.release();
  check.release();

  expect((await reading).body).toEqual({
    appId: 4712,
    slug: "resolay-acme",
    account: "Acme",
    installed: false,
    listedAt: null,
    lastDeliveryAt: null,
    repositories: [],
  });
  expectProblem(await replacing, 404, "not-found");
  expect((await stored()).repositories).toEqual([]);
  expect((await auditOf(app, owner, "githubSecretChange")).entries).toEqual([]);
});

test("no key in either form, secret or token is in an answer, an error, an audit entry or what the process writes, and the database holds the key and the secret sealed", async () => {
  const lines = written();
  const { workspace, app, owner, hosted, stored } = await serverWithGitHub();
  const tokens: string[] = [];
  const issue = hosted.github.tokenAnswer;
  hosted.github.tokenAnswer = async (request) => {
    const issued = await issue(request);
    tokens.push((issued.body as { token: string }).token);
    return issued;
  };
  const fresh = rsaKeys();
  const refusedKey = rsaKeys();
  const replace = (body: unknown) =>
    send(app, "PUT", keyPath, { as: owner, body });
  const get = async () => {
    await ageList(workspace);
    return send(app, "GET", connectionPath, { as: owner });
  };

  const answers = [await connect(app, owner), await get()];
  const row = (await stored()).apps[0];
  hosted.github.keys.push(fresh.publicKey);
  answers.push(
    await replace({ privateKey: refusedKey.pem }),
    await replace({ privateKey: `${refusedKey.pem}${"x".repeat(10_000)}` }),
    await replace({ privateKey: refusedKey.pem, more: refusedKey.pem }),
    await replace({ privateKey: fresh.pem }),
    await get(),
  );
  hosted.github.answer = () => ({ status: 500, body: { pem: hosted.pem } });
  answers.push(await get(), await replace({ privateKey: fresh.pem }));
  const audit = await send(app, "GET", "/api/v1/audit-entries", { as: owner });
  answers.push(audit, await send(app, "DELETE", connectionPath, { as: owner }));

  const pkcs8Of = (pem: string) =>
    createPrivateKey(pem).export({ type: "pkcs8", format: "pem" }).toString();
  const linesOf = (pem: string) =>
    `${pem}${pkcs8Of(pem)}`.split("\n").filter((line) => line.length === 64);
  const secrets = [
    ...[hosted.pem, fresh.pem, refusedKey.pem].flatMap(linesOf),
    hosted.clientSecret,
    hosted.webhookSecret,
    ...tokens,
    ...hosted.github.requests.map(({ credential }) => credential),
  ].filter((secret) => secret !== "");
  expect(answers.map(({ status }) => status)).toEqual([
    201, 200, 422, 400, 400, 204, 200, 200, 502, 200, 204,
  ]);
  expect(tokens).toHaveLength(2);
  expect(secrets.length).toBeGreaterThan(140);
  const shown = [...answers.map(({ text }) => text), ...lines].join("\n");
  expect(secrets.filter((secret) => shown.includes(secret))).toEqual([]);
  expect(lines).toEqual([
    "github key: refused\n",
    "github list: no answer\n",
    "github key: no answer\n",
  ]);
  expect(audit.text).toContain("githubSecretChange");
  if (!row) throw new Error("Expected a stored app");
  const kept = Object.values(row)
    .map((value) => (Buffer.isBuffer(value) ? value.toString("latin1") : value))
    .join("\n");
  expect(secrets.filter((secret) => kept.includes(secret))).toEqual([]);
  expect(Object.keys(row).sort()).toEqual([
    "account",
    "accountId",
    "appId",
    "clientId",
    "id",
    "installationId",
    "listedAt",
    "privateKey",
    "slug",
    "webhookSecrets",
    "webhookSeenAt",
  ]);
});

test("an owner who becomes a member or an admin who is not an owner, or whose session ends, while GitHub answers stores no connection and no key", async () => {
  const { workspace, app, owner, hosted, stored } = await serverWithGitHub();
  const olga = await addUser(workspace, "olga", "admin");
  const store = (role: string, owner: boolean) =>
    workspace.pool.query(
      "UPDATE app_user SET role = $1, owner = $2 WHERE actor_id = $3",
      [role, owner, olga.id],
    );
  const refusedWhen = async (
    path: string,
    request: () => Promise<Sent>,
    leave: () => Promise<unknown>,
  ) => {
    const answer = holdFirstAnswer(hosted, path);
    const sending = request();
    await answer.arrived;
    await leave();
    answer.release();
    expectProblem(await sending, 403, "workspace-owner-required");
  };
  const notOwner = () => storeAsAdminNotOwner(workspace, olga.id);
  const connecting = (code: string) => () =>
    connect(app, olga.credentials, code);
  hosted.codes.add("second-code").add("third-code");

  await refusedWhen("/app-manifests/", connecting("first-code"), () =>
    store("member", false),
  );
  await store("admin", true);
  await refusedWhen("/app-manifests/", connecting("second-code"), notOwner);

  expect((await stored()).apps).toEqual([]);
  expect((await connect(app, owner, "third-code")).status).toBe(201);
  const before = await stored();
  const signOut = () =>
    workspace.pool.query("DELETE FROM web_session WHERE user_id = $1", [
      olga.id,
    ]);
  const replacing = () =>
    send(app, "PUT", keyPath, {
      as: olga.credentials,
      body: { privateKey: hosted.pem },
    });
  for (const leave of [notOwner, signOut]) {
    await store("admin", true);
    await refusedWhen("/app", replacing, leave);
  }
  expect(await stored()).toEqual(before);
  expect((await auditOf(app, owner, "githubSecretChange")).entries).toEqual([]);
});

test("each failure of GitHub writes one line that names the route and the kind of the failure", async () => {
  const lines = written();
  const { workspace, app, owner, hosted } = await serverWithGitHub();
  const blocked = appFor(workspace, {
    githubApiUrl: hosted.github.url,
    egressAllow: parseEgressAllow(undefined),
  });

  await connect(app, owner, "unknown-code");
  await connect(blocked, owner);
  await connect(app, owner);
  hosted.github.answer = () => ({ status: 500, body: {} });
  await connectionOf(app, owner);
  hosted.github.answer = () => ({ status: 403, body: { message: "No" } });
  await connectionOf(app, owner);
  await connectionOf(blocked, owner);
  hosted.github.answer = () => ({
    status: 429,
    headers: { "retry-after": "60" },
    body: {},
  });
  await send(app, "PUT", keyPath, {
    as: owner,
    body: { privateKey: hosted.pem },
  });
  await connectionOf(app, owner);

  expect(lines).toEqual([
    "github connect: refused\n",
    "github connect: blocked\n",
    "github list: no answer\n",
    "github list: refused\n",
    "github list: blocked\n",
    "github key: limited\n",
    "github list: limited\n",
  ]);
});

test("a member, an admin who is not an owner, an agent and every token are refused, except that an owner's key with admin reads the connection", async () => {
  const { workspace, app, owner, hosted, stored } = await serverWithGitHub();
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const mia = await addUser(workspace, "mia");
  const coder = await addAgent(workspace, "coder");
  const { state } = await manifestFor(app, owner);
  const routes = [
    ["POST", manifestPath, {}],
    ["POST", connectionPath, { code: "first-code", state }],
    ["GET", connectionPath, undefined],
    ["PUT", keyPath, { privateKey: hosted.pem }],
    ["POST", `${connectionPath}/webhook-secret`, undefined],
    ["DELETE", connectionPath, undefined],
  ] as const;
  const ownerKey = await personalToken(workspace, owner, ["read", "admin"]);
  const refusals: [string, Credentials, string, string][] = [
    ["member", mia.credentials, "forbidden", "forbidden"],
    [
      "admin",
      ada.credentials,
      "workspace-owner-required",
      "workspace-owner-required",
    ],
    [
      "admin key",
      await personalToken(workspace, ada.credentials, ["read", "admin"]),
      "session-required",
      "workspace-owner-required",
    ],
    [
      "member key",
      await personalToken(workspace, mia.credentials, ["read"]),
      "session-required",
      "forbidden",
    ],
    [
      "agent",
      await agentToken(workspace, coder),
      "session-required",
      "forbidden",
    ],
    ["owner key", ownerKey, "session-required", ""],
  ];
  await connect(app, owner);
  const before = await stored();

  for (const [caller, as, onWrite, onRead] of refusals) {
    for (const [method, path, body] of routes) {
      const expected = method === "GET" ? onRead : onWrite;
      if (expected === "") continue;
      const sent = await send(app, method, path, { as, body });
      expect(
        [sent.status, (sent.body as { type: string }).type],
        `${caller} ${method} ${path}`,
      ).toEqual([403, problemType(expected as "forbidden")]);
    }
  }

  expect(await stored()).toEqual(before);
  expect(hosted.github.requests).toHaveLength(1);
  expect(await connectionOf(app, ownerKey)).toMatchObject({ installed: true });
});
