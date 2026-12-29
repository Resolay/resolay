import {
  type BrowserContext,
  expect,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import {
  loginRoute,
  OAuthTokenResponse,
  sessionCookieName,
} from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";
import { forwardedFor, ownAddress, serverUrl } from "./instance.ts";

export function answered(page: Page, method: string, path: RegExp) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === method &&
      path.test(new URL(response.url()).pathname),
  );
}

export function watchReads(
  source: Page | BrowserContext,
  matches: (request: Request) => boolean,
) {
  const pending = new Set<Request>();
  source.on("request", (request) => {
    if (request.method() === "GET" && matches(request)) pending.add(request);
  });
  const done = (request: Request) => {
    pending.delete(request);
  };
  source.on("requestfinished", done);
  source.on("requestfailed", done);
  return {
    next: () =>
      source.waitForEvent(
        "response",
        (response: Response) =>
          response.request().method() === "GET" && matches(response.request()),
      ),
    settled: async (after?: Promise<Response>) => {
      if (after) await (await after).finished();
      await expect.poll(() => pending.size).toBe(0);
    },
  };
}

const changesRequest = /\/api\/v1\/events\?.*changesOnly=true/;

export const changeCheckAnswered = (page: Page) =>
  page.waitForResponse(
    (response) => changesRequest.test(response.url()) && response.ok(),
  );

export const nextChangeCheck = (page: Page) => page.clock.fastForward(5_000);

export function returnToWindow(page: Page) {
  return page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
}

export async function stopFollowingChanges(page: Page) {
  await page.route(changesRequest, (route) => {
    const { searchParams } = new URL(route.request().url());
    const lastSeq = Number(searchParams.get("after"));
    if (lastSeq === Number.MAX_SAFE_INTEGER)
      return route.fulfill({ status: 429 });
    return route.fulfill({ json: { data: [], lastSeq, changed: false } });
  });
  return () => page.unroute(changesRequest);
}

export async function signedInApi(
  credentials: { email: string; password: string; code?: string },
  address: string = ownAddress(),
  baseUrl: URL = serverUrl,
) {
  let session: string | null = null;
  const fetchAsBrowser: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", baseUrl.origin);
    headers.set(forwardedFor, address);
    if (session !== null) headers.set("cookie", session);
    const response = await fetch(input, { ...init, headers });
    const issued = response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(`${sessionCookieName}=`));
    if (issued !== undefined) session = issued.split(";", 1)[0] ?? null;
    return response;
  };
  const api = createClient({
    baseUrl: baseUrl.origin,
    fetch: fetchAsBrowser,
  });
  await api.request(loginRoute, { body: credentials });
  return Object.assign(api, {
    sessionCookie() {
      if (!session) throw new Error("The API client has no session");
      return {
        name: sessionCookieName,
        value: session.slice(sessionCookieName.length + 1),
        url: baseUrl.origin,
        httpOnly: true,
        secure: baseUrl.protocol === "https:",
        sameSite: "Lax" as const,
      };
    },
  });
}

export async function agentApi(
  { clientId, clientSecret }: { clientId: string; clientSecret: string },
  scope = "read tasks:write comments:write",
  base = serverUrl,
): Promise<Client> {
  const fromOneAddress = { [forwardedFor]: ownAddress() };
  const response = await fetch(new URL("/oauth/token", base), {
    method: "POST",
    headers: {
      ...fromOneAddress,
      authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "client_credentials", scope }),
  });
  if (!response.ok) {
    throw new Error(`POST /oauth/token answered ${response.status}`);
  }
  const { access_token } = OAuthTokenResponse.parse(await response.json());
  return createClient({
    baseUrl: base.origin,
    token: access_token,
    headers: fromOneAddress,
  });
}
