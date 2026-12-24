import { randomBytes } from "node:crypto";
import { createInviteRoute, listAuditEntriesRoute } from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { breakGlassLink } from "./break-glass.ts";
import { admin } from "./instance.ts";
import { expect, type Request, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

function tokenOf(link: string): string {
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
  if (token === null) throw new Error("The link carries its token");
  return token;
}

test("an invite and a sign-in link keep their token out of request paths and queries, the Referer, the service worker's caches and the audit log", async ({
  page,
}) => {
  const startedAt = new Date().toISOString();
  const api = await signedInApi(admin);
  const suffix = randomBytes(4).toString("hex");
  const invite = await api.request(createInviteRoute, {
    body: { email: `link-${suffix}@example.test` },
  });
  const signInLink = await breakGlassLink(admin.email);
  const tokens = [tokenOf(invite.url), tokenOf(signInLink)];
  const requests: Request[] = [];
  page.context().on("request", (request) => requests.push(request));
  const myTasks = page.getByRole("heading", { name: "My tasks" });

  await page.goto("/sign-in");
  await expect
    .poll(() => page.evaluate("navigator.serviceWorker.controller !== null"))
    .toBe(true);

  await page.goto(invite.url);
  await page.getByLabel("Your name").fill("Link");
  await page.getByLabel("Handle").fill(`link-${suffix}`);
  await page.getByLabel("Password").fill(randomBytes(12).toString("hex"));
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(myTasks).toBeVisible();

  await page.goto(signInLink);
  await page.getByRole("button", { name: `Sign in as ${admin.email}` }).click();
  await expect(myTasks).toBeVisible();

  const holdsAToken = (text: string) =>
    tokens.some((token) => text.includes(token));
  const sent = requests.map((request) => {
    const { pathname, search } = new URL(request.url());
    return `${request.method()} ${pathname}${search} from ${request.headers().referer ?? ""}`;
  });
  expect(sent.filter(holdsAToken)).toEqual([]);
  const withATokenInTheBody = requests
    .filter((request) => holdsAToken(request.postData() ?? ""))
    .map((request) => `${request.method()} ${new URL(request.url()).pathname}`);
  expect([...new Set(withATokenInTheBody)].sort()).toEqual([
    "POST /api/v1/auth/invite/accept",
    "POST /api/v1/auth/invite/preview",
    "POST /api/v1/auth/sign-in-link",
    "POST /api/v1/auth/sign-in-link/preview",
  ]);

  const saved = await page.evaluate(async (secrets) => {
    const entries: { url: string; holdsAToken: boolean }[] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const { url } of await cache.keys()) {
        const body = (await (await cache.match(url))?.text()) ?? "";
        entries.push({
          url,
          holdsAToken: secrets.some(
            (secret) => url.includes(secret) || body.includes(secret),
          ),
        });
      }
    }
    return entries;
  }, tokens);
  expect(saved.map(({ url }) => new URL(url).pathname)).toContain("/api/v1/me");
  expect(saved.filter((entry) => entry.holdsAToken)).toEqual([]);

  const audit = await api.requestAll(listAuditEntriesRoute, {
    query: { type: "inviteAccept,login,breakGlass", createdAfter: startedAt },
  });
  expect(audit.map(({ type }) => type)).toEqual(
    expect.arrayContaining(["inviteAccept", "login", "breakGlass"]),
  );
  expect(holdsAToken(JSON.stringify(audit))).toBe(false);
});
