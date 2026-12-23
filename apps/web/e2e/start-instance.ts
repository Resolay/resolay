import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type AddressInfo, createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import {
  type Own,
  owning,
  ownPostgres,
  stopProcess,
  temporaryDirectory,
} from "../../server/test/owned.ts";
import { runDirectory, serverEntry } from "./instance.ts";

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

async function startPostgres(own: Own): Promise<string> {
  const port = await claimPort(0);
  const cluster = new EmbeddedPostgres({
    databaseDir: temporaryDirectory(own, runDirectory(), "postgres-"),
    user: "resolay",
    password: "resolay",
    port,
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
  ownPostgres(own, cluster);
  await cluster.createDatabase("resolay");
  return `postgres://resolay:resolay@127.0.0.1:${port}/resolay`;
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

export type Instance = {
  listenUrl: URL;
  databaseUrl: string;
  secretKey: string;
  stop: () => Promise<void>;
};

async function startOwned(
  own: Own,
  options: InstanceOptions,
): Promise<Omit<Instance, "stop">> {
  const databaseUrl = await startPostgres(own);
  const secretKey = randomBytes(32).toString("base64");
  const attempts = options.port === "any" ? 3 : 1;
  let failure: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = options.port === "any" ? await claimPort(0) : options.port;
    const server = startServer(databaseUrl, secretKey, { ...options, port });
    own("the server process", () => stopProcess(server.process, "SIGTERM"));
    const listenUrl = new URL(`http://127.0.0.1:${port}`);
    try {
      await waitUntilReady(server.process, server.output, listenUrl);
      return { listenUrl, databaseUrl, secretKey };
    } catch (error) {
      failure = error;
      await stopProcess(server.process, "SIGTERM");
    }
  }
  throw failure;
}

export async function startInstance(
  options: InstanceOptions,
): Promise<Instance> {
  const { result, release } = await owning((own) => startOwned(own, options));
  return { ...result, stop: release };
}
