import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  type Browser,
  chromium,
  type Page,
  expect as playwrightExpect,
} from "@playwright/test";
import {
  AuthPolicy,
  accountSecurityPath,
  createIdentityProviderRoute,
  getAuthPolicyRoute,
  type IdentityProvider,
  instanceRoute,
  listIdentitiesRoute,
  listIdentityProvidersRoute,
  listInvitesRoute,
  listUsersRoute,
  loginRoute,
  logoutRoute,
  meRoute,
  type OidcIdentityProvider,
  sessionCookieName,
  signInWithLinkTokenRoute,
  type User,
  unlinkIdentityRoute,
  updateAuthPolicyRoute,
  updateIdentityProviderRoute,
} from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";
import {
  type Account,
  type AuthentikUser,
  type ChecklistConfig,
  ChecklistConfigError,
  type Command,
  checklistProviders,
  issuerOf,
  type Person,
  type ProviderSpec,
  parseChecklistConfig,
  parseResolayUrl,
  redirectUriOf,
  secretInputsOf,
  variable,
} from "./authentik-checklist-config.ts";
import {
  apiRefusalOf,
  expectProviderLinksOnly,
  expectVisibleRefusal,
  signInAtAuthentik,
  signInWithResolayApi,
  signInWithResolayPassword,
} from "./authentik-checklist-login.ts";
import {
  type Check,
  type ChecklistReport,
  notRunSteps,
  passedAndRestored,
  type Redact,
  type RestoreItem,
  redactDeep,
  redactedBrief,
  redactorOf,
  renderMarkdown,
  type StepNumber,
  type StepResult,
  stepResultOf,
} from "./authentik-checklist-report.ts";
import {
  breakGlassOutputOf,
  expectedText,
  instanceVersionOf,
  restartCountOf,
} from "./authentik-checklist-texts.ts";
import { TotpCodes } from "./authentik-checklist-totp.ts";

const waitMs = Number(process.env[variable("WAIT_SECONDS")]) * 1_000;
const patienceMs = waitMs || 20_000;
const apiAnswerMs = waitMs || 30_000;

const expect = playwrightExpect.configure({ timeout: patienceMs });

class CheckFailed extends Error {}

class PreflightFailed extends Error {}

class UnconfirmedRestore extends Error {}

type Recorder = {
  checks: Check[];
  check(name: string, verify: () => Promise<string>): Promise<void>;
  notRun(name: string, detail: string): void;
};

function recorderOf(redact: Redact, namePrefix = ""): Recorder {
  const checks: Check[] = [];
  const record = (name: string, status: Check["status"], detail: string) => {
    checks.push({ name: namePrefix + name, status, detail });
    progress(
      `  ${status}: ${namePrefix}${name}${status === "pass" ? "" : `. ${detail}`}`,
    );
  };
  return {
    checks,
    async check(name, verify) {
      try {
        record(name, "pass", await verify());
      } catch (error) {
        record(name, "fail", redactedBrief(error, redact));
        throw new CheckFailed();
      }
    },
    notRun(name, detail) {
      record(name, "not-run", detail);
    },
  };
}

const ownedSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

let interruptedBy: NodeJS.Signals | null = null;

const interruption = new AbortController();

async function recorded(
  recorder: Recorder,
  step: () => Promise<void>,
): Promise<Check[]> {
  if (interruptedBy !== null) {
    recorder.notRun("The step", `The run was interrupted by ${interruptedBy}.`);
    return recorder.checks;
  }
  try {
    await step();
  } catch (error) {
    if (!(error instanceof CheckFailed)) {
      await recorder
        .check("The step ran to its end", () => Promise.reject(error))
        .catch(() => {});
    }
  }
  return recorder.checks;
}

async function until<Found>(
  what: string,
  probe: () => Promise<Found | undefined>,
  timeoutMs = patienceMs,
): Promise<Found> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    interruption.signal.throwIfAborted();
    const found = await probe().catch(() => undefined);
    if (found !== undefined) return found;
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await pause(100);
  }
}

function accessHeadersOf(config: ChecklistConfig): Record<string, string> {
  return config.access === null
    ? {}
    : {
        "cf-access-client-id": config.access.clientId,
        "cf-access-client-secret": config.access.clientSecret,
      };
}

function resolayApi(config: ChecklistConfig): Client {
  let session: string | null = null;
  return createClient({
    baseUrl: config.resolayUrl.origin,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", config.resolayUrl.origin);
      for (const [name, value] of Object.entries(accessHeadersOf(config))) {
        headers.set(name, value);
      }
      if (session !== null) headers.set("cookie", session);
      const response = await fetch(input, {
        ...init,
        headers,
        redirect: "error",
        signal: init?.signal ?? AbortSignal.timeout(apiAnswerMs),
      });
      const issued = response.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(`${sessionCookieName}=`));
      if (issued !== undefined) session = issued.split(";", 1)[0] ?? null;
      return response;
    },
  });
}

const commandAnswerMs = 120_000;

const killAfterTermMs = 3_000;

let stopRunningCommand: (() => void) | null = null;

function runCommand(
  name: string,
  command: Command,
  extra: readonly string[] = [],
): Promise<string> {
  const [file, ...args] = command;
  return new Promise((resolve, reject) => {
    let kill: NodeJS.Timeout | undefined;
    let stopped = false;
    const child = execFile(file, [...args, ...extra], (error, stdout) => {
      clearTimeout(deadline);
      clearTimeout(kill);
      stopRunningCommand = null;
      if (error === null) return resolve(stdout);
      const how = stopped
        ? "was stopped"
        : `failed${typeof error.code === "number" ? ` with exit code ${error.code}` : ""}`;
      reject(new Error(`The command in ${name} ${how}.`));
    });
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill("SIGTERM");
      kill = setTimeout(() => child.kill("SIGKILL"), killAfterTermMs);
    };
    const deadline = setTimeout(stop, commandAnswerMs);
    stopRunningCommand = stop;
  });
}

type SignedIn = { account: Account; api: Client; user: User };

type Prepared = {
  workspaceName: string;
  breakGlass: SignedIn;
  secondAdmin: SignedIn;
  member: SignedIn;
};

type Ledger = {
  passwordSignInBefore: boolean | null;
  sessions: SignedIn[];
  totpCodes: TotpCodes;
  providersWritten: string[];
  stepsStarted: boolean;
  offRequestConfirmed: Promise<boolean> | null;
};

const checklistSlugs: readonly string[] = Object.values(checklistProviders).map(
  (provider) => provider.slug,
);

async function signedIn(
  config: ChecklistConfig,
  ledger: Ledger,
  account: Account,
): Promise<SignedIn> {
  const api = resolayApi(config);
  const user = await signInWithResolayApi(api, account, {
    codes: ledger.totpCodes,
    signal: interruption.signal,
  });
  const session = { account, api, user };
  ledger.sessions.push(session);
  return session;
}

function providerFields(config: ChecklistConfig, spec: ProviderSpec) {
  const { url, applicationSlug, clientId, clientSecret } = config.authentik;
  return spec.preset === "authentik-oidc"
    ? { baseUrl: url.href, applicationSlug, clientId, clientSecret }
    : { issuer: issuerOf(url, applicationSlug), clientId, clientSecret };
}

async function convergedProvider(
  config: ChecklistConfig,
  admin: Client,
  existing: readonly IdentityProvider[],
  spec: ProviderSpec,
): Promise<IdentityProvider> {
  const { url, applicationSlug, clientId, clientSecret } = config.authentik;
  const jit = { enabled: true, allowedDomains: [config.jitDomain] };
  const found = existing.find((provider) => provider.slug === spec.slug);
  if (found === undefined) {
    return admin.request(createIdentityProviderRoute, {
      body: {
        preset: spec.preset,
        slug: spec.slug,
        displayName: spec.displayName,
        enabled: true,
        fields: providerFields(config, spec),
        emailTrust: config.emailTrust,
        jit,
      },
    });
  }
  if (found.protocol !== "oidc") {
    throw new PreflightFailed(
      `The checklist provider ${spec.slug} uses SAML; it must use OIDC.`,
    );
  }
  return admin.request(updateIdentityProviderRoute, {
    params: { id: found.id },
    body: {
      displayName: spec.displayName,
      enabled: true,
      emailTrust: config.emailTrust,
      jit,
      config: {
        issuer: issuerOf(
          url,
          applicationSlug,
        ) as OidcIdentityProvider["config"]["issuer"],
        clientId,
        clientSecret,
      },
    },
  });
}

function redirectUriProblemOf(
  config: ChecklistConfig,
  provider: IdentityProvider,
): string | null {
  if (provider.protocol !== "oidc") {
    return `The checklist provider ${provider.slug} uses SAML; it must use OIDC.`;
  }
  const derived = redirectUriOf(config.resolayUrl, provider.slug);
  return provider.redirectUri === derived
    ? null
    : `Resolay gives the redirect URI ${provider.redirectUri} for ${provider.slug}, but ${variable("RESOLAY_URL")} gives ${derived}. Set ${variable("RESOLAY_URL")} to the public URL of the instance.`;
}

function existingProviderProblems(
  config: ChecklistConfig,
  existing: readonly IdentityProvider[],
): string[] {
  return Object.values(checklistProviders).flatMap((spec) => {
    const found = existing.find((provider) => provider.slug === spec.slug);
    if (found === undefined) return [];
    if (found.protocol !== "oidc") {
      return `The checklist provider ${spec.slug} uses SAML; it must use OIDC.`;
    }
    if (found.preset !== spec.preset) {
      return [
        `The identity provider ${spec.slug} exists with the preset ${found.preset}, not ${spec.preset}. Delete it under Settings > Administration > Security, then run again.`,
      ];
    }
    return redirectUriProblemOf(config, found) ?? [];
  });
}

async function prepareProviders(
  config: ChecklistConfig,
  ledger: Ledger,
  admin: Client,
): Promise<void> {
  const existing = await admin.requestAll(listIdentityProvidersRoute);
  const problems = existingProviderProblems(config, existing);
  if (problems.length > 0) throw new PreflightFailed(problems.join(" "));
  for (const spec of Object.values(checklistProviders)) {
    const provider = await convergedProvider(
      config,
      admin,
      existing,
      spec,
    ).catch((error: unknown) => {
      throw new PreflightFailed(
        `Resolay refused the identity provider ${spec.slug}: ${apiRefusalOf(error)}`,
      );
    });
    ledger.providersWritten.push(spec.slug);
    const problem = redirectUriProblemOf(config, provider);
    if (problem !== null) throw new PreflightFailed(problem);
  }
}

async function checklistIdentitiesOf(api: Client) {
  const identities = await api.requestAll(listIdentitiesRoute);
  return identities.filter((identity) =>
    checklistSlugs.includes(identity.provider.slug),
  );
}

async function preflight(
  config: ChecklistConfig,
  ledger: Ledger,
): Promise<Prepared> {
  const instance = await resolayApi(config)
    .request(instanceRoute)
    .catch(() => {
      throw new PreflightFailed(
        `${config.resolayUrl.origin} did not answer as Resolay does. Check ${variable("RESOLAY_URL")} and the two service token values.`,
      );
    });
  if (!instance.setupComplete || instance.workspaceName === null) {
    throw new PreflightFailed("The instance has not finished setup.");
  }
  if (!instance.passwordSignIn) {
    throw new PreflightFailed(
      "Password sign-in is off. Turn it on under Settings > Administration > Security, then run again.",
    );
  }
  ledger.passwordSignInBefore = instance.passwordSignIn;
  const breakGlass = await signedIn(config, ledger, config.breakGlass);
  const secondAdmin = await signedIn(config, ledger, config.secondAdmin);
  const member = await signedIn(config, ledger, config.member);
  const roleProblems = [
    breakGlass.user.breakGlass
      ? null
      : `${breakGlass.user.email} is not the break-glass admin.`,
    secondAdmin.user.role === "admin" && !secondAdmin.user.breakGlass
      ? null
      : `${secondAdmin.user.email} must be an admin other than the break-glass admin.`,
    member.user.role === "member"
      ? null
      : `${member.user.email} must be a member, not an admin.`,
  ].filter((problem) => problem !== null);
  if (roleProblems.length > 0) {
    throw new PreflightFailed(roleProblems.join(" "));
  }
  const users = await breakGlass.api.requestAll(listUsersRoute);
  const invites = await breakGlass.api.requestAll(listInvitesRoute);
  const newPeople = [
    ["NEW_PERSON_1", config.newPerson1.email.toLowerCase()],
    ["NEW_PERSON_2", config.newPerson2.email.toLowerCase()],
  ] as const;
  const namesOf = (holders: readonly { email: string }[]) =>
    newPeople
      .filter(([, email]) =>
        holders.some((holder) => holder.email.toLowerCase() === email),
      )
      .map(([prefix]) => variable(`${prefix}_EMAIL`));
  const taken = namesOf(users);
  if (taken.length > 0) {
    throw new PreflightFailed(
      `${taken.join(" and ")} already ${taken.length === 1 ? "has" : "have"} a Resolay account. No API removes an account so that its email can be provisioned again. Use a fresh Authentik user for each run.`,
    );
  }
  const invited = namesOf(invites);
  if (invited.length > 0) {
    throw new PreflightFailed(
      `${invited.join(" and ")} ${invited.length === 1 ? "has" : "have"} a pending invite, so the sign-in would accept the invite and not provision the account just in time. Revoke the invite under Settings > Administration > Members, or use another account at the provider.`,
    );
  }
  for (const { api, user } of [secondAdmin, member]) {
    const linked = await checklistIdentitiesOf(api);
    if (linked.length > 0) {
      throw new PreflightFailed(
        `${user.email} already has an identity at ${linked.map((identity) => identity.provider.displayName).join(" and ")}. Unlink it under Settings > Security & access, then run again.`,
      );
    }
  }
  await prepareProviders(config, ledger, breakGlass.api);
  return {
    workspaceName: instance.workspaceName,
    breakGlass,
    secondAdmin,
    member,
  };
}

type Checklist = {
  config: ChecklistConfig;
  ledger: Ledger;
  prepared: Prepared;
  browser: Browser;
  redact: Redact;
};

async function openWindow({ config, browser }: Checklist): Promise<Page> {
  const origin = config.resolayUrl.origin;
  const context = await browser.newContext({
    baseURL: origin,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(patienceMs);
  const accessHeaders = accessHeadersOf(config);
  if (config.access !== null) {
    await context.route(
      (url) => url.origin === origin,
      (route) =>
        route
          .fetch({
            headers: { ...route.request().headers(), ...accessHeaders },
            maxRedirects: 0,
          })
          .then((response) => route.fulfill({ response }))
          .catch(() => route.abort().catch(() => {})),
    );
  }
  return context.newPage();
}

async function inWindow<Result>(
  checklist: Checklist,
  use: (page: Page) => Promise<Result>,
): Promise<Result> {
  const page = await openWindow(checklist);
  try {
    return await use(page);
  } finally {
    await page.context().close();
  }
}

type Arrival = { signedInAs: string } | { denied: string; text: string };

function deniedReasonOf(page: Page): string | null {
  const url = new URL(page.url());
  return url.pathname === "/sign-in" ? url.searchParams.get("denied") : null;
}

async function arrivalOf(page: Page): Promise<Arrival> {
  return until(
    "Resolay to open signed in or to refuse the sign-in",
    async () => {
      const denied = deniedReasonOf(page);
      if (denied !== null) {
        const text = await page.getByRole("alert").first().textContent();
        return { denied, text: (text ?? "").replace(/\s+/g, " ").trim() };
      }
      const email = await page.evaluate(async (answerMs) => {
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), answerMs);
        try {
          const response = await fetch("/api/v1/me", {
            signal: deadline.signal,
          });
          if (!response.ok) return undefined;
          return ((await response.json()) as { email: string }).email;
        } finally {
          clearTimeout(timer);
        }
      }, meAnswerMs);
      return email === undefined ? undefined : { signedInAs: email };
    },
  );
}

const meAnswerMs = 5_000;

const emailVerifiedHint = `Authentik sent email_verified: false. Add a scope mapping that sends email_verified: true, or set ${variable("EMAIL_TRUST")} to always.`;

function workspaceMenu(page: Page, name: string) {
  return page
    .getByRole("button", { name, exact: true })
    .and(page.locator('aside button[aria-haspopup="menu"]'));
}

async function expectSignedInAs(
  { prepared }: Checklist,
  page: Page,
  email: string,
): Promise<string> {
  const arrival = await arrivalOf(page);
  if ("denied" in arrival) {
    const hint =
      arrival.denied === "invite-required" ? ` ${emailVerifiedHint}` : "";
    throw new Error(
      `The sign-in page says "${arrival.text}" (denied=${arrival.denied}).${hint}`,
    );
  }
  if (arrival.signedInAs.toLowerCase() !== email.toLowerCase()) {
    throw new Error(`Signed in as ${arrival.signedInAs}, not ${email}.`);
  }
  await expect(workspaceMenu(page, prepared.workspaceName)).toBeVisible();
  return `Signed in as ${arrival.signedInAs}, with the workspace menu on the page`;
}

async function expectDenied(
  page: Page,
  reason: "link-from-settings" | "password-only",
): Promise<string> {
  const arrival = await arrivalOf(page);
  if ("signedInAs" in arrival) {
    throw new Error(
      `Signed in as ${arrival.signedInAs} instead of the refusal denied=${reason}.`,
    );
  }
  if (arrival.denied !== reason) {
    throw new Error(
      `The sign-in page says "${arrival.text}" (denied=${arrival.denied}), not denied=${reason}.`,
    );
  }
  await expectVisibleRefusal(page, reason, patienceMs);
  return `/sign-in?denied=${reason}: ${expectedText.denied[reason]}`;
}

async function continueWith(
  { config }: Checklist,
  page: Page,
  provider: ProviderSpec,
  user: AuthentikUser,
): Promise<void> {
  await page.goto("/sign-in");
  await signInAtAuthentik(page, user, {
    resolayOrigin: config.resolayUrl.origin,
    authentikOrigin: config.authentik.url.origin,
    leave: () =>
      page
        .getByRole("link", {
          name: expectedText.continueWith(provider.displayName),
          exact: true,
        })
        .click(),
  });
}

function signInWithPassword(
  { config, ledger }: Checklist,
  page: Page,
  account: Account,
): Promise<void> {
  return signInWithResolayPassword(page, account, config.resolayUrl.origin, {
    codes: ledger.totpCodes,
    signal: interruption.signal,
  });
}

async function openSignedIn(
  checklist: Checklist,
  page: Page,
  account: Account,
): Promise<void> {
  await page.goto("/sign-in");
  await signInWithPassword(checklist, page, account);
  await expect(
    page.getByRole("heading", { name: expectedText.homeHeading }),
  ).toBeVisible();
}

function signInMethodsOn(page: Page, provider: ProviderSpec) {
  const methods = page.getByRole("region", {
    name: expectedText.signInMethods,
  });
  const button = (name: string) =>
    methods.getByRole("button", { name, exact: true });
  const unlinkName = expectedText.unlink(provider.displayName);
  const unlink = button(unlinkName);
  return {
    methods,
    password: methods.getByText(expectedText.password, { exact: true }),
    link: button(expectedText.link(provider.displayName)),
    unlink,
    identity: methods.getByRole("listitem").filter({
      has: page.getByRole("button", { name: unlinkName, exact: true }),
    }),
  };
}

async function passwordSwitchOn(page: Page) {
  await page.goto("/settings/admin/security");
  return page
    .getByRole("region", { name: expectedText.loginMethods, exact: true })
    .getByRole("switch", { name: expectedText.passwordSignInSwitch });
}

async function passwordSignInIs(
  { prepared }: Checklist,
  wanted: boolean,
): Promise<void> {
  await until(`password sign-in to be ${wanted ? "on" : "off"}`, async () => {
    const policy = await prepared.breakGlass.api.request(getAuthPolicyRoute);
    return policy.passwordSignIn === wanted ? true : undefined;
  });
}

type ProviderRun = {
  provider: ProviderSpec;
  newcomer: Person;
  secondAdminWindow: Page | null;
};

async function jitSignIn(
  checklist: Checklist,
  { provider, newcomer }: ProviderRun,
  { check }: Recorder,
): Promise<void> {
  const { breakGlass } = checklist.prepared;
  await check(`The new person signs in through ${provider.displayName}`, () =>
    inWindow(checklist, async (page) => {
      await continueWith(checklist, page, provider, newcomer.authentik);
      return expectSignedInAs(checklist, page, newcomer.email);
    }),
  );
  await check(
    "Settings > Administration > Members lists the person as a member",
    () =>
      inWindow(checklist, async (page) => {
        await openSignedIn(checklist, page, breakGlass.account);
        await page.goto("/settings/admin/members");
        const row = page
          .getByRole("table", { name: expectedText.membersTable })
          .getByRole("row")
          .filter({ has: page.getByText(newcomer.email, { exact: true }) });
        await expect(row.getByRole("cell").nth(1)).toHaveText(
          expectedText.memberRole,
        );
        return `${newcomer.email}: ${expectedText.memberRole}`;
      }),
  );
}

async function memberLinkedByVerifiedEmail(
  checklist: Checklist,
  { provider }: ProviderRun,
  { check }: Recorder,
): Promise<void> {
  const { member } = checklist.prepared;
  await inWindow(checklist, async (page) => {
    await check(
      `The member signs in through ${provider.displayName}`,
      async () => {
        await continueWith(checklist, page, provider, member.account.authentik);
        return expectSignedInAs(checklist, page, member.account.email);
      },
    );
    await check(
      `Security & access lists one identity for ${provider.displayName}`,
      async () => {
        await page.goto(accountSecurityPath);
        const { unlink, identity } = signInMethodsOn(page, provider);
        await expect(unlink).toHaveCount(1);
        await expect(identity).toContainText(member.account.email);
        return `One identity, ${member.account.email}`;
      },
    );
  });
}

async function adminRefusedLinkingByEmail(
  checklist: Checklist,
  providerRun: ProviderRun,
  { check }: Recorder,
): Promise<void> {
  const { provider } = providerRun;
  const { secondAdmin } = checklist.prepared;
  const page = await openWindow(checklist);
  try {
    await check(
      `The second admin is refused through ${provider.displayName}`,
      async () => {
        await continueWith(
          checklist,
          page,
          provider,
          secondAdmin.account.authentik,
        );
        const refusal = await expectDenied(page, "link-from-settings");
        await expect(
          page.getByRole("link", { name: expectedText.goToSecurityAndAccess }),
        ).toBeVisible();
        return `${refusal} ${expectedText.goToSecurityAndAccess}`;
      },
    );
    await check(
      "Go to Security & access and the password open Sign-in methods with the password, Link and no identity",
      async () => {
        await page
          .getByRole("link", { name: expectedText.goToSecurityAndAccess })
          .click();
        await signInWithPassword(checklist, page, secondAdmin.account);
        await expect(
          page.getByRole("heading", {
            name: expectedText.securityAndAccessHeading,
            level: 1,
          }),
        ).toBeVisible();
        const { password, link, unlink } = signInMethodsOn(page, provider);
        await expect(password).toBeVisible();
        await expect(link).toBeVisible();
        await expect(unlink).toHaveCount(0);
        return `${expectedText.password}, ${expectedText.link(provider.displayName)}, no identity`;
      },
    );
    providerRun.secondAdminWindow = page;
  } finally {
    if (providerRun.secondAdminWindow === null) await page.context().close();
  }
}

async function breakGlassAdminRefused(
  checklist: Checklist,
  { provider }: ProviderRun,
  { check }: Recorder,
): Promise<void> {
  const { breakGlass } = checklist.prepared;
  await inWindow(checklist, async (page) => {
    await check(
      `The break-glass admin is refused through ${provider.displayName}`,
      async () => {
        await continueWith(
          checklist,
          page,
          provider,
          breakGlass.account.authentik,
        );
        return expectDenied(page, "password-only");
      },
    );
    await check(
      "After the password, Sign-in methods lists the password and offers no Link",
      async () => {
        await signInWithPassword(checklist, page, breakGlass.account);
        await expect(
          page.getByRole("heading", { name: expectedText.homeHeading }),
        ).toBeVisible();
        await page.goto(accountSecurityPath);
        const { methods, password } = signInMethodsOn(page, provider);
        await expect(password).toBeVisible();
        await expect(
          methods.getByRole("button", { name: /^Link / }),
        ).toHaveCount(0);
        return `${expectedText.password}, no Link`;
      },
    );
  });
}

async function explicitLinking(
  checklist: Checklist,
  { provider, secondAdminWindow: page }: ProviderRun,
  { check, notRun }: Recorder,
): Promise<void> {
  const { config, prepared } = checklist;
  const { account } = prepared.secondAdmin;
  if (page === null) {
    notRun(
      expectedText.link(provider.displayName),
      "Step 3 did not leave the second admin signed in on Security & access.",
    );
    return;
  }
  await check(
    `${expectedText.link(provider.displayName)} returns to Security & access with the identity`,
    async () => {
      const { methods, link, unlink, identity } = signInMethodsOn(
        page,
        provider,
      );
      await signInAtAuthentik(page, account.authentik, {
        resolayOrigin: config.resolayUrl.origin,
        authentikOrigin: config.authentik.url.origin,
        leave: () => link.click(),
      });
      expect(new URL(page.url()).pathname).toBe(accountSecurityPath);
      await expect(methods.getByRole("status")).toHaveText(
        expectedText.linked(provider.displayName),
      );
      await expect(identity).toContainText(account.email);
      await expect(unlink).toBeVisible();
      return `${expectedText.linked(provider.displayName)} ${account.email}, ${expectedText.unlink(provider.displayName)}`;
    },
  );
  await check("The second admin signs out", async () => {
    await page.goto("/");
    await workspaceMenu(page, prepared.workspaceName).click();
    await page
      .getByRole("menuitem", { name: expectedText.signOut, exact: true })
      .click();
    await expect(
      page.getByRole("button", {
        name: expectedText.signInButton,
        exact: true,
      }),
    ).toBeVisible();
    return "Signed out";
  });
  await check(`The second admin signs in through ${provider.displayName}`, () =>
    inWindow(checklist, async (fresh) => {
      await continueWith(checklist, fresh, provider, account.authentik);
      return expectSignedInAs(checklist, fresh, account.email);
    }),
  );
}

async function refusedLogin(
  config: ChecklistConfig,
  account: Account,
): Promise<string> {
  const response = await fetch(new URL(loginRoute.path, config.resolayUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...accessHeadersOf(config),
    },
    body: JSON.stringify({ email: account.email, password: account.password }),
    redirect: "error",
    signal: AbortSignal.any([
      interruption.signal,
      AbortSignal.timeout(apiAnswerMs),
    ]),
  });
  const { status, title } = expectedText.refusedPassword;
  const answered = (await response.json().catch(() => ({}))) as {
    title?: unknown;
  };
  if (response.status !== status || answered?.title !== title) {
    throw new Error(
      `Unexpected password sign-in response (HTTP ${response.status}).`,
    );
  }
  return `${account.email}: ${status} ${title}`;
}

async function passwordSignInOff(
  checklist: Checklist,
  { check }: Recorder,
): Promise<void> {
  const { config, prepared } = checklist;
  await check(
    "The checklist's API session of the break-glass admin is opened with a sign-in link, so it stays",
    async () => {
      const { token } = await printedSignInLink(checklist);
      await prepared.breakGlass.api.request(signInWithLinkTokenRoute, {
        body: { token },
      });
      return "Signed in through the link";
    },
  );
  await check(
    "An admin turns Password sign-in off under Settings > Administration > Security",
    () =>
      inWindow(checklist, async (page) => {
        await openSignedIn(checklist, page, prepared.breakGlass.account);
        const passwordSignIn = await passwordSwitchOn(page);
        const confirmed = page
          .waitForResponse(
            (response) => {
              const request = response.request();
              const url = new URL(response.url());
              return (
                url.origin === config.resolayUrl.origin &&
                url.pathname === updateAuthPolicyRoute.path &&
                request.method() === "PATCH" &&
                request.postDataJSON()?.passwordSignIn === false
              );
            },
            { timeout: 0 },
          )
          .then(
            async (response) =>
              response.ok() &&
              AuthPolicy.parse(await response.json()).passwordSignIn === false,
          )
          .catch(() => false);
        const offRequestConfirmed = Promise.race([
          confirmed,
          pause(apiAnswerMs, false, { ref: false }),
        ]);
        checklist.ledger.offRequestConfirmed = offRequestConfirmed;
        try {
          await passwordSignIn.click();
          await page
            .getByRole("button", {
              name: expectedText.turnOffAndEndSessions,
              exact: true,
            })
            .click();
          await passwordSignInIs(checklist, false);
        } finally {
          await offRequestConfirmed;
        }
        return "Off";
      }),
  );
  await check("/sign-in shows only Continue with buttons", () =>
    inWindow(checklist, async (page) => {
      const { ssoProviders } = await resolayApi(config).request(instanceRoute);
      await page.goto("/sign-in");
      return expectProviderLinksOnly(
        page,
        config.resolayUrl.origin,
        ssoProviders,
        patienceMs,
      );
    }),
  );
  await check("The member's correct password is refused", () =>
    refusedLogin(config, prepared.member.account),
  );
  await check("The break-glass admin's correct password is refused", () =>
    refusedLogin(config, prepared.breakGlass.account),
  );
}

async function restartCount(command: Command): Promise<string> {
  const name = variable("RESTART_COUNT_COMMAND");
  const count = restartCountOf(await runCommand(name, command));
  if (count === null) {
    throw new Error(`The command in ${name} printed no restart count.`);
  }
  return count;
}

async function openSignInLink(page: Page, link: string): Promise<void> {
  await page.goto(link).catch(() => {
    throw new Error("The sign-in link did not open.");
  });
}

async function printedSignInLink(checklist: Checklist) {
  const { config, prepared } = checklist;
  const { email } = prepared.breakGlass.account;
  const output = await runCommand(
    variable("BREAK_GLASS_COMMAND"),
    config.commands.breakGlass,
    ["--email", email],
  );
  const parsed = breakGlassOutputOf(output, email, config.resolayUrl);
  if (!parsed.ok) throw new Error(parsed.problem);
  checklist.redact.alsoHide(parsed.token);
  return parsed;
}

async function breakGlassSignInLink(
  checklist: Checklist,
  { check, notRun }: Recorder,
): Promise<void> {
  const { config, prepared } = checklist;
  const { email } = prepared.breakGlass.account;
  const policy = await prepared.breakGlass.api.request(getAuthPolicyRoute);
  if (policy.passwordSignIn) {
    notRun(
      "Password sign-in is still off",
      "Step 6 did not turn password sign-in off.",
    );
    return;
  }
  const restartCommand = config.commands.restartCount;
  let restartsBefore = "";
  if (restartCommand !== null) {
    await check("The restart count before the step", async () => {
      restartsBefore = await restartCount(restartCommand);
      return restartsBefore;
    });
  }
  let link = "";
  await check("The break-glass command prints a sign-in link", async () => {
    link = (await printedSignInLink(checklist)).link;
    return expectedText.breakGlassLinkIntro(email);
  });
  await inWindow(checklist, async (page) => {
    await check("The link signs in as the break-glass admin", async () => {
      await openSignInLink(page, link);
      await expect(
        page.getByText(expectedText.signInLinkPreview(email), { exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", {
          name: expectedText.signInAs(email),
          exact: true,
        })
        .click();
      const signedInAs = await expectSignedInAs(checklist, page, email);
      return `${expectedText.signInLinkPreview(email)} ${expectedText.signInAs(email)}. ${signedInAs}`;
    });
    try {
      await check(
        "The same link does not work again while password sign-in is off",
        () =>
          inWindow(checklist, async (again) => {
            await openSignInLink(again, link);
            await expect(
              again.getByRole("heading", {
                name: expectedText.unusableSignInLink,
              }),
            ).toBeVisible();
            await expect(
              again.getByText(expectedText.unusableSignInLinkHelp, {
                exact: true,
              }),
            ).toBeVisible();
            await passwordSignInIs(checklist, false);
            return `${expectedText.unusableSignInLink}. ${expectedText.unusableSignInLinkHelp}`;
          }),
      );
    } finally {
      await check(
        "Signed in through the link, the admin turns Password sign-in back on",
        async () => {
          const passwordSignIn = await passwordSwitchOn(page);
          await passwordSignIn.check();
          await passwordSignInIs(checklist, true);
          return "On";
        },
      );
    }
  });
  const unchanged = "The restart count is the same as before the step";
  if (restartCommand === null) {
    notRun(
      unchanged,
      `The link checks passed. Set ${variable("RESTART_COUNT_COMMAND")} to run this check.`,
    );
    return;
  }
  await check(unchanged, async () => {
    const restartsAfter = await restartCount(restartCommand);
    if (restartsAfter !== restartsBefore) {
      throw new Error(
        `The restart count was ${restartsBefore} before and ${restartsAfter} after.`,
      );
    }
    return `${restartsBefore} before, ${restartsAfter} after`;
  });
}

const providerSteps = [
  jitSignIn,
  memberLinkedByVerifiedEmail,
  adminRefusedLinkingByEmail,
  breakGlassAdminRefused,
  explicitLinking,
] as const;

async function providerChecks(
  checklist: Checklist,
  providerRun: ProviderRun,
  namePrefixOf: (step: number) => string,
): Promise<Check[][]> {
  const checks: Check[][] = [];
  try {
    for (const [index, step] of providerSteps.entries()) {
      const recorder = recorderOf(checklist.redact, namePrefixOf(index + 1));
      checks.push(
        await recorded(recorder, () => step(checklist, providerRun, recorder)),
      );
    }
  } finally {
    await providerRun.secondAdminWindow?.context().close();
  }
  return checks;
}

async function signedInAgain(
  { api, account }: SignedIn,
  codes: TotpCodes,
  signal: AbortSignal,
): Promise<void> {
  await api
    .request(meRoute)
    .catch(() => signInWithResolayApi(api, account, { codes, signal }));
}

async function restorePasswordSignIn(ledger: Ledger): Promise<string> {
  const wanted = ledger.passwordSignInBefore;
  if (wanted === null) return "not read, so not changed";
  const onOrOff = wanted ? "on" : "off";
  const admins = ledger.sessions.filter(({ user }) => user.role === "admin");
  const mayBeChanged = ledger.offRequestConfirmed !== null;
  const offRequestConfirmed = (await ledger.offRequestConfirmed) ?? true;
  const read = (api: Client) =>
    api.request(getAuthPolicyRoute).then(
      (policy) => policy.passwordSignIn,
      () => null,
    );
  let lastError: unknown = new Error("No admin session is open.");
  for (const waitMs of [0, 500, 2_000]) {
    await pause(waitMs);
    for (const { api } of admins) {
      try {
        if (!mayBeChanged) {
          const policy = await api.request(getAuthPolicyRoute);
          if (policy.passwordSignIn === wanted) {
            return `already ${onOrOff}, as before the run`;
          }
        }
        const written: AuthPolicy = await api.request(updateAuthPolicyRoute, {
          body: { passwordSignIn: wanted },
        });
        const now = await read(api);
        if (
          written.passwordSignIn !== wanted ||
          (now !== null && now !== wanted)
        ) {
          lastError = new Error("The switch did not keep the restored value.");
          continue;
        }
        if (!offRequestConfirmed) {
          throw new UnconfirmedRestore(
            `written ${onOrOff} again, but unconfirmed: the request to turn password sign-in off may still arrive. Check Settings > Administration > Security.`,
          );
        }
        return now === null
          ? `turned back ${onOrOff}, by the answer to the write; the read after it failed`
          : `turned back ${onOrOff}`;
      } catch (error) {
        if (error instanceof UnconfirmedRestore) throw error;
        lastError = error;
      }
    }
  }
  if (!offRequestConfirmed) {
    throw new UnconfirmedRestore(
      "Password sign-in remains unconfirmed after retries. The request to turn it off may still arrive. Check Settings > Administration > Security.",
    );
  }
  throw lastError;
}

async function identityIdAt(
  api: Client,
  provider: ProviderSpec,
): Promise<string | null> {
  const identities = await checklistIdentitiesOf(api);
  return (
    identities.find((identity) => identity.provider.slug === provider.slug)
      ?.id ?? null
  );
}

async function bothIdentitiesCoexist(
  { api, user }: SignedIn,
  firstIdentityId: string | null,
): Promise<string> {
  const first = checklistProviders.authentik;
  if (firstIdentityId === null) {
    throw new Error(
      `${user.email} had no identity at ${first.displayName} before step 8.`,
    );
  }
  const identities = await checklistIdentitiesOf(api);
  const slugs = identities.map((identity) => identity.provider.slug).sort();
  if (
    slugs.join() !== [...checklistSlugs].sort().join() ||
    !identities.some((identity) => identity.id === firstIdentityId)
  ) {
    throw new Error(
      `${user.email} has ${identities.length} identities at the checklist providers (${slugs.join(", ") || "none"}), and the first one is ${identities.some((identity) => identity.id === firstIdentityId) ? "still there" : "gone"}.`,
    );
  }
  return `${user.email}: the identity at ${first.displayName} is still there, with one at ${checklistProviders.genericOidc.displayName}`;
}

async function runSteps(checklist: Checklist): Promise<StepResult[]> {
  const { config, redact } = checklist;
  const steps: StepResult[] = [];
  const finish = (step: StepNumber, checks: Check[]) => {
    const result = stepResultOf(step, checks, new Date().toISOString());
    steps.push(result);
    progress(
      `Step ${step}: ${result.status}${result.reason === "" ? "" : `. ${result.reason}`}`,
    );
  };
  const withAuthentikPreset = await providerChecks(
    checklist,
    {
      provider: checklistProviders.authentik,
      newcomer: config.newPerson1,
      secondAdminWindow: null,
    },
    () => "",
  );
  withAuthentikPreset.forEach((checks, index) => {
    finish((index + 1) as StepNumber, checks);
  });
  const adminSingleSignOnWorks = steps[4]?.status === "pass";
  const six = recorderOf(redact);
  finish(
    6,
    await recorded(six, async () => {
      if (!adminSingleSignOnWorks) {
        six.notRun(
          "An admin turns Password sign-in off under Settings > Administration > Security",
          "Step 5 did not pass, so no admin is known to sign in through single sign-on. Password sign-in stays on.",
        );
        return;
      }
      await passwordSignInOff(checklist, six);
    }),
  );
  const seven = recorderOf(redact);
  finish(
    7,
    await recorded(seven, () => breakGlassSignInLink(checklist, seven)),
  );
  const eight = recorderOf(redact);
  const withGenericOidc = await recorded(eight, async () => {
    await eight.check(
      "Password sign-in is as it was before the run",
      async () => {
        const { ledger } = checklist;
        await restorePasswordSignIn(ledger);
        await Promise.all(
          ledger.sessions.map((session) =>
            signedInAgain(session, ledger.totpCodes, interruption.signal),
          ),
        );
        return ledger.passwordSignInBefore ? "On" : "Off";
      },
    );
    const people = [checklist.prepared.member, checklist.prepared.secondAdmin];
    const firstIdentityIds = await Promise.all(
      people.map(({ api }) => identityIdAt(api, checklistProviders.authentik)),
    );
    const repeated = await providerChecks(
      checklist,
      {
        provider: checklistProviders.genericOidc,
        newcomer: config.newPerson2,
        secondAdminWindow: null,
      },
      (step) => `8.${step} `,
    );
    eight.checks.push(...repeated.flat());
    if (repeated.flat().some((check) => check.status !== "pass")) return;
    for (const [index, person] of people.entries()) {
      await eight.check(
        `${person.user.email} has one identity at each provider`,
        () => bothIdentitiesCoexist(person, firstIdentityIds[index] ?? null),
      );
    }
  });
  finish(8, withGenericOidc);
  return steps;
}

async function unlinkWhatTheRunLinked(
  { api, user }: SignedIn,
  attempt: (what: string, act: () => Promise<string>) => Promise<boolean>,
): Promise<void> {
  let linked: Awaited<ReturnType<typeof checklistIdentitiesOf>> = [];
  await attempt(
    `Identities of ${user.email} at the checklist providers`,
    async () => {
      linked = await checklistIdentitiesOf(api);
      return linked.length === 0 ? "none to unlink" : `${linked.length} found`;
    },
  );
  for (const identity of linked) {
    await attempt(
      `Identity of ${user.email} at ${identity.provider.displayName}`,
      async () => {
        await api.request(unlinkIdentityRoute, { params: { id: identity.id } });
        return "unlinked";
      },
    );
  }
}

async function restore(
  config: ChecklistConfig,
  ledger: Ledger,
  redact: Redact,
): Promise<RestoreItem[]> {
  const restored: RestoreItem[] = [];
  const attempt = async (what: string, act: () => Promise<string>) => {
    const item = await act().then(
      (outcome) => ({ what, outcome, ok: true }),
      (error: unknown) => ({
        what,
        outcome: `not restored: ${redactedBrief(error, redact)}`,
        ok: false,
      }),
    );
    restored.push(item);
    return item.ok;
  };
  let passwordRestored = false;
  if (ledger.passwordSignInBefore !== null && ledger.sessions.length > 0) {
    passwordRestored = await attempt("Password sign-in", () =>
      restorePasswordSignIn(ledger),
    );
  }
  const deadline = AbortSignal.timeout(60_000);
  await Promise.all(
    ledger.sessions.map((session) =>
      signedInAgain(session, ledger.totpCodes, deadline).catch(
        (error: unknown) =>
          restored.push({
            what: `The checklist's API session of ${session.user.email}`,
            outcome: `not signed in again: ${redactedBrief(error, redact)}`,
            ok: false,
          }),
      ),
    ),
  );
  if (ledger.stepsStarted) {
    for (const session of ledger.sessions) {
      if (session.user.breakGlass) continue;
      if (session.user.role === "admin" && !passwordRestored) {
        restored.push({
          what: `Identities of the second admin (${session.user.email}) at the checklist providers`,
          outcome:
            "kept for recovery. Once password sign-in is confirmed on, unlink them under Settings > Security & access.",
          ok: false,
        });
        continue;
      }
      await unlinkWhatTheRunLinked(session, attempt);
    }
    restored.push({
      what: `Accounts of ${config.newPerson1.email} and ${config.newPerson2.email}`,
      outcome:
        "kept, because no API removes an account. Use fresh Authentik users for the next run.",
      ok: true,
    });
  }
  if (ledger.providersWritten.length > 0) {
    restored.push({
      what: `Identity providers ${ledger.providersWritten.join(" and ")}`,
      outcome:
        "written by this run and kept, so their redirect URIs stay registered in Authentik",
      ok: true,
    });
  }
  for (const { api, user } of ledger.sessions) {
    await attempt(`The checklist's API session of ${user.email}`, async () => {
      await api.request(logoutRoute);
      return "signed out";
    });
  }
  return restored;
}

async function instanceVersion(config: ChecklistConfig): Promise<string> {
  if (config.commands.version === null) return instanceVersionOf("");
  return runCommand(variable("VERSION_COMMAND"), config.commands.version).then(
    instanceVersionOf,
    () => instanceVersionOf(""),
  );
}

async function checklistReport(
  config: ChecklistConfig,
  redact: Redact,
): Promise<ChecklistReport> {
  const startedAt = new Date().toISOString();
  const ledger: Ledger = {
    passwordSignInBefore: null,
    sessions: [],
    totpCodes: new TotpCodes(),
    providersWritten: [],
    stepsStarted: false,
    offRequestConfirmed: null,
  };
  const head = {
    startedAt,
    instanceVersion: await instanceVersion(config),
    emailTrust: config.emailTrust,
    resolayUrl: config.resolayUrl.origin,
  };
  let preflightResult: ChecklistReport["preflight"] = {
    status: "pass",
    reason: "",
  };
  let steps: StepResult[] = [];
  let restored: RestoreItem[] = [];
  let browser: Browser | null = null;
  const interrupt = (signal: NodeJS.Signals) => {
    if (interruptedBy === null) {
      progress(`Interrupted by ${signal}. Restoring before the exit.`);
    }
    interruptedBy = signal;
    interruption.abort();
    stopRunningCommand?.();
    void Promise.resolve(ledger.offRequestConfirmed).then(() =>
      browser?.close().catch(() => {}),
    );
  };
  for (const signal of ownedSignals) process.on(signal, interrupt);
  try {
    const prepared = await preflight(config, ledger).catch((error: unknown) => {
      const reason = `Preflight failed: ${redactedBrief(error, redact)}`;
      preflightResult = { status: "fail", reason };
      steps = notRunSteps(reason, new Date().toISOString());
      return null;
    });
    if (prepared !== null) {
      ledger.stepsStarted = true;
      browser = await chromium.launch({
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
      steps = await runSteps({ config, ledger, prepared, browser, redact });
    }
  } catch (error) {
    steps = notRunSteps(
      `The run stopped: ${redactedBrief(error, redact)}`,
      new Date().toISOString(),
    );
  } finally {
    restored = await restore(config, ledger, redact);
    await browser?.close().catch(() => {});
    for (const signal of ownedSignals) process.off(signal, interrupt);
  }
  return {
    ...head,
    finishedAt: new Date().toISOString(),
    preflight: preflightResult,
    interruptedBy,
    steps,
    restored,
  };
}

async function main(redact: Redact): Promise<number> {
  if (process.argv.includes("--print-redirect-uris")) {
    const resolayUrl = parseResolayUrl(process.env);
    for (const { slug } of Object.values(checklistProviders)) {
      progress(redirectUriOf(resolayUrl, slug));
    }
    return 0;
  }
  const config = parseChecklistConfig(process.env, process.cwd());
  const report = redactDeep(await checklistReport(config, redact), redact);
  await mkdir(config.outputDir, { recursive: true });
  const json = join(config.outputDir, "authentik-checklist.json");
  const markdown = join(config.outputDir, "authentik-checklist.md");
  await writeFile(json, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(markdown, renderMarkdown(report));
  if (report.preflight.status === "fail") progress(report.preflight.reason);
  for (const item of report.restored) {
    progress(`Restore: ${item.what}: ${item.outcome}`);
  }
  progress(`Report: ${json} and ${markdown}`);
  return passedAndRestored(report) ? 0 : 1;
}

const redactSecrets = redactorOf(secretInputsOf(process.env));

function progress(
  line: string,
  stream: NodeJS.WritableStream = process.stdout,
): void {
  stream.write(`${redactSecrets(line)}\n`);
}

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", () => {});
}
process.on("unhandledRejection", (reason) => {
  progress(redactedBrief(reason, redactSecrets), process.stderr);
});
try {
  process.exitCode = await main(redactSecrets);
} catch (error) {
  const problems =
    error instanceof ChecklistConfigError
      ? error.problems
      : [redactedBrief(error, redactSecrets)];
  for (const problem of problems) progress(problem, process.stderr);
  process.exitCode = 2;
}
