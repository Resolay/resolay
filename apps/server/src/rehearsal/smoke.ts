import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  createOutcomeRoute,
  createTaskRoute,
  createTeamRoute,
  getOutcomeRoute,
  getTaskRoute,
  getTeamRoute,
  listOutcomesRoute,
  listTasksRoute,
  readyzRoute,
  signInWithLinkTokenRoute,
  updateOutcomeRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { type Client, createClient } from "@resolay/sdk";
import pg from "pg";

const totalLimitMs = 10 * 60_000;
const readinessLimitMs = 5 * 60_000;
const readinessPollMs = 250;
const databaseLimitMs = 10_000;
const stopLimitMs = 10_000;

const serverProgram = [
  ...process.execArgv,
  fileURLToPath(
    new URL(`../cli/main${extname(import.meta.url)}`, import.meta.url),
  ),
];

type Server = {
  origin: string;
  env: NodeJS.ProcessEnv;
  running: () => boolean;
  stop: () => Promise<void>;
};

let step = "arguments";
let server: Server | undefined;

function check(holds: unknown): asserts holds {
  if (!holds) throw new Error(step);
}

async function checkMarker(databaseUrl: string, run: string): Promise<void> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: databaseLimitMs,
    query_timeout: databaseLimitMs,
  });
  client.on("error", () => {});
  try {
    await client.connect();
    const { rows } = await client.query(
      "SELECT 1 FROM rehearsal.marker WHERE run_id::text = $1",
      [run],
    );
    check(rows.length > 0);
  } finally {
    await client.end();
  }
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

function startServer(port: number): Server {
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    RESOLAY_PUBLIC_URL: origin,
    RESOLAY_SECRET_KEY: randomBytes(32).toString("base64"),
    RESOLAY_ROLE: "api",
    PORT: String(port),
  };
  const child = spawn(process.execPath, [...serverProgram, "serve"], {
    env,
    stdio: "ignore",
  });
  const exited = once(child, "exit").catch(() => {});
  const running = () => child.exitCode === null && child.signalCode === null;
  const stop = async () => {
    child.kill();
    setTimeout(() => child.kill("SIGKILL"), stopLimitMs);
    await exited;
  };
  return { origin, env, running, stop };
}

async function waitUntilReady(
  { origin, running }: Server,
  stopped: AbortSignal,
): Promise<void> {
  const url = `${origin}${readyzRoute.path}`;
  const limit = AbortSignal.timeout(readinessLimitMs);
  const signal = AbortSignal.any([stopped, limit]);
  for (;;) {
    const answer = await fetch(url, { signal }).catch(() => null);
    if (answer?.ok) return;
    check(running());
    await sleep(readinessPollMs, undefined, { signal });
  }
}

async function signIn(
  { origin, env }: Server,
  tag: string,
  mayCreate: boolean,
  signal: AbortSignal,
): Promise<Client> {
  const handle = `rehearsal-${tag}`;
  const email = `${handle}@rehearsal.invalid`;
  const admin = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [...serverProgram, "admin", ...args, "--email", email],
      { env, signal },
    );
  const printed = await admin("break-glass").catch(async (error) => {
    if (!mayCreate) throw error;
    await admin("create", "--handle", handle);
    return admin("break-glass");
  });
  const token = /#token=(\S+)/.exec(printed.stdout)?.[1];
  const answer = await fetch(`${origin}${signInWithLinkTokenRoute.path}`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ token }),
    signal,
  });
  check(answer.ok);
  const cookie = answer.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return createClient({
    baseUrl: origin,
    headers: { origin, cookie },
    fetch: (input, init) => fetch(input, { ...init, signal }),
  });
}

function valuesAt(tag: string, revision: number) {
  const even = revision % 2 === 0;
  const description = `Revision ${revision}`;
  const state = even ? "planned" : "backlog";
  const priority = even ? 2 : 3;
  return {
    project: { name: `Rehearsal project ${tag}`, description, state },
    task: { title: `Rehearsal task ${tag}`, description, priority },
  } as const;
}

async function read(client: Client, tag: string, id: string, ref: string) {
  const project = await client.request(getOutcomeRoute, { params: { id } });
  const task = await client.request(getTaskRoute, { params: { ref } });
  const revision = Number(/^Revision (\d+)$/.exec(task.description)?.[1]);
  const values = valuesAt(tag, revision);
  const expected = { ...values.task, outcomeId: id };
  check(isDeepStrictEqual({ ...project, ...values.project }, project));
  check(isDeepStrictEqual({ ...task, ...expected }, task));
  return revision;
}

const teamKeyOf = (tag: string) => `R${tag.slice(0, 9).toUpperCase()}`;

async function create(client: Client, tag: string) {
  const key = teamKeyOf(tag);
  const name = `Rehearsal ${tag}`;
  const team = await client
    .request(getTeamRoute, { params: { key } })
    .catch(() => client.request(createTeamRoute, { body: { key, name } }));
  const values = valuesAt(tag, 1);
  const project = await client.request(createOutcomeRoute, {
    body: { ...values.project, leadTeamId: team.id },
  });
  const { task } = await client.request(createTaskRoute, {
    body: { ...values.task, projectId: team.id, outcomeId: project.id },
  });
  return { id: project.id, ref: task.id };
}

async function find(client: Client, tag: string) {
  const projects = await client.request(listOutcomesRoute, {
    query: { team: teamKeyOf(tag) },
  });
  const id = projects.data[0]?.id;
  check(id);
  const tasks = await client.request(listTasksRoute, {
    query: { outcome: id, sort: "-createdAt" },
  });
  const ref = tasks.data[0]?.id;
  check(ref);
  return { id, ref };
}

async function rehearse(signal: AbortSignal): Promise<void> {
  const [stage, ...extra] = process.argv.slice(2);
  check((stage === "write" || stage === "carried") && extra.length === 0);
  step = "guard";
  const { DATABASE_URL: databaseUrl, RESOLAY_REHEARSAL_RUN: run } = process.env;
  check(databaseUrl && run);
  await checkMarker(databaseUrl, run);
  const tag = createHash("sha256").update(run).digest("hex").slice(0, 12);
  step = "start";
  const port = await freePort();
  signal.throwIfAborted();
  server = startServer(port);
  await waitUntilReady(server, signal);
  step = "sign-in";
  const client = await signIn(server, tag, stage === "write", signal);
  step = stage;
  const { id, ref } = await (stage === "write" ? create : find)(client, tag);
  const next = (await read(client, tag, id, ref)) + 1;
  const { project, task } = valuesAt(tag, next);
  await client.request(updateOutcomeRoute, { params: { id }, body: project });
  await client.request(updateTaskRoute, { params: { ref }, body: task });
  check((await read(client, tag, id, ref)) === next);
}

const interrupted = new AbortController();
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(name, () => interrupted.abort());
const limit = AbortSignal.timeout(totalLimitMs);
const signal = AbortSignal.any([interrupted.signal, limit]);
const aborted = once(signal, "abort").then(() => signal.throwIfAborted());

let exitCode = 0;
try {
  await Promise.race([rehearse(signal), aborted]);
} catch {
  exitCode = 1;
  process.stderr.write(`rehearsal smoke: ${step} failed\n`);
}
await server?.stop();
process.exit(exitCode);
