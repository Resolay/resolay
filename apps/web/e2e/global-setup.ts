import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import {
  databaseUrlVariable,
  secretKeyVariable,
  serverEntry,
  serverUrl,
  setupToken,
  trustedProxy,
} from "./instance.ts";

const webIndex = fileURLToPath(new URL("../dist/index.html", import.meta.url));

function claimPort(wanted: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(wanted, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function startPostgres() {
  const port = await claimPort(0);
  const cluster = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), "resolay-e2e-")),
    user: "resolay",
    password: "resolay",
    port,
    persistent: false,
    initdbFlags: [
      "--encoding=UTF8",
      "--locale=C",
      "--locale-provider=builtin",
      "--builtin-locale=C.UTF-8",
    ],
    onLog: () => {},
  });
  await cluster.initialise();
  await cluster.start();
  await cluster.createDatabase("resolay");
  return {
    url: `postgres://resolay:resolay@127.0.0.1:${port}/resolay`,
    stop: () => cluster.stop(),
  };
}

function startServer(
  databaseUrl: string,
  secretKey: string,
): {
  process: ChildProcess;
  output: () => string;
} {
  const chunks: string[] = [];
  const server = spawn(process.execPath, [serverEntry, "serve"], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      RESOLAY_PUBLIC_URL: serverUrl.origin,
      RESOLAY_SETUP_TOKEN: setupToken,
      RESOLAY_EGRESS_ALLOW: "127.0.0.1",
      RESOLAY_TRUSTED_PROXIES: trustedProxy,
      RESOLAY_SECRET_KEY: secretKey,
      RESOLAY_OAUTH_CLIENT_REGISTRATION: "on",
      PORT: serverUrl.port,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  server.stderr?.on("data", (chunk: Buffer) => {
    chunks.push(chunk.toString());
    process.stderr.write(chunk);
  });
  return { process: server, output: () => chunks.join("") };
}

async function waitUntilReady(server: ChildProcess, output: () => string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) break;
    const ready = await fetch(new URL("/readyz", serverUrl)).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `The server at ${serverUrl} never became ready:\n${output()}`,
  );
}

export default async function globalSetup() {
  for (const built of [serverEntry, webIndex]) {
    if (!existsSync(built)) {
      throw new Error(`${built} is missing. Run pnpm build first.`);
    }
  }
  await claimPort(Number(serverUrl.port)).catch(() => {
    throw new Error(
      `Port ${serverUrl.port} is in use. Stop what listens there, or set RESOLAY_E2E_PORT.`,
    );
  });
  const postgres = await startPostgres();
  const secretKey = randomBytes(32).toString("base64");
  process.env[secretKeyVariable] = secretKey;
  process.env[databaseUrlVariable] = postgres.url;
  const server = startServer(postgres.url, secretKey);
  const stop = async () => {
    await stopProcess(server.process);
    await postgres.stop();
  };
  try {
    await waitUntilReady(server.process, server.output);
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}

async function stopProcess(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}
