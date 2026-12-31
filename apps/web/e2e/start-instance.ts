import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { delayAnswers } from "./delay-answers.ts";
import { serverEntry, serverUrl } from "./instance.ts";

const pushStandIn = new URL("push-stand-in.ts", import.meta.url).href;
const shardSlots = 128;
const workerSlots = 16;
const portsPerWorker = 8;
let nextPortSlot = 0;

function fixturePort(): number {
  const [firstEphemeral = 49152, lastEphemeral = 65535] =
    process.platform === "linux"
      ? readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")
          .trim()
          .split(/\s+/)
          .map(Number)
      : [];
  const size = shardSlots * workerSlots * portsPerWorker;
  const below = Math.min(10_000, firstEphemeral - size);
  const start = below >= 1024 ? below : lastEphemeral + 1;
  const shard = Number(serverUrl.port) % shardSlots;
  const worker = Number(process.env.TEST_PARALLEL_INDEX ?? -1) + 1;
  if (start + size > 65_536 || worker >= workerSlots)
    throw new Error("No fixture port range for this shard and worker.");
  return (
    start +
    (shard * workerSlots + worker) * portsPerWorker +
    (nextPortSlot++ % portsPerWorker)
  );
}

export function claimPort(wanted: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(wanted || fixturePort(), "127.0.0.1", () => {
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
    postgresFlags: [
      "-c",
      "unix_socket_directories=",
      "-c",
      "dynamic_shared_memory_type=mmap",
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
  const server = spawn(
    process.execPath,
    ["--import", pushStandIn, serverEntry, "serve"],
    {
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
    },
  );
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
  stop: (afterServerStops?: () => Promise<void>) => Promise<void>;
};

export async function startInstance(
  options: InstanceOptions,
): Promise<Instance> {
  const port = options.port === "any" ? await claimPort(0) : options.port;
  const postgres = await startPostgres();
  const secretKey = randomBytes(32).toString("base64");
  const seed = process.env.E2E_DELAY_SEED;
  const target = seed ? await claimPort(0) : port;
  const proxy = seed ? delayAnswers(target, seed) : undefined;
  const server = startServer(postgres.url, secretKey, {
    ...options,
    port: target,
  });
  const stop: Instance["stop"] = async (afterServerStops) => {
    proxy?.close();
    await stopProcess(server.process);
    try {
      await afterServerStops?.();
    } finally {
      await postgres.stop();
    }
  };
  const listenUrl = new URL(`http://127.0.0.1:${port}`);
  try {
    if (proxy) await once(proxy.listen(port, "127.0.0.1"), "listening");
    await waitUntilReady(server.process, server.output, listenUrl);
    return {
      listenUrl,
      databaseUrl: postgres.url,
      secretKey,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
