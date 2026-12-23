import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  AuthPolicy,
  acceptInviteRoute,
  createIdentityProviderRoute,
  createInviteRoute,
  enableTotpRoute,
  getAuthPolicyRoute,
  LoginRequest,
  listIdentitiesRoute,
  listIdentityProvidersRoute,
  loginRoute,
  problemCatalog,
  problemMediaType,
  problemType,
  SsoProviderSummary,
  sessionCookieName,
  setupRoute,
  ssoDenyDetail,
  startTotpEnrollmentRoute,
  updateUserRoute,
} from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";
import { checklistProviders } from "../../../scripts/authentik-checklist-config.ts";
import {
  expectProviderLinksOnly,
  expectVisibleRefusal,
  signInAtAuthentik,
  signInWithResolayPassword,
} from "../../../scripts/authentik-checklist-login.ts";
import type {
  ChecklistReport,
  StepResult,
} from "../../../scripts/authentik-checklist-report.ts";
import { TotpCodes } from "../../../scripts/authentik-checklist-totp.ts";
import type { FakeAccount } from "../../server/test/fake-authentik-login.ts";
import {
  type FakeOidcProvider,
  type FakeUser,
  startFakeOidcProvider,
} from "../../server/test/fake-oidc-provider.ts";
import { type AccessGate, startAccessGate } from "./access-gate.ts";
import { authenticatorFor } from "./authenticator.ts";
import { serverEntry } from "./instance.ts";
import { type Instance, startInstance } from "./start-instance.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(repository, "scripts/authentik-checklist.ts");
const applicationSlug = "resolay";
const jitDomain = "jit.example.test";
const setupToken = "authentik-checklist-setup-token";

type Credentials = { email: string; password: string };

type World = {
  publicUrl: URL;
  instance: Instance;
  gate: AccessGate;
  idp: FakeOidcProvider;
  accounts: Map<string, FakeAccount<FakeUser>>;
  breakGlass: Credentials;
  secondAdmin: Credentials;
  member: Credentials;
  api(credentials?: Credentials): Promise<Client>;
  stop(): Promise<void>;
};

function secret(label: string): string {
  return `${label}-${randomBytes(9).toString("hex")}`;
}

function gatedApi(world: Pick<World, "publicUrl" | "gate">): Client {
  let session: string | null = null;
  return createClient({
    baseUrl: world.publicUrl.origin,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", world.publicUrl.origin);
      headers.set("cf-access-client-id", world.gate.token.clientId);
      headers.set("cf-access-client-secret", world.gate.token.clientSecret);
      if (session !== null) headers.set("cookie", session);
      const response = await fetch(input, { ...init, headers });
      const issued = response.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(`${sessionCookieName}=`));
      if (issued !== undefined) session = issued.split(";", 1)[0] ?? null;
      return response;
    },
  });
}

function fakeAccount(
  email: string,
  claims: { consent: boolean; emailVerified: boolean },
): FakeAccount<FakeUser> {
  const name = email.slice(0, email.indexOf("@"));
  return {
    password: secret(`authentik-${name}`),
    consent: claims.consent,
    user: {
      sub: `authentik-${name}`,
      email,
      email_verified: claims.emailVerified,
      name,
      preferred_username: name,
    },
  };
}

async function invited(
  world: Pick<World, "publicUrl" | "gate">,
  admin: Client,
  name: string,
  email = `${name}@example.test`,
): Promise<Credentials & { id: string }> {
  const password = secret(`resolay-${name}`);
  const invite = await admin.request(createInviteRoute, { body: { email } });
  const token = new URLSearchParams(new URL(invite.url).hash.slice(1)).get(
    "token",
  );
  if (token === null) throw new Error("An invite URL carries its token");
  const user = await gatedApi(world).request(acceptInviteRoute, {
    params: { token },
    body: { handle: name, displayName: name, password },
  });
  return { id: user.id, email, password };
}

async function startWorld(login: {
  memberEmailVerified: boolean;
  secondAdminEmailVerified?: boolean;
  passwordOnIdentification: boolean;
}): Promise<World> {
  const started: (() => Promise<void>)[] = [];
  const stop = async () => {
    const failures: unknown[] = [];
    for (const stopOne of [...started].reverse()) {
      await stopOne().catch((error: unknown) => failures.push(error));
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "the world of the test did not stop");
    }
  };
  try {
    return await worldStartedWith(login, started, stop);
  } catch (error) {
    await stop().catch((stopFailure: unknown) => {
      throw new AggregateError(
        [error, stopFailure],
        "the world of the test did not start, and what had started did not stop",
      );
    });
    throw error;
  }
}

async function worldStartedWith(
  login: Parameters<typeof startWorld>[0],
  started: (() => Promise<void>)[],
  stop: () => Promise<void>,
): Promise<World> {
  const gate = await startAccessGate();
  started.push(() => gate.close());
  const publicUrl = gate.origin;
  const instance = await startInstance({
    port: "any",
    publicUrl,
    setupToken,
  });
  started.push(() => instance.stop());
  gate.forwardTo(instance.listenUrl);
  const accounts = new Map<string, FakeAccount<FakeUser>>();
  const idp = await startFakeOidcProvider(applicationSlug, {
    login: {
      accounts,
      passwordOnIdentification: login.passwordOnIdentification,
    },
  });
  started.push(() => idp.close());
  const breakGlass = {
    email: "root@example.test",
    password: secret("resolay-root"),
  };
  const admin = gatedApi({ publicUrl, gate });
  await admin.request(setupRoute, {
    body: {
      token: setupToken,
      workspaceName: "Command menu",
      admin: {
        email: breakGlass.email,
        handle: "root",
        displayName: "Root",
        password: breakGlass.password,
      },
    },
  });
  const secondAdmin = await invited({ publicUrl, gate }, admin, "second");
  await admin.request(updateUserRoute, {
    params: { id: secondAdmin.id },
    body: { role: "admin" },
  });
  const member = await invited({ publicUrl, gate }, admin, "member");
  accounts.set(
    breakGlass.email,
    fakeAccount(breakGlass.email, { consent: false, emailVerified: true }),
  );
  accounts.set(
    secondAdmin.email,
    fakeAccount(secondAdmin.email, {
      consent: true,
      emailVerified: login.secondAdminEmailVerified ?? true,
    }),
  );
  accounts.set(
    member.email,
    fakeAccount(member.email, {
      consent: true,
      emailVerified: login.memberEmailVerified,
    }),
  );
  const world: World = {
    publicUrl,
    instance,
    gate,
    idp,
    accounts,
    breakGlass,
    secondAdmin,
    member,
    async api(credentials = breakGlass) {
      const api = gatedApi(world);
      await api.request(loginRoute, { body: credentials });
      return api;
    },
    stop,
  };
  return world;
}

function authentikPasswordOf(world: World, email: string): string {
  const account = world.accounts.get(email);
  if (!account) throw new Error(`${email} has no Authentik account`);
  return account.password;
}

async function enrollBreakGlassTotp(world: World, admin: Client) {
  const { secret, enrollmentToken } = await admin.request(
    startTotpEnrollmentRoute,
    {
      body: { password: world.breakGlass.password },
    },
  );
  const authenticator = authenticatorFor(secret);
  await admin.request(enableTotpRoute, {
    body: { enrollmentToken, code: await authenticator.nextCode() },
  });
  return { secret, authenticator };
}

function newPerson(world: World, consent: boolean): string {
  const email = `new-${randomBytes(4).toString("hex")}@${jitDomain}`;
  world.accounts.set(
    email,
    fakeAccount(email, { consent, emailVerified: true }),
  );
  return email;
}

type Run = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputDir: string;
  secrets: string[];
  newPersons: [string, string];
  report(): ChecklistReport;
  markdown(): string;
  signInToken(): string | null;
};

function breakGlassCommandThatKeepsItsOutput(keptIn: string): string[] {
  const run = `
    const output = require("node:child_process").execFileSync(
      process.execPath,
      [${JSON.stringify(serverEntry)}, "admin", "break-glass", ...process.argv.slice(1)],
      { encoding: "utf8" },
    );
    require("node:fs").writeFileSync(${JSON.stringify(keptIn)}, output);
    process.stdout.write(output);`;
  return [process.execPath, "-e", run, "--"];
}

function variablesOf(
  world: World,
  newPersons: [string, string],
  breakGlassOutput: string,
) {
  const node = process.execPath;
  const secrets = {
    CF_ACCESS_CLIENT_ID: world.gate.token.clientId,
    CF_ACCESS_CLIENT_SECRET: world.gate.token.clientSecret,
    CLIENT_SECRET: world.idp.clientSecret,
    BREAK_GLASS_PASSWORD: world.breakGlass.password,
    BREAK_GLASS_AUTHENTIK_PASSWORD: authentikPasswordOf(
      world,
      world.breakGlass.email,
    ),
    SECOND_ADMIN_PASSWORD: world.secondAdmin.password,
    SECOND_ADMIN_AUTHENTIK_PASSWORD: authentikPasswordOf(
      world,
      world.secondAdmin.email,
    ),
    MEMBER_PASSWORD: world.member.password,
    MEMBER_AUTHENTIK_PASSWORD: authentikPasswordOf(world, world.member.email),
    NEW_PERSON_1_AUTHENTIK_PASSWORD: authentikPasswordOf(world, newPersons[0]),
    NEW_PERSON_2_AUTHENTIK_PASSWORD: authentikPasswordOf(world, newPersons[1]),
  };
  return {
    secrets: Object.values(secrets),
    variables: {
      ...secrets,
      RESOLAY_URL: world.publicUrl.origin,
      AUTHENTIK_URL: world.idp.origin,
      APPLICATION_SLUG: applicationSlug,
      CLIENT_ID: world.idp.clientId,
      EMAIL_TRUST: "claim",
      JIT_DOMAIN: jitDomain,
      BREAK_GLASS_EMAIL: world.breakGlass.email,
      SECOND_ADMIN_EMAIL: world.secondAdmin.email,
      MEMBER_EMAIL: world.member.email,
      NEW_PERSON_1_EMAIL: newPersons[0],
      NEW_PERSON_2_EMAIL: newPersons[1],
      BREAK_GLASS_COMMAND: JSON.stringify(
        breakGlassCommandThatKeepsItsOutput(breakGlassOutput),
      ),
      VERSION_COMMAND: JSON.stringify([node, serverEntry, "version"]),
      RESTART_COUNT_COMMAND: JSON.stringify([
        node,
        "-e",
        "process.stdout.write('0')",
      ]),
    },
  };
}

const runningScripts = new Set<ChildProcess>();
const scriptInterruptWaitMs = 30_000;
const scriptKillWaitMs = 10_000;

async function signalAndAwaitClose(
  signal: NodeJS.Signals,
  waitMs: number,
): Promise<void> {
  await Promise.all(
    [...runningScripts].map((child) => {
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill(signal);
      return Promise.race([closed, pause(waitMs, undefined, { ref: false })]);
    }),
  );
}

async function stopRunningScripts() {
  await signalAndAwaitClose("SIGINT", scriptInterruptWaitMs);
  await signalAndAwaitClose("SIGKILL", scriptKillWaitMs);
}

function runScript(
  env: NodeJS.ProcessEnv,
  args: string[] = [],
  whileRunning: (child: ChildProcess) => void = () => {},
): Promise<Pick<Run, "exitCode" | "stdout" | "stderr">> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--conditions=@resolay/source", script, ...args],
      {
        cwd: repository,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    runningScripts.add(child);
    child.once("close", () => runningScripts.delete(child));
    whileRunning(child);
    const output = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk: Buffer) => {
      output.stdout += chunk.toString();
      process.stderr.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output.stderr += chunk.toString();
      process.stderr.write(chunk);
    });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, ...output }));
  });
}

const temporaryDirectories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function runChecklist(
  world: World,
  {
    newPersons = [newPerson(world, true), newPerson(world, false)],
    variables: changed = {},
    whileRunning,
  }: {
    newPersons?: [string, string];
    variables?: NodeJS.ProcessEnv;
    whileRunning?: (child: ChildProcess) => void;
  } = {},
): Promise<Run> {
  const outputDir = temporaryDirectory("authentik-checklist-");
  const breakGlassOutput = join(
    temporaryDirectory("authentik-checklist-command-"),
    "break-glass-output",
  );
  const { secrets, variables } = variablesOf(
    world,
    newPersons,
    breakGlassOutput,
  );
  if (changed.BREAK_GLASS_TOTP_SECRET)
    secrets.push(changed.BREAK_GLASS_TOTP_SECRET);
  const finished = await runScript(
    {
      ...Object.fromEntries(
        Object.entries({ ...variables, ...changed }).map(([name, value]) => [
          `AUTHENTIK_CHECKLIST_${name}`,
          value,
        ]),
      ),
      AUTHENTIK_CHECKLIST_OUTPUT_DIR: outputDir,
      DATABASE_URL: world.instance.databaseUrl,
      RESOLAY_PUBLIC_URL: world.publicUrl.origin,
      RESOLAY_SECRET_KEY: world.instance.secretKey,
    },
    [],
    whileRunning,
  );
  const read = (name: string) => readFileSync(join(outputDir, name), "utf8");
  return {
    ...finished,
    outputDir,
    secrets,
    newPersons,
    report: () =>
      JSON.parse(read("authentik-checklist.json")) as ChecklistReport,
    markdown: () => read("authentik-checklist.md"),
    signInToken: () =>
      existsSync(breakGlassOutput)
        ? (/#token=(\S+)/.exec(readFileSync(breakGlassOutput, "utf8"))?.[1] ??
          null)
        : null,
  };
}

function statusesOf(run: Run): string[] {
  return run
    .report()
    .steps.map((step) =>
      step.status === "pass"
        ? `${step.step} pass`
        : `${step.step} ${step.status}: ${step.reason}`,
    );
}

function stepOf(run: Run, number: number): StepResult {
  const step = run.report().steps.find(({ step }) => step === number);
  if (!step) throw new Error(`The report has no step ${number}`);
  return step;
}

const everyStepPasses = [1, 2, 3, 4, 5, 6, 7, 8].map((step) => `${step} pass`);

function expectNoSecretIn(run: Run): void {
  const written = {
    stdout: run.stdout,
    stderr: run.stderr,
    json: JSON.stringify(run.report()),
    markdown: run.markdown(),
  };
  const token = run.signInToken();
  for (const [where, text] of Object.entries(written)) {
    for (const value of [...run.secrets, ...(token === null ? [] : [token])]) {
      expect(text.includes(value), `${where} holds a secret input`).toBe(false);
    }
    expect(text, where).not.toMatch(/token=|sign-in\/link/);
  }
}

async function expectRestored(
  world: World,
  signedInAdmin?: Client,
): Promise<void> {
  const admin = signedInAdmin ?? (await world.api());
  expect(await admin.request(getAuthPolicyRoute)).toEqual({
    passwordSignIn: true,
  });
  for (const person of [world.secondAdmin, world.member]) {
    const api = await world.api(person);
    expect(await api.requestAll(listIdentitiesRoute)).toEqual([]);
  }
}

async function expectFailedPreflight(
  world: World,
  run: Run,
  why: string,
  signedInAdmin?: Client,
): Promise<void> {
  const reason = expect.stringContaining(why);
  expect(run.report().preflight).toEqual({ status: "fail", reason });
  expect(run.report().steps).toHaveLength(8);
  for (const step of run.report().steps) {
    expect(step).toMatchObject({ status: "not-run", reason });
  }
  expect(run.exitCode).toBe(1);
  expectNoSecretIn(run);
  const admin = signedInAdmin ?? (await world.api());
  expect(await admin.requestAll(listIdentityProvidersRoute)).toEqual([]);
  expect(await admin.request(getAuthPolicyRoute)).toEqual({
    passwordSignIn: true,
  });
}

test.describe("the Authentik checklist script", () => {
  test.describe.configure({ timeout: 300_000 });

  let world: World | undefined;
  test.afterEach(async () => {
    const directories = temporaryDirectories.splice(0);
    const kept = `Kept the test's directories (${directories.join(", ") || "none"})`;
    const stopping = world;
    world = undefined;
    await stopRunningScripts();
    await stopping?.stop().catch((error: unknown) => {
      throw new Error(`${kept}, since the world of the test did not stop.`, {
        cause: error,
      });
    });
    if (runningScripts.size > 0) {
      throw new Error(`${kept}, since a checklist script is still running.`);
    }
    for (const directory of directories) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("all eight steps pass with break-glass two-factor sign-in and a third enabled provider, restore password sign-in and unlink what was linked, and send the access token only to Resolay", async () => {
    test.setTimeout(360_000);
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const admin = await world.api();
    await admin.request(createIdentityProviderRoute, {
      body: {
        preset: "generic-oidc",
        slug: "extra-provider",
        displayName: "Extra provider",
        fields: {
          issuer: "https://203.0.113.21",
          clientId: "extra",
          clientSecret: "extra-secret",
        },
      },
    });
    const { secret, authenticator } = await enrollBreakGlassTotp(world, admin);
    await authenticator.nextCode();
    const member = world.accounts.get(world.member.email);
    if (member) member.password = world.member.email;
    const run = await runChecklist(world, {
      variables: { BREAK_GLASS_TOTP_SECRET: secret },
    });

    expect(statusesOf(run)).toEqual(everyStepPasses);
    expect(stepOf(run, 6).checks).toContainEqual({
      name: "/sign-in shows only Continue with buttons",
      status: "pass",
      detail: expect.stringContaining("Continue with Extra provider"),
    });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.report()).toMatchObject({
      instanceVersion: expect.stringMatching(/^\d+\.\d+\.\d+/),
      emailTrust: "claim",
      preflight: { status: "pass" },
    });
    expect(run.markdown()).toContain(
      "| Step | Date | Instance version | Result |",
    );
    expect(run.signInToken()).toMatch(/^[\w-]{20,}$/);
    expect(run.report().interruptedBy).toBeNull();
    expect(run.stdout).toContain(
      "pass: [redacted] has one identity at each provider",
    );
    expectNoSecretIn(run);
    await expectRestored(world, admin);
    expect(world.idp.accessHeaderRequests).toBe(0);
    expect(world.gate.refusedRequests).toBe(0);

    const printed = await runScript(
      { AUTHENTIK_CHECKLIST_RESOLAY_URL: world.publicUrl.origin },
      ["--print-redirect-uris"],
    );
    const providers = await admin.requestAll(listIdentityProvidersRoute);
    expect(printed.stdout.trim().split("\n")).toEqual(
      providers
        .filter((provider) => provider.protocol === "oidc")
        .filter((provider) => provider.slug !== "extra-provider")
        .map((provider) => provider.redirectUri),
    );
  });

  test("a refused browser code stops later break-glass password sign-ins and the run still restores", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const admin = await world.api();
    const { breakGlass, gate } = world;
    const attempts: boolean[] = [];
    gate.intercept.set(`POST ${loginRoute.path}`, async (body, send) => {
      const { email, code } = LoginRequest.parse(JSON.parse(body));
      if (email !== breakGlass.email) return send();
      attempts.push(code !== undefined);
      if (attempts.length === 1) return send();
      const slug = code === undefined ? "totp-required" : "invalid-credentials";
      const problem = problemCatalog[slug];
      return Response.json(
        { type: problemType(slug), ...problem },
        {
          status: problem.status,
          headers: { "content-type": problemMediaType },
        },
      );
    });
    const run = await runChecklist(world, {
      variables: {
        BREAK_GLASS_TOTP_SECRET: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      },
    });

    expect(run.report().preflight.status).toBe("pass");
    expect(stepOf(run, 1).reason).toContain(
      "Resolay refused the authentication code for break-glass admin",
    );
    for (const step of [4, 6, 8]) {
      expect(stepOf(run, step).reason).toContain(
        "Two-factor sign-in for break-glass admin stopped for this run",
      );
    }
    expect(attempts).toEqual([false, false, true]);
    expect(run.exitCode).toBe(1);
    expect(run.report().restored).toContainEqual({
      what: `The checklist's API session of ${breakGlass.email}`,
      outcome: "signed out",
      ok: true,
    });
    await expectRestored(world, admin);
  });

  test("preflight names the unset setup key when the break-glass admin has two-factor authentication on", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const admin = await world.api();
    await enrollBreakGlassTotp(world, admin);
    const run = await runChecklist(world, {
      variables: { BREAK_GLASS_TOTP_SECRET: undefined },
    });
    await expectFailedPreflight(
      world,
      run,
      "Set AUTHENTIK_CHECKLIST_BREAK_GLASS_TOTP_SECRET.",
      admin,
    );
  });

  test("a member whose email Authentik does not verify fails step 2 with the invite-required text, the run exits non-zero and still restores, and the next run with a verified email and new people passes", async () => {
    world = await startWorld({
      memberEmailVerified: false,
      passwordOnIdentification: true,
    });
    const refused = await runChecklist(world);

    expect(stepOf(refused, 2)).toMatchObject({
      status: "fail",
      reason: expect.stringContaining(ssoDenyDetail["invite-required"]),
    });
    expect(stepOf(refused, 8).status).toBe("fail");
    expect(
      [1, 3, 4, 5, 6, 7].map((step) => stepOf(refused, step).status),
    ).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"]);
    expect(refused.exitCode).toBe(1);
    expectNoSecretIn(refused);
    await expectRestored(world);

    const member = world.accounts.get(world.member.email);
    if (member) member.user.email_verified = true;
    const rerun = await runChecklist(world);
    expect(statusesOf(rerun)).toEqual(everyStepPasses);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expectNoSecretIn(rerun);
    await expectRestored(world);
    expect(world.idp.accessHeaderRequests).toBe(0);
  });

  test("a new person who already has an account fails preflight: every step is not run with the reason, nothing is changed, and the exit code is non-zero", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const known = newPerson(world, false);
    await invited(world, await world.api(), "known", known);
    const run = await runChecklist(world, {
      newPersons: [known, newPerson(world, false)],
    });

    await expectFailedPreflight(
      world,
      run,
      "AUTHENTIK_CHECKLIST_NEW_PERSON_1_EMAIL already has a Resolay account",
    );
    expect(run.report().restored).toEqual([
      {
        what: "Password sign-in",
        outcome: "already on, as before the run",
        ok: true,
      },
      ...[world.breakGlass, world.secondAdmin, world.member].map(
        ({ email }) => ({
          what: `The checklist's API session of ${email}`,
          outcome: "signed out",
          ok: true,
        }),
      ),
    ]);
  });

  test("a new person with a pending invite fails preflight, because the sign-in would accept the invite and not provision the account", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const invitedPerson = newPerson(world, false);
    await (await world.api()).request(createInviteRoute, {
      body: { email: invitedPerson },
    });
    const run = await runChecklist(world, {
      newPersons: [newPerson(world, false), invitedPerson],
    });

    await expectFailedPreflight(
      world,
      run,
      "AUTHENTIK_CHECKLIST_NEW_PERSON_2_EMAIL has a pending invite",
    );
  });

  test("password and provider write failures report the status without the server title or detail", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const { gate } = world;
    for (const [path, diagnostic] of [
      [
        loginRoute.path,
        "Could not sign in with AUTHENTIK_CHECKLIST_BREAK_GLASS_PASSWORD",
      ],
      [
        createIdentityProviderRoute.path,
        "Resolay refused the identity provider authentik-checklist",
      ],
    ] as const) {
      gate.intercept.set(`POST ${path}`, async (body) =>
        Response.json(
          {
            type: "about:blank",
            status: 400,
            title: `echoed title ${body}`,
            detail: `echoed detail ${body}`,
          },
          { status: 400, headers: { "content-type": problemMediaType } },
        ),
      );
      const run = await runChecklist(world);
      gate.intercept.clear();
      expect(run.report().preflight.reason).toBe(
        `Preflight failed: ${diagnostic}: HTTP 400`,
      );
      expect(run.exitCode).toBe(1);
      expectNoSecretIn(run);
    }
  });

  test("an API answer that redirects to another origin ends the run, and neither the access token nor a password follows the redirect", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    world.gate.redirects.set(loginRoute.path, `${world.idp.origin}/captured`);
    const run = await runChecklist(world);
    world.gate.redirects.clear();

    expect(run.report().preflight.status).toBe("fail");
    expect(run.exitCode).toBe(1);
    expect(world.idp.accessHeaderRequests).toBe(0);
    expect(world.idp.unknownRequests).toBe(0);
    expectNoSecretIn(run);
  });

  test("when the second admin cannot sign in through single sign-on, steps 6 and 7 are not run and password sign-in is never turned off, and a run that cannot restore password sign-in says so and exits non-zero", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      secondAdminEmailVerified: false,
      passwordOnIdentification: false,
    });
    const run = await runChecklist(world);

    expect(stepOf(run, 3).status).toBe("fail");
    expect(stepOf(run, 5).status).toBe("not-run");
    for (const step of [6, 7]) {
      expect(stepOf(run, step).status).toBe("not-run");
    }
    expect(stepOf(run, 6).reason).toContain("Password sign-in stays on");
    expect(run.report().restored).toContainEqual({
      what: "Password sign-in",
      outcome: "already on, as before the run",
      ok: true,
    });
    expect(run.exitCode).toBe(1);
    await expectRestored(world);

    world.gate.redirects.set(
      getAuthPolicyRoute.path,
      `${world.idp.origin}/captured`,
    );
    const unrestorable = await runChecklist(world);
    world.gate.redirects.clear();
    expect(unrestorable.report().restored).toContainEqual({
      what: "Password sign-in",
      outcome: expect.stringContaining("not restored"),
      ok: false,
    });
    expect(unrestorable.markdown()).toContain(
      "- NOT RESTORED. Password sign-in",
    );
    expect(unrestorable.exitCode).toBe(1);
    expect(world.idp.unknownRequests).toBe(0);
  });

  test("a break-glass command that fails after password sign-in went off fails step 7, and password sign-in still comes back on, also when nobody reads the script's output any more", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const run = await runChecklist(world, {
      variables: {
        BREAK_GLASS_COMMAND: JSON.stringify([
          process.execPath,
          "-e",
          "process.exit(3)",
          "--",
        ]),
      },
      whileRunning: (child) => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      },
    });

    expect(run.stdout).toBe("");

    expect(stepOf(run, 6).status).toBe("pass");
    expect(stepOf(run, 7)).toMatchObject({
      status: "fail",
      reason: expect.stringContaining("failed with exit code 3"),
    });
    expect(run.exitCode).toBe(1);
    expectNoSecretIn(run);
    await expectRestored(world);
  });

  test("an interruption after password sign-in went off stops the steps, turns password sign-in back on, unlinks what was linked, and exits non-zero", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const childReady = Promise.withResolvers<ChildProcess>();
    let signalSent = false;
    world.gate.intercept.set(
      `PATCH ${getAuthPolicyRoute.path}`,
      async (body, send) => {
        const answer = await send();
        if (
          answer.ok &&
          AuthPolicy.parse(JSON.parse(body)).passwordSignIn === false
        ) {
          signalSent = (await childReady.promise).kill("SIGINT");
        }
        return answer;
      },
    );
    const run = await runChecklist(world, {
      whileRunning: (child) => childReady.resolve(child),
    });
    expect(signalSent).toBe(true);

    expect(run.stdout).toContain("Interrupted by SIGINT");
    expect(run.exitCode).toBe(1);
    expect(stepOf(run, 8)).toMatchObject({
      status: "not-run",
      reason: expect.stringContaining("interrupted by SIGINT"),
    });
    expect(run.report().restored).toContainEqual({
      what: "Password sign-in",
      outcome: "turned back on",
      ok: true,
    });
    expect(run.report().interruptedBy).toBe("SIGINT");
    expectNoSecretIn(run);
    await expectRestored(world);
  });

  test("when the policy cannot be read after password sign-in went off, the restoring write still turns it back on", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const { gate } = world;
    let rejectedReads = 0;
    gate.intercept.set(
      `PATCH ${getAuthPolicyRoute.path}`,
      async (body, send) => {
        const answer = await send();
        if (
          answer.ok &&
          AuthPolicy.parse(JSON.parse(body)).passwordSignIn === false
        ) {
          gate.unavailableWhen = (call) => {
            if (call !== `GET ${getAuthPolicyRoute.path}`) return false;
            rejectedReads++;
            return true;
          };
        }
        return answer;
      },
    );
    const run = await runChecklist(world);
    gate.unavailableWhen = () => false;

    expect(rejectedReads).toBeGreaterThan(0);
    expect(run.report().restored).toContainEqual({
      what: "Password sign-in",
      outcome: expect.stringContaining("turned back on"),
      ok: true,
    });
    expect(run.exitCode).toBe(1);
    expectNoSecretIn(run);
    await expectRestored(world);
  });

  test("an interruption while the request that turns password sign-in off is still under way waits for it, and password sign-in ends on", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const turningOff = world.gate.holdNext(`PATCH ${getAuthPolicyRoute.path}`);
    const run = await runChecklist(world, {
      whileRunning: (child) => {
        void turningOff.reached.then(() => child.kill("SIGINT"));
        let printed = "";
        child.stdout?.on("data", (chunk: Buffer) => {
          printed += chunk.toString();
          if (printed.includes("Interrupted by SIGINT")) turningOff.release();
        });
      },
    }).finally(turningOff.release);

    expect(run.report().interruptedBy).toBe("SIGINT");
    expect(run.exitCode).toBe(1);
    expect(run.report().restored).toContainEqual({
      what: "Password sign-in",
      outcome: "turned back on",
      ok: true,
    });
    await expectRestored(world);
  });

  test("when the request that turns password sign-in off never gets an answer, the run writes the earlier value, reports the restore as unconfirmed, and exits non-zero", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const turningOff = world.gate.holdNext(`PATCH ${getAuthPolicyRoute.path}`);
    const run = await runChecklist(world).finally(turningOff.release);

    expect(stepOf(run, 6).status).toBe("fail");
    expect(run.report().restored).toContainEqual({
      what: "Password sign-in",
      outcome: expect.stringContaining("unconfirmed"),
      ok: false,
    });
    expect(run.markdown()).toContain("- NOT RESTORED. Password sign-in");
    expect(run.exitCode).toBe(1);
  });

  test("a 504 before the disable reaches Resolay leaves the restore unconfirmed even after retrying a contradicted write, and keeps the second admin linked", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const { gate } = world;
    const admin = await world.api();
    const secondAdmin = await world.api(world.secondAdmin);
    const member = await world.api(world.member);
    let delayed: (() => Promise<Response>) | undefined;
    const applied: boolean[] = [];
    gate.intercept.set(
      `PATCH ${getAuthPolicyRoute.path}`,
      async (body, send) => {
        if (AuthPolicy.parse(JSON.parse(body)).passwordSignIn === false) {
          delayed = send;
          return new Response(null, { status: 504 });
        }
        const answer = await send();
        applied.push(
          AuthPolicy.parse(await answer.clone().json()).passwordSignIn,
        );
        if (delayed) {
          const off = await delayed();
          applied.push(AuthPolicy.parse(await off.json()).passwordSignIn);
          delayed = undefined;
        }
        return answer;
      },
    );
    const run = await runChecklist(world);

    expect(applied).toEqual([true, false, true, true]);
    expect(stepOf(run, 8).reason).toContain("unconfirmed");
    expect(run.report().restored).toContainEqual({
      what: "Password sign-in",
      outcome: expect.stringContaining("unconfirmed"),
      ok: false,
    });
    expect(run.report().restored).toContainEqual({
      what: `Identities of the second admin (${world.secondAdmin.email}) at the checklist providers`,
      outcome:
        "kept for recovery. Once password sign-in is confirmed on, unlink them under Settings > Security & access.",
      ok: false,
    });
    expect(run.exitCode).toBe(1);
    expect(await admin.request(getAuthPolicyRoute)).toEqual({
      passwordSignIn: true,
    });
    expect(await secondAdmin.requestAll(listIdentitiesRoute)).toMatchObject([
      { provider: { slug: "authentik-checklist" } },
    ]);
    expect(await member.requestAll(listIdentitiesRoute)).toEqual([]);
    expectNoSecretIn(run);
  });

  test("when the used link's second opening does not show the refusal, step 7 fails and the admin signed in through the link still turns password sign-in back on", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const linkPreview = /^GET \/api\/v1\/sign-in-links\/[^/]+$/;
    let previews = 0;
    world.gate.unavailableWhen = (call) => {
      if (!linkPreview.test(call)) return false;
      previews += 1;
      return previews > 1;
    };
    const run = await runChecklist(world);

    expect(stepOf(run, 7).status).toBe("fail");
    expect(stepOf(run, 7).checks).toContainEqual({
      name: "Signed in through the link, the admin turns Password sign-in back on",
      status: "pass",
      detail: "On",
    });
    expect(run.exitCode).toBe(1);
    expectNoSecretIn(run);
    await expectRestored(world);
  });

  test("an interruption stops a break-glass command that ignores SIGTERM, and the run still restores and ends", async () => {
    world = await startWorld({
      memberEmailVerified: true,
      passwordOnIdentification: false,
    });
    const running = join(
      temporaryDirectory("authentik-checklist-command-"),
      "running",
    );
    const run = await runChecklist(world, {
      variables: {
        BREAK_GLASS_COMMAND: JSON.stringify([
          process.execPath,
          "-e",
          `process.on("SIGTERM", () => {});
           require("node:fs").writeFileSync(${JSON.stringify(running)}, "");
           setInterval(() => {}, 1000);`,
          "--",
        ]),
      },
      whileRunning: (child) => {
        void (async () => {
          while (child.exitCode === null) {
            if (existsSync(running)) {
              child.kill("SIGINT");
              return;
            }
            await pause(50);
          }
        })();
      },
    });

    expect(stepOf(run, 7)).toMatchObject({
      status: "fail",
      reason: expect.stringContaining("was stopped"),
    });
    expect(run.report().interruptedBy).toBe("SIGINT");
    expect(run.exitCode).toBe(1);
    await expectRestored(world);
  });

  test("step 6 requires both provider links on Resolay's sign-in page and rejects every other sign-in control", async ({
    page,
  }) => {
    const origin = "https://resolay.example.test";
    const providers = Object.values(checklistProviders).map(
      ({ slug, displayName }) => ({
        slug,
        displayName,
        protocol: "oidc" as const,
      }),
    );
    const first =
      '<a href="/api/v1/auth/sso/authentik-checklist/start">Continue with Authentik checklist</a>';
    const second =
      '<a href="/api/v1/auth/sso/authentik-checklist-oidc/start">Continue with Authentik checklist OIDC</a>';
    const both = first + second;
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<main>${both}</main><button>Outside</button>`,
      }),
    );
    const check = () => expectProviderLinksOnly(page, origin, providers, 2_000);
    await page.goto(`${origin}/sign-in`);
    await check();
    const duplicateName = SsoProviderSummary.parse({
      slug: "extra-provider",
      displayName: "Authentik\n checklist",
      protocol: "oidc",
    });
    await page.setContent(
      `<main>${both}<a href="/api/v1/auth/sso/extra-provider/start">Continue with Authentik checklist</a></main>`,
    );
    await expectProviderLinksOnly(
      page,
      origin,
      [...providers, duplicateName],
      2_000,
    );
    const saml = SsoProviderSummary.parse({
      slug: "extra-provider",
      displayName: "Extra provider",
      protocol: "saml",
    });
    await page.setContent(
      `<main>${both}<a href="/api/v1/auth/saml/extra-provider/start">Continue with Extra provider</a></main>`,
    );
    await expectProviderLinksOnly(page, origin, [...providers, saml], 2_000);
    await page.setContent(
      `<main>${both}<a href="/api/v1/auth/sso/extra-provider/start">Continue with Extra provider</a></main>`,
    );
    await expect(
      expectProviderLinksOnly(page, origin, [...providers, saml], 2_000),
    ).rejects.toThrow("toBeVisible");
    await expect(
      expectProviderLinksOnly(page, origin, providers.slice(0, 1), 2_000),
    ).rejects.toThrow(
      "The checklist provider authentik-checklist-oidc is missing from Resolay's enabled providers.",
    );
    for (const [controls, failure] of [
      [first, /toBeVisible[\s\S]*authentik-checklist-oidc\/start/],
      [`${both}<input autocomplete="username">`, "toHaveCount"],
      [`${both}<button>Next</button>`, "toHaveCount"],
      [`${both}<a href="/link">Sign in with a link</a>`, "toHaveCount"],
      [`${both}<a href="/link">Continue with Extra</a>`, "toHaveCount"],
      [
        `${both}<a href="/api/v1/auth/sso/unknown/start">Continue with Unknown</a>`,
        "toHaveCount",
      ],
      [
        `${both}<a href="/api/v1/auth/sso/extra/path/start">Continue with Extra</a>`,
        "toHaveCount",
      ],
      [both.replace("authentik-checklist/start", "other/start"), "toBeVisible"],
      [
        both.replace("Continue with Authentik checklist", "Use Authentik"),
        "toHaveText",
      ],
    ]) {
      await page.setContent(`<main>${controls}</main>`);
      await expect(check()).rejects.toThrow(failure);
    }
    for (const url of [
      `${origin}/other`,
      "https://other.example.test/sign-in",
    ]) {
      await page.goto(url);
      await expect(check()).rejects.toThrow("toHaveURL");
    }
  });

  test("steps 3 and 4 reject a hidden refusal alert or a hidden message in a visible alert", async ({
    page,
  }) => {
    for (const reason of ["link-from-settings", "password-only"] as const) {
      const message = ssoDenyDetail[reason];
      const check = () => expectVisibleRefusal(page, reason, 5_000);
      await page.setContent(`<div role="alert"><p>${message}</p></div>`);
      await check();
      await page.setContent(`<div role="alert" hidden>${message}</div>`);
      await expect(check()).rejects.toThrow("toBeVisible");
      await page.setContent(
        `<div role="alert">Other text<p hidden>${message}</p></div>`,
      );
      await expect(check()).rejects.toThrow("toContainText");
    }
  });

  test("a failed password entry names the role without the email or password", async ({
    page,
  }) => {
    const origin = "https://resolay.example.test";
    await page.route(`${origin}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<label>Email <input></label><label>Password <input type="number"></label>',
      }),
    );
    await page.goto(origin);
    const email = "second@example.test";
    await expect(
      signInWithResolayPassword(
        page,
        {
          email,
          password: email,
          authentik: { label: "second admin" },
          totp: {
            secret: null,
            variable: "AUTHENTIK_CHECKLIST_SECOND_ADMIN_TOTP_SECRET",
          },
        },
        origin,
        { codes: new TotpCodes() },
      ),
    ).rejects.toMatchObject({
      message:
        "Could not type the Resolay password for second admin into the sign-in form.",
    });
  });

  test("the password sign-in types nothing on a page that is not at the Resolay origin", async ({
    page,
  }) => {
    const impostor = "https://impostor.example.test";
    await page.route(`${impostor}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<form><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>',
      }),
    );
    await page.goto(impostor);
    await expect(
      signInWithResolayPassword(
        page,
        {
          authentik: { label: "break-glass admin" },
          email: "root@example.test",
          password: "a password the impostor never sees",
          totp: {
            secret: null,
            variable: "AUTHENTIK_CHECKLIST_BREAK_GLASS_TOTP_SECRET",
          },
        },
        "https://resolay.example.test",
        { codes: new TotpCodes() },
      ),
    ).rejects.toThrow(
      "it is not Resolay at https://resolay.example.test. Nothing was typed there.",
    );
    await expect(page.getByLabel("Email")).toHaveValue("");
    await expect(page.getByLabel("Password")).toHaveValue("");
  });

  test("the login driver types nothing on a page that is not at the Authentik origin", async ({
    page,
  }) => {
    const impostor = "https://impostor.example.test";
    await page.route(`${impostor}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<ak-stage-identification><form><input name="uidField"></form></ak-stage-identification>',
      }),
    );
    await expect(
      signInAtAuthentik(
        page,
        {
          label: "member",
          variablePrefix: "AUTHENTIK_CHECKLIST_MEMBER_",
          login: "member@example.test",
          password: "a password the impostor never sees",
        },
        {
          resolayOrigin: "https://resolay.example.test",
          authentikOrigin: "https://auth.example.test",
          leave: async () => {
            await page.goto(impostor);
          },
          timeoutMs: 5_000,
        },
      ),
    ).rejects.toThrow(
      "it is not Authentik at https://auth.example.test. Nothing was typed there.",
    );
    await expect(page.locator('input[name="uidField"]')).toHaveValue("");
  });

  test("a run with a debug variable that prints secrets refuses to start and names the variable", async () => {
    const run = await runScript({
      AUTHENTIK_CHECKLIST_RESOLAY_URL: "https://resolay.example.test",
      DEBUG: "pw:api",
    });
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("Unset DEBUG.");
  });

  test("a run with variables missing names every one of them and starts nothing", async () => {
    const run = await runScript({
      AUTHENTIK_CHECKLIST_RESOLAY_URL: "https://resolay.example.test",
      AUTHENTIK_CHECKLIST_MEMBER_PASSWORD: "AUTHENTIK_CHECKLIST_CLIENT_ID",
    });
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain("AUTHENTIK_CHECKLIST_AUTHENTIK_URL");
    expect(run.stderr).toContain("AUTHENTIK_CHECKLIST_BREAK_GLASS_COMMAND");
    expect(run.stderr).not.toContain("AUTHENTIK_CHECKLIST_RESOLAY_URL,");
    expect(run.stderr).toContain("[redacted]");
    expect(run.stdout + run.stderr).not.toContain(
      "AUTHENTIK_CHECKLIST_CLIENT_ID",
    );
  });
});
