import { setTimeout as pause } from "node:timers/promises";
import { expect, type Page } from "@playwright/test";
import {
  type Instance,
  loginRoute,
  problemFields,
  ssoStartPath,
} from "@resolay/schema";
import { type Client, isProblem } from "@resolay/sdk";
import {
  type Account,
  type AuthentikUser,
  checklistProviders,
} from "./authentik-checklist-config.ts";
import { expectedText } from "./authentik-checklist-texts.ts";
import type { TotpCodes } from "./authentik-checklist-totp.ts";

type Stage = "identification" | "password" | "consent";

type Observed = { at: "resolay" } | { at: "authentik"; stages: Stage[] };

const stageSelector = {
  identification: 'ak-stage-identification input[name="uidField"]:visible',
  password:
    ':is(ak-stage-identification, ak-stage-password) input[name="password"]:visible',
  consent: 'ak-stage-consent button[type="submit"]:visible',
} as const satisfies Record<Stage, string>;

const stages = Object.keys(stageSelector) as Stage[];

export class AuthentikLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthentikLoginError";
  }
}

function isShown(page: Page, stage: Stage): Promise<boolean> {
  return page
    .locator(stageSelector[stage])
    .first()
    .isVisible()
    .catch(() => false);
}

async function observe(
  page: Page,
  resolayOrigin: string,
  leftFrom: string,
): Promise<Observed> {
  const url = page.url();
  if (url !== leftFrom && URL.parse(url)?.origin === resolayOrigin) {
    return { at: "resolay" };
  }
  const shown = await Promise.all(stages.map((stage) => isShown(page, stage)));
  return { at: "authentik", stages: stages.filter((_, index) => shown[index]) };
}

const stageTagsInTheExecutor = `[...(document.querySelector("ak-flow-executor")?.shadowRoot?.children ?? [])]
  .map((element) => element.tagName.toLowerCase())
  .filter((tag) => tag.startsWith("ak-stage-"))`;

function shownStageTags(page: Page): Promise<string[]> {
  return page.evaluate<string[]>(stageTagsInTheExecutor).catch(() => []);
}

async function submit(
  page: Page,
  shown: readonly Stage[],
  user: AuthentikUser,
): Promise<void> {
  const within = { timeout: 5_000 };
  const field = (stage: Stage) => page.locator(stageSelector[stage]).first();
  if (shown.includes("identification")) {
    await field("identification").fill(user.login, within);
  }
  if (shown.includes("password")) {
    await secretTyped(
      () => field("password").fill(user.password, within),
      `Could not type the Authentik password for ${user.label} into the password field.`,
    );
    await field("password").press("Enter", within);
  } else if (shown.includes("identification")) {
    await field("identification").press("Enter", within);
  } else {
    await field("consent").click(within);
  }
}

export class SecretEntryError extends Error {
  constructor(diagnostic: string) {
    super(diagnostic);
    this.name = "SecretEntryError";
  }
}

export async function secretTyped(
  type: () => Promise<unknown>,
  diagnostic: string,
): Promise<void> {
  const failed = await type().then(
    () => false,
    () => true,
  );
  if (failed) throw new SecretEntryError(diagnostic);
}

function stuck(
  stayedOn: readonly Stage[],
  unknownTags: readonly string[],
  user: AuthentikUser,
): AuthentikLoginError {
  const whose = `the Authentik user of ${user.variablePrefix}*`;
  if (stayedOn.length > 0) {
    return new AuthentikLoginError(
      `Authentik stayed on the ${stayedOn.join(" and ")} stage for ${whose}. Check that user's login and password.`,
    );
  }
  if (unknownTags.length > 0) {
    return new AuthentikLoginError(
      `Authentik showed ${unknownTags.join(", ")} for ${whose}. The checklist drives only these stages: ${stages.join(", ")}.`,
    );
  }
  return new AuthentikLoginError(
    `The browser did not come back from Authentik for ${whose}.`,
  );
}

function requireResolayOrigin(page: Page, resolayOrigin: string): void {
  const origin = URL.parse(page.url())?.origin;
  if (origin !== resolayOrigin) {
    throw new Error(
      `The sign-in form is on a page at ${origin ?? "an unknown address"}, and it is not Resolay at ${resolayOrigin}. Nothing was typed there.`,
    );
  }
}

async function submitResolaySignIn(page: Page, resolayOrigin: string) {
  const loginUrl = new URL(loginRoute.path, resolayOrigin).href;
  const [response] = await Promise.all([
    page.waitForResponse(
      (answer) =>
        answer.url() === loginUrl && answer.request().method() === "POST",
    ),
    page
      .getByRole("button", { name: expectedText.signInButton, exact: true })
      .click(),
  ]);
  return response;
}

type PasswordCredentials = Pick<Account, "password" | "totp"> & {
  email: string;
  authentik: Pick<AuthentikUser, "label">;
};

type TotpSignIn = { codes: TotpCodes; signal?: AbortSignal };

function nextTotpCode(
  account: PasswordCredentials,
  { codes, signal }: TotpSignIn,
) {
  const { secret, variable } = account.totp;
  if (secret === null) {
    throw new Error(
      `Set ${variable}. This Resolay account requires an authentication code.`,
    );
  }
  return codes.next(account.email, secret, signal);
}

export function apiRefusalOf(error: unknown): string {
  return isProblem(error)
    ? `HTTP ${error.status}`
    : "the request did not complete";
}

export async function signInWithResolayApi(
  api: Pick<Client, "request">,
  account: Account,
  totp: TotpSignIn,
) {
  const { email, password, authentik } = account;
  totp.codes.assertSignInAllowed(email);
  const body = { email, password };
  try {
    return await api.request(loginRoute, { body });
  } catch (error) {
    if (!isProblem(error, "totp-required")) {
      throw new Error(
        `Could not sign in with ${authentik.variablePrefix}PASSWORD: ${apiRefusalOf(error)}`,
      );
    }
  }
  const code = await nextTotpCode(account, totp);
  try {
    return await api.request(loginRoute, { body: { ...body, code } });
  } catch (refusal) {
    if (
      isProblem(refusal, "totp-required") ||
      isProblem(refusal, "invalid-credentials")
    ) {
      totp.codes.refuse(email, authentik.label);
    }
    throw new Error(
      `Could not sign in with ${account.totp.variable}: ${apiRefusalOf(refusal)}`,
    );
  }
}

export async function signInWithResolayPassword(
  page: Page,
  credentials: PasswordCredentials,
  resolayOrigin: string,
  totp: TotpSignIn,
): Promise<void> {
  totp.codes.assertSignInAllowed(credentials.email);
  requireResolayOrigin(page, resolayOrigin);
  await page
    .getByLabel(expectedText.emailField, { exact: true })
    .fill(credentials.email);
  await secretTyped(
    () =>
      page
        .getByLabel(expectedText.passwordField, { exact: true })
        .fill(credentials.password),
    `Could not type the Resolay password for ${credentials.authentik.label} into the sign-in form.`,
  );
  const response = await submitResolaySignIn(page, resolayOrigin);
  if (response.ok()) return;
  const role = credentials.authentik.label;
  const challenge = problemFields("totp-required").safeParse(
    await response.json().catch(() => null),
  );
  if (!challenge.success) {
    throw new Error(
      `Resolay refused password sign-in for ${role} (HTTP ${response.status()}).`,
    );
  }
  const field = page.getByLabel(expectedText.authenticationCodeField, {
    exact: true,
  });
  await expect(field).toBeVisible();
  const code = await nextTotpCode(credentials, totp);
  requireResolayOrigin(page, resolayOrigin);
  await secretTyped(
    () => field.fill(code),
    `Could not type the Resolay authentication code for ${role} into the sign-in form.`,
  );
  const confirmed = await submitResolaySignIn(page, resolayOrigin);
  if (!confirmed.ok()) {
    totp.codes.refuse(credentials.email, role);
    throw new Error(
      `Resolay refused the authentication code for ${role} (HTTP ${confirmed.status()}).`,
    );
  }
}

export async function signInAtAuthentik(
  page: Page,
  user: AuthentikUser,
  options: {
    resolayOrigin: string;
    authentikOrigin: string;
    leave: () => Promise<void>;
    timeoutMs?: number;
  },
): Promise<void> {
  const leftFrom = page.url();
  await options.leave();
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  const submitted = new Set<Stage>();
  for (;;) {
    const observed = await observe(page, options.resolayOrigin, leftFrom);
    if (observed.at === "resolay") return;
    const unsubmitted = observed.stages.filter(
      (stage) => !submitted.has(stage),
    );
    if (
      unsubmitted.length > 0 &&
      unsubmitted.length === observed.stages.length
    ) {
      const origin = URL.parse(page.url())?.origin;
      if (origin !== options.authentikOrigin) {
        throw new AuthentikLoginError(
          `A page at ${origin ?? "an unknown address"} asked for the sign-in of the Authentik user of ${user.variablePrefix}*, and it is not Authentik at ${options.authentikOrigin}. Nothing was typed there.`,
        );
      }
      const sent = await submit(page, unsubmitted, user).then(
        () => true,
        () => false,
      );
      if (sent) for (const stage of unsubmitted) submitted.add(stage);
    }
    if (Date.now() > deadline) {
      throw stuck(observed.stages, await shownStageTags(page), user);
    }
    await pause(100);
  }
}

export async function expectVisibleRefusal(
  page: Page,
  reason: "link-from-settings" | "password-only",
  timeout: number,
): Promise<void> {
  const alert = page.getByRole("alert").first();
  await expect(alert).toBeVisible({ timeout });
  await expect(alert).toContainText(expectedText.denied[reason], {
    useInnerText: true,
    timeout,
  });
}

export async function expectProviderLinksOnly(
  page: Page,
  resolayOrigin: string,
  providers: Instance["ssoProviders"],
  timeout: number,
): Promise<string> {
  await expect(page).toHaveURL(`${resolayOrigin}/sign-in`, { timeout });
  const panel = page.getByRole("main");
  for (const { slug } of Object.values(checklistProviders)) {
    if (!providers.some((provider) => provider.slug === slug)) {
      throw new Error(
        `The checklist provider ${slug} is missing from Resolay's enabled providers.`,
      );
    }
  }
  for (const provider of providers) {
    const href = ssoStartPath(provider);
    const link = panel
      .getByRole("link")
      .and(panel.locator(`a[href="${href}"]`));
    await expect(link).toBeVisible({ timeout });
    await expect(link).toHaveText(
      expectedText.continueWith(provider.displayName),
      {
        useInnerText: true,
        timeout,
      },
    );
  }
  const controls = panel.locator(
    'a[href], area[href], button, input, textarea, select, summary, [role="button"], [role="link"], [role="textbox"], [contenteditable]:not([contenteditable="false"])',
  );
  await expect(controls).toHaveCount(providers.length, { timeout });
  return (await controls.allInnerTexts()).join(", ");
}
