import { Server } from "node:http";
import type { Socket } from "node:net";
import { serve as serveHttp } from "@hono/node-server";
import pg from "pg";
import { prepareSetup } from "./auth/setup.ts";
import type { Config } from "./config.ts";
import { database } from "./db/client.ts";
import { migrateUnderLock } from "./db/migrations.ts";
import { connectWithRetry } from "./db/startup-connection.ts";
import {
  emailDelivery,
  emailDigestDelaySeconds,
  prepareEmailAtStart,
} from "./email/digest.ts";
import { startDispatcher } from "./events/dispatcher.ts";
import { parseEgressAllow } from "./events/egress.ts";
import { githubLink } from "./github/client.ts";
import { startReader } from "./github/reader.ts";
import { createApp } from "./http/app.ts";
import { startPruningIdleBuckets } from "./http/rate-limit.ts";
import { repositoryLister } from "./http/routes/github.ts";
import { builtWebAppIndex, loadWebApp } from "./http/web-app.ts";
import { preparePushKeys } from "./push/vapid.ts";

export function setupUrl(publicUrl: URL, token: string): string {
  return new URL(`/setup#token=${token}`, publicUrl).toString();
}

const databaseConnectTimeoutMs = 5_000;

export async function serve(config: Config): Promise<void> {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: databaseConnectTimeoutMs,
  });
  pool.on("error", (error) => {
    process.stderr.write(`database connection: ${String(error)}\n`);
  });
  pool.on("connect", (client) => client.on("error", () => {}));
  await connectWithRetry(pool, config.databaseUrl, config.databaseConnectRetry);
  const db = database(pool);
  if (config.migrateOnStart) await migrateUnderLock(pool);

  const token = await prepareSetup(db, config.setupToken);
  if (token) {
    const shown = config.setupToken
      ? `${new URL("/setup", config.publicUrl)} with the token from RESOLAY_SETUP_TOKEN`
      : setupUrl(config.publicUrl, token);
    process.stdout.write(`Setup: ${shown}\n`);
  }

  const { secretKey, egressAllow, trustedProxies } = config;
  const pushEgressAllow = parseEgressAllow(undefined);
  await preparePushKeys(db, secretKey);

  const webApp = await loadWebApp(builtWebAppIndex());
  if (!webApp) {
    process.stdout.write("Web app not built, serving the API only\n");
  }

  if (config.role !== "api") {
    await prepareEmailAtStart(db, config.email !== null);
  }
  const now = () => new Date();
  const github = githubLink(egressAllow);
  const listRepositories = repositoryLister({ db, secretKey, github, now });
  const { publicUrl } = config;
  const reader = { db, secretKey, github, listRepositories, publicUrl };
  const stopReader = config.role === "api" ? null : startReader(reader);
  const stopDispatcher =
    config.role === "api"
      ? async () => {}
      : await startDispatcher(pool, {
          db,
          publicUrl: config.publicUrl,
          secretKey,
          egressAllow,
          pushEgressAllow,
          email:
            config.email &&
            emailDelivery(config.email, emailDigestDelaySeconds),
          random: Math.random,
        });

  const server =
    config.role === "worker"
      ? null
      : serveHttp({
          fetch: createApp({
            pool,
            db,
            publicUrl: config.publicUrl,
            trustedProxies,
            secretKey,
            egressAllow,
            pushEgressAllow,
            github,
            listRepositories,
            webApp,
            emailConfigured: config.email !== null,
            oauthSignIn: config.oauthSignIn,
            oauthClientRegistration: config.oauthClientRegistration,
            planning: "open",
            now,
          }).fetch,
          port: config.port,
        });
  const awaitingFirstRequest = new Set<Socket>();
  if (server instanceof Server) {
    server.on("connection", (socket) => {
      awaitingFirstRequest.add(socket);
      socket.once("close", () => awaitingFirstRequest.delete(socket));
    });
    server.prependListener("request", (request, response) => {
      awaitingFirstRequest.delete(request.socket);
      if (!server.listening) response.setHeader("connection", "close");
    });
  }
  if (server) process.stdout.write(`Listening on port ${config.port}\n`);
  const stopPruningIdleBuckets = server
    ? startPruningIdleBuckets(db, now)
    : () => {};

  const shutDown = async () => {
    stopPruningIdleBuckets();
    if (server instanceof Server) {
      setTimeout(() => {
        for (const socket of awaitingFirstRequest) socket.destroy();
      }, server.keepAliveTimeout).unref();
    }
    await new Promise((resolve) =>
      server ? server.close(resolve) : resolve(null),
    );
    await stopReader?.();
    await stopDispatcher();
    await pool.end();
  };
  process.once("SIGTERM", () => void shutDown());
  process.once("SIGINT", () => void shutDown());
}
