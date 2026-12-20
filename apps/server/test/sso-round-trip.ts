import {
  LinkedIdentity,
  page,
  sessionCookieName,
  ssoFlowCookieName,
  User,
} from "@resolay/schema";
import { expect } from "vitest";
import {
  type Credentials,
  publicUrl,
  send,
  session,
  type TestApp,
} from "./client.ts";
import type { Workspace } from "./fixtures.ts";

const IdentityPage = page(LinkedIdentity);

type Cookies = Map<string, string>;

function cookieHeader(cookies: Cookies): string {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

function keepCookies(cookies: Cookies, response: Response): void {
  for (const header of response.headers.getSetCookie()) {
    const [pair = ""] = header.split(";");
    const name = pair.slice(0, pair.indexOf("="));
    const value = pair.slice(pair.indexOf("=") + 1);
    if (value === "" || /Max-Age=0/i.test(header)) cookies.delete(name);
    else cookies.set(name, value);
  }
}

export type RoundTrip = {
  startCookies: string[];
  callbackCookies: string[];
  authorizeUrl: URL;
  callbackUrl: URL;
  status: number;
  location: string | null;
  body: unknown;
  credentials: Credentials | null;
};

function sessionCookie(cookies: Cookies, as: Credentials | undefined): void {
  cookies.delete(sessionCookieName);
  if (as?.kind === "session") cookies.set(sessionCookieName, as.sessionId);
}

async function startFlow(
  app: TestApp,
  cookies: Cookies,
  options: { link?: boolean; slug?: string; startQuery?: string },
): Promise<{ start: Response; authorizeUrl: URL }> {
  const slug = options.slug ?? "corp";
  if (options.link) {
    const start = await app.request(`/api/v1/me/identities/${slug}/link`, {
      method: "POST",
      headers: { cookie: cookieHeader(cookies), origin: publicUrl.origin },
    });
    expect(start.status).toBe(200);
    const { authorizationUrl } = (await start.clone().json()) as {
      authorizationUrl: string;
    };
    return { start, authorizeUrl: new URL(authorizationUrl) };
  }
  const start = await app.request(
    `/api/v1/auth/sso/${slug}/start${options.startQuery ?? ""}`,
    { headers: { cookie: cookieHeader(cookies) } },
  );
  expect(start.status).toBe(302);
  return { start, authorizeUrl: new URL(start.headers.get("location") ?? "") };
}

type RoundTripOptions = {
  browserFetch?: typeof fetch;
  as?: Credentials;
  link?: boolean;
  slug?: string;
  startQuery?: string;
  callbackAs?: Credentials;
  alterCallback?: (callback: URL) => void;
  dropFlowCookie?: boolean;
};

export async function ssoRoundTrip(
  app: TestApp,
  options: RoundTripOptions = {},
): Promise<RoundTrip> {
  return (await authorizedAtProvider(app, options))();
}

async function startedFlow(app: TestApp, options: RoundTripOptions) {
  const cookies: Cookies = new Map();
  sessionCookie(cookies, options.as);
  const { start, authorizeUrl } = await startFlow(app, cookies, options);
  keepCookies(cookies, start);
  const codeAtCallback = async () => {
    const authorized = await (options.browserFetch ?? fetch)(authorizeUrl, {
      redirect: "manual",
    });
    expect(authorized.status).toBe(302);
    return new URL(authorized.headers.get("location") ?? "");
  };
  const finish = (callbackUrl: URL, callbackToken?: string) => () =>
    finishAtCallback(
      app,
      cookies,
      start,
      authorizeUrl,
      callbackUrl,
      callbackToken,
    );
  return { cookies, codeAtCallback, finish };
}

export async function authorizedAtProvider(
  app: TestApp,
  options: RoundTripOptions = {},
): Promise<() => Promise<RoundTrip>> {
  const { cookies, codeAtCallback, finish } = await startedFlow(app, options);
  const callbackUrl = await codeAtCallback();
  options.alterCallback?.(callbackUrl);
  if (options.dropFlowCookie) cookies.delete(ssoFlowCookieName);
  if ("callbackAs" in options) sessionCookie(cookies, options.callbackAs);
  const callbackToken =
    options.callbackAs?.kind === "token"
      ? options.callbackAs.secret
      : undefined;
  return finish(callbackUrl, callbackToken);
}

export async function twoCodesForOneStart(
  app: TestApp,
  options: Pick<RoundTripOptions, "as" | "link" | "browserFetch"> = {},
): Promise<[() => Promise<RoundTrip>, () => Promise<RoundTrip>]> {
  const { codeAtCallback, finish } = await startedFlow(app, options);
  return [finish(await codeAtCallback()), finish(await codeAtCallback())];
}

async function finishAtCallback(
  app: TestApp,
  cookies: Cookies,
  start: Response,
  authorizeUrl: URL,
  callbackUrl: URL,
  callbackToken: string | undefined,
): Promise<RoundTrip> {
  const callback = await app.request(
    `${callbackUrl.pathname}${callbackUrl.search}`,
    {
      headers: {
        cookie: cookieHeader(cookies),
        ...(callbackToken ? { authorization: `Bearer ${callbackToken}` } : {}),
      },
    },
  );
  const sessionId = callback.headers
    .getSetCookie()
    .map((header) => new RegExp(`^${sessionCookieName}=([^;]+)`).exec(header))
    .find((match) => match !== null)?.[1];
  const text = await callback.text();
  return {
    startCookies: start.headers.getSetCookie(),
    callbackCookies: callback.headers.getSetCookie(),
    authorizeUrl,
    callbackUrl,
    status: callback.status,
    location: callback.headers.get("location"),
    body: text ? JSON.parse(text) : null,
    credentials: sessionId ? { kind: "session", sessionId } : null,
  };
}

export async function signedInUser(
  app: TestApp,
  attempt: RoundTrip,
): Promise<User> {
  expect(attempt.status).toBe(302);
  expect(attempt.credentials).not.toBeNull();
  const me = await send(app, "GET", "/api/v1/me", {
    as: attempt.credentials ?? { kind: "anonymous" },
  });
  expect(me.status).toBe(200);
  return User.parse(me.body);
}

export function expectDenied(attempt: RoundTrip, reason: string): void {
  expect(attempt.status).toBe(302);
  expect(attempt.location).toBe(`${publicUrl.origin}/sign-in?denied=${reason}`);
  expect(attempt.credentials).toBeNull();
}

export function expectLinkResult(
  attempt: RoundTrip,
  result: string,
  slug = "corp",
): void {
  expect(attempt.status).toBe(302);
  expect(attempt.location).toBe(
    `${publicUrl.origin}/settings/account/security?link=${slug}&result=${result}`,
  );
  expect(attempt.credentials).toBeNull();
}

export async function identitiesOf(
  workspace: Workspace,
  as: Credentials,
): Promise<LinkedIdentity[]> {
  const sent = await send(workspace.app, "GET", "/api/v1/me/identities", {
    as,
  });
  expect(sent.status).toBe(200);
  return IdentityPage.parse(sent.body).data;
}

export async function passwordSession(
  workspace: Workspace,
  email: string,
  password: string,
): Promise<Credentials> {
  return session(
    await send(workspace.app, "POST", "/api/v1/auth/login", {
      body: { email, password },
    }),
  );
}
