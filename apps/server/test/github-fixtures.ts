import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { GitHubConnection, GitHubManifest } from "@resolay/schema";
import type pg from "pg";
import { expect } from "vitest";
import { database } from "../src/db/client.ts";
import { insertGitHubApp } from "../src/db/github.ts";
import { seal } from "../src/secret-box.ts";
import { type Credentials, secretKey, send, type TestApp } from "./client.ts";
import { type FakeGitHubRequest, startFakeGitHub } from "./fake-github.ts";

export const connectionPath = "/api/v1/admin/github/connection";
export const manifestPath = "/api/v1/admin/github/manifest";
export const keyPath = `${connectionPath}/private-key`;

const clientId = "Iv23liHostedClientId";
const notFound = { status: 404, body: { message: "Not Found" } };

export function rsaKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return { publicKey, pem: pemOf(privateKey) };
}

function pemOf(key: KeyObject): string {
  return key.export({ type: "pkcs1", format: "pem" }).toString();
}

export async function startGitHubWithApp(
  options: { now?: () => number; finish?: (close: () => void) => void } = {},
) {
  const { publicKey, pem } = rsaKeys();
  const github = await startFakeGitHub({
    clientId,
    publicKey,
    now: Date.now,
    ...options,
  });
  const hosted = {
    github,
    appId: 4711,
    slug: "resolay-acme",
    account: { id: 501, login: "Acme" },
    pem,
    clientSecret: "hosted-client-secret-6f1d",
    webhookSecret: "hosted-webhook-secret-93ab",
    codes: new Set(["first-code"]),
    webhooks: [] as Record<string, string>[],
    installations: [
      {
        id: 7,
        account: { id: 501, login: "Acme" },
        suspended_at: null as string | null,
      },
    ],
    repositories: [
      { id: 42, name: "Web", private: true, owner: { login: "Acme" } },
      { id: 43, name: "api", private: false, owner: { login: "Acme" } },
    ],
    requestsTo: (path: string) =>
      github.requests.filter((request) => request.path.startsWith(path)),
  };
  github.answer = ({ method, path, body }: FakeGitHubRequest) => {
    const url = new URL(path, github.url);
    const [, converting, code = "", conversions] = url.pathname.split("/");
    if (converting === "app-manifests" && conversions === "conversions") {
      if (method !== "POST" || !hosted.codes.delete(code)) return notFound;
      return {
        status: 201,
        body: {
          id: hosted.appId,
          slug: hosted.slug,
          client_id: clientId,
          client_secret: hosted.clientSecret,
          webhook_secret: hosted.webhookSecret,
          pem: hosted.pem,
          owner: hosted.account,
        },
      };
    }
    if (url.pathname === "/app") {
      return { status: 200, body: { id: hosted.appId, slug: hosted.slug } };
    }
    if (url.pathname === "/app/hook/config" && method === "PATCH") {
      hosted.webhooks.push(body as Record<string, string>);
      return { status: 200, body: {} };
    }
    if (url.pathname === "/app/installations") {
      return { status: 200, body: hosted.installations };
    }
    if (url.pathname === "/installation/repositories") {
      const size = Number(url.searchParams.get("per_page"));
      const end = Number(url.searchParams.get("page")) * size;
      return {
        status: 200,
        body: {
          total_count: hosted.repositories.length,
          repositories: hosted.repositories.slice(end - size, end),
        },
      };
    }
    return notFound;
  };
  return hosted;
}

export function storeGitHubApp({ pool }: { pool: pg.Pool }, pem: string) {
  return insertGitHubApp(database(pool), {
    appId: 4711,
    clientId,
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
