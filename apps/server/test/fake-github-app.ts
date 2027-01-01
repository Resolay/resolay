import { createHmac, generateKeyPairSync, type KeyObject } from "node:crypto";
import pg from "pg";
import { offersOAuthSignIn } from "../src/config.ts";
import { database } from "../src/db/client.ts";
import { deleteGitHubApp } from "../src/db/github.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import { githubLink } from "../src/github/client.ts";
import { createApp } from "../src/http/app.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import { githubWebhookPath } from "../src/http/routes/github-webhook.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import { type FakeGitHubRequest, startFakeGitHub } from "./fake-github.ts";

const unreachable = { status: 502, body: { message: "Bad Gateway" } };
export const hostedClientId = "Iv23liHostedClientId";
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
    clientId: hostedClientId,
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
          client_id: hostedClientId,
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

export async function startServerWithGitHub({
  databaseUrl,
  secretKey,
  publicUrl,
}: {
  databaseUrl: string;
  secretKey: string;
  publicUrl: URL;
}) {
  const closing: (() => void)[] = [];
  const hosted = await startGitHubWithApp({
    finish: (close) => closing.push(close),
  });
  const { github } = hosted;
  const installations = hosted.installations.splice(0);
  const whenUp = github.answer;
  const server = { down: false };
  github.answer = (request) => (server.down ? unreachable : whenUp(request));
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  const db = database(pool);
  const egressAllow = parseEgressAllow("127.0.0.1");
  const access = {
    db,
    secretKey: parseSecretKey(secretKey) as SecretKey,
    github: githubLink(egressAllow, { apiUrl: github.url }),
    now: () => new Date(),
  };
  const app = createApp({
    pool,
    ...access,
    listRepositories: repositoryLister(access),
    publicUrl,
    trustedProxies: parseTrustedProxies(undefined),
    egressAllow,
    pushEgressAllow: egressAllow,
    webApp: null,
    emailConfigured: false,
    oauthSignIn: offersOAuthSignIn(publicUrl),
    oauthClientRegistration: false,
    planning: "open",
  });
  return Object.assign(server, {
    app,
    hosted,
    install: () => hosted.installations.push(...installations),
    deliver: async () => {
      const body = "{}";
      const { secret = "" } = hosted.webhooks.at(-1) ?? {};
      const signature = createHmac("sha256", secret).update(body).digest("hex");
      const answer = await app.request(githubWebhookPath, {
        method: "POST",
        headers: {
          "x-github-event": "ping",
          "x-hub-signature-256": `sha256=${signature}`,
        },
        body,
      });
      return answer.status;
    },
    ageList: () =>
      pool.query(
        "UPDATE github_app SET listed_at = listed_at - interval '1 minute'",
      ),
    stop: async () => {
      await deleteGitHubApp(db);
      for (const close of closing) close();
      await pool.end();
    },
  });
}

export type ServerWithGitHub = Awaited<
  ReturnType<typeof startServerWithGitHub>
>;
