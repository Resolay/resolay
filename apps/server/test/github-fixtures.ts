import { GitHubConnection, GitHubManifest } from "@resolay/schema";
import type pg from "pg";
import { expect } from "vitest";
import { database } from "../src/db/client.ts";
import { insertGitHubApp } from "../src/db/github.ts";
import { seal } from "../src/secret-box.ts";
import { type Credentials, secretKey, send, type TestApp } from "./client.ts";
import { hostedClientId, type startGitHubWithApp } from "./fake-github-app.ts";

export { rsaKeys, startGitHubWithApp } from "./fake-github-app.ts";

export const connectionPath = "/api/v1/admin/github/connection";
export const manifestPath = "/api/v1/admin/github/manifest";
export const keyPath = `${connectionPath}/private-key`;

export function storeGitHubApp({ pool }: { pool: pg.Pool }, pem: string) {
  return insertGitHubApp(database(pool), {
    appId: 4711,
    clientId: hostedClientId,
    slug: "resolay-acme",
    accountId: 501,
    account: "Acme",
    privateKey: seal(secretKey, pem),
    webhookSecrets: seal(secretKey, "[]"),
  });
}

export type HostedGitHub = Awaited<ReturnType<typeof startGitHubWithApp>>;

export async function manifestFor(
  app: TestApp,
  as: Credentials,
  body: { organization?: string } = {},
) {
  const sent = await send(app, "POST", manifestPath, { as, body });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return GitHubManifest.parse(sent.body);
}

export async function connect(
  app: TestApp,
  as: Credentials,
  code = "first-code",
) {
  const { state } = await manifestFor(app, as);
  return send(app, "POST", connectionPath, { as, body: { code, state } });
}

export async function ageList({ pool }: { pool: pg.Pool }) {
  await pool.query(
    "UPDATE github_app SET listed_at = listed_at - interval '1 minute'",
  );
}

export async function connectionOf(app: TestApp, as: Credentials) {
  const sent = await send(app, "GET", connectionPath, { as });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return GitHubConnection.parse(sent.body);
}
