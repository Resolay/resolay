import { generateKeyPairSync } from "node:crypto";
import pg from "pg";
import { offersOAuthSignIn } from "../src/config.ts";
import { database } from "../src/db/client.ts";
import { deleteGitHubApp } from "../src/db/github.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import { githubLink } from "../src/github/client.ts";
import { createApp } from "../src/http/app.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";
import { type FakeGitHubRequest, startFakeGitHub } from "./fake-github.ts";

const clientId = "Iv23liHostedClientId";
const notFound = { status: 404, body: { message: "Not Found" } };
const unreachable = { status: 502, body: { message: "Bad Gateway" } };

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  return { publicKey, pem };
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
  const first = keyPair();
  const github = await startFakeGitHub({
    clientId,
    publicKey: first.publicKey,
    now: Date.now,
    finish: (close) => closing.push(close),
  });
  const account = { id: 501, login: "Acme" };
  const hosted = {
    appId: 4711,
    slug: "resolay-acme",
    account,
    unusedCodes: new Set<string>(),
    installed: false,
    down: false,
    repositories: [
      { id: 42, name: "Web", private: true, owner: { login: "Acme" } },
      { id: 43, name: "api", private: false, owner: { login: "Acme" } },
    ],
    generateKey: () => {
      const { publicKey, pem } = keyPair();
      github.keys = [publicKey];
      return pem;
    },
    foreignKey: () => keyPair().pem,
  };
  github.answer = ({ method, path }: FakeGitHubRequest) => {
    const url = new URL(path, github.url);
    const [, converting, code = "", conversions] = url.pathname.split("/");
    if (hosted.down) return unreachable;
    if (converting === "app-manifests" && conversions === "conversions") {
      if (method !== "POST" || !hosted.unusedCodes.delete(code)) {
        return notFound;
      }
      return {
        status: 201,
        body: {
          id: hosted.appId,
          slug: hosted.slug,
          client_id: clientId,
          client_secret: "hosted-client-secret-6f1d",
          webhook_secret: "hosted-webhook-secret-93ab",
          pem: first.pem,
          owner: account,
        },
      };
    }
    if (url.pathname === "/app") {
      return { status: 200, body: { id: hosted.appId, slug: hosted.slug } };
    }
    if (url.pathname === "/app/installations") {
      const installation = { id: 7, account, suspended_at: null };
      return { status: 200, body: hosted.installed ? [installation] : [] };
    }
    if (url.pathname === "/installation/repositories") {
      const size = Number(url.searchParams.get("per_page"));
      const end = Number(url.searchParams.get("page")) * size;
      return {
        status: 200,
        body: { repositories: hosted.repositories.slice(end - size, end) },
      };
    }
    return notFound;
  };
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  const db = database(pool);
  const egressAllow = parseEgressAllow("127.0.0.1");
  const app = createApp({
    pool,
    db,
    publicUrl,
    trustedProxies: parseTrustedProxies(undefined),
    secretKey: parseSecretKey(secretKey) as SecretKey,
    egressAllow,
    github: githubLink(egressAllow, { apiUrl: github.url }),
    webApp: null,
    emailConfigured: false,
    oauthSignIn: offersOAuthSignIn(publicUrl),
    oauthClientRegistration: false,
    now: () => new Date(),
  });
  return {
    app,
    hosted,
    ageList: () =>
      pool.query(
        "UPDATE github_app SET listed_at = listed_at - interval '1 minute'",
      ),
    stop: async () => {
      await deleteGitHubApp(db);
      for (const close of closing) close();
      await pool.end();
    },
  };
}

export type ServerWithGitHub = Awaited<
  ReturnType<typeof startServerWithGitHub>
>;
