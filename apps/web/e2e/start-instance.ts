import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverEntry } from "./instance.ts";
import {
  postgresServerIn,
  startInstanceDatabase,
  stoppedIfItFails,
} from "./instance-database.ts";

export function claimPort(wanted: number): Promise<number> {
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
  const server = postgresServerIn(process.env);
  if (server !== undefined) return startInstanceDatabase(server);
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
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

type InstanceOptions = {
  port: number | "any";
  publicUrl: URL;
  setupToken: string;
  extraCaCerts?: string;
};

function startServer(
  databaseUrl: string,
  secretKey: string,
  {
    port,
    publicUrl,
    setupToken,
    extraCaCerts,
  }: InstanceOptions & { port: number },
): {
  process: ChildProcess;
  output: () => string;
} {
  const chunks: string[] = [];
  const server = spawn(process.execPath, [serverEntry, "serve"], {
    env: {
      ...process.env,
      ...(extraCaCerts === undefined
        ? {}
        : { NODE_EXTRA_CA_CERTS: extraCaCerts }),
      DATABASE_URL: databaseUrl,
      RESOLAY_PUBLIC_URL: publicUrl.origin,
      RESOLAY_SETUP_TOKEN: setupToken,
      RESOLAY_EGRESS_ALLOW: "127.0.0.1",
      RESOLAY_TRUSTED_PROXIES: publicUrl.hostname,
      RESOLAY_SECRET_KEY: secretKey,
      RESOLAY_OAUTH_CLIENT_REGISTRATION: "on",
      PORT: String(port),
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

async function waitUntilReady(
  server: ChildProcess,
  output: () => string,
  listenUrl: URL,
) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) break;
    const ready = await fetch(new URL("/readyz", listenUrl)).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `The server at ${listenUrl} never became ready:\n${output()}`,
  );
}

async function stopProcess(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

export type Instance = {
  listenUrl: URL;
  databaseUrl: string;
  secretKey: string;
  stop: () => Promise<void>;
};

export async function startInstance(
  options: InstanceOptions,
): Promise<Instance> {
  const postgres = await startPostgres();
  return stoppedIfItFails(postgres, () => startOn(postgres, options));
}

async function startOn(
  postgres: Awaited<ReturnType<typeof startPostgres>>,
  options: InstanceOptions,
): Promise<Instance> {
  const secretKey = randomBytes(32).toString("base64");
  const attempts = options.port === "any" ? 3 : 1;
  let failure: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = options.port === "any" ? await claimPort(0) : options.port;
    const server = startServer(postgres.url, secretKey, { ...options, port });
    const listenUrl = new URL(`http://127.0.0.1:${port}`);
    try {
      await waitUntilReady(server.process, server.output, listenUrl);
      return {
        listenUrl,
        databaseUrl: postgres.url,
        secretKey,
        stop: async () => {
          await stopProcess(server.process);
          await postgres.stop();
        },
      };
    } catch (error) {
      failure = error;
      await stopProcess(server.process);
    }
  }
  throw failure;
}
