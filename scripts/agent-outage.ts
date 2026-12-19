import { writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  type Event,
  listEventsRoute,
  listStatusesRoute,
  meRoute,
  replayWebhookRoute,
  setAgentWebhookRoute,
  setProjectMemberRoute,
  setupRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { type Client, createClient, verifyWebhook } from "@resolay/sdk";
import { listenAddress, required, sessionClient } from "./agent-common.ts";

function seconds(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!(parsed > 0)) {
    throw new Error(
      `Set ${name} to a number of seconds above 0, not ${value}.`,
    );
  }
  return parsed;
}

const baseUrl = required("RESOLAY_URL");
const setupToken = required("RESOLAY_SETUP_TOKEN");
const receiverUrl = new URL(required("AGENT_OUTAGE_RECEIVER_URL"));
const listen = listenAddress("AGENT_OUTAGE_RECEIVER_LISTEN", receiverUrl);
const recordPath = required("AGENT_OUTAGE_RECORD");
const outageSeconds = seconds("AGENT_OUTAGE_SECONDS", 3600);
const activitySeconds = seconds("AGENT_OUTAGE_ACTIVITY_SECONDS", 30);
const retryWaitSeconds = seconds("AGENT_OUTAGE_RETRY_WAIT_SECONDS", 2700);
const serverVersion = process.env.AGENT_OUTAGE_SERVER_VERSION || null;
const baselineWaitMs = 60_000;
const markerWaitMs = 120_000;
const feedPageSize = 500;

type Phase = "before" | "outage" | "marker";
type ActionKind = "delegate" | "comment" | "start";
type TaskRef = { taskId: string; identifier: string };
type ProducedAction = TaskRef & { kind: ActionKind; phase: Phase; at: number };

type Delivery = {
  webhookId: string;
  seq: number;
  prevSeq: number | null;
  attempt: number;
  receivedAt: number;
  event: Event;
};

type Run = {
  startedAt: number;
  stoppedAt: number | null;
  restartedAt: number | null;
  replay: { at: number; fromSeq: number; queued: number } | null;
  baselineSeq: number | null;
  actions: ProducedAction[];
  feed: Event[];
  deliveries: Map<string, Delivery>;
  duplicates: number;
  rejections: string[];
  errors: string[];
};

type ArrivedBy = "live" | "retry" | "replay";
type ChainLink = {
  seq: number;
  prevSeq: number | null;
  attempt: number;
  type: Event["type"];
  receivedAt: string;
  arrivedBy: ArrivedBy;
};

type OutageRecord = {
  passed: boolean;
  problems: string[];
  serverVersion: string | null;
  startedAt: string;
  receiverStoppedAt: string | null;
  receiverRestartedAt: string | null;
  replayAt: string | null;
  finishedAt: string;
  outage: { requestedSeconds: number; measuredSeconds: number | null };
  activityIntervalSeconds: number;
  retryWaitSeconds: number;
  counts: {
    produced: Record<Phase, number>;
    expected: number;
    delivered: number;
    duplicates: number;
    rejected: number;
  };
  baselineSeq: number | null;
  markerSeq: number | null;
  arrivals: { retry: number; replay: number };
  attemptHistogram: Record<string, number>;
  replay: { fromSeq: number; queued: number } | null;
  actions: {
    kind: ActionKind;
    phase: Phase;
    identifier: string;
    at: string;
    seq: number | null;
  }[];
  chain: ChainLink[];
};

type Receiver = { start(): Promise<void>; stop(): Promise<void> };

type Workspace = {
  admin: Client;
  agent: Client;
  webhookId: string;
  secret: string;
  perform: Record<
    ActionKind,
    (number: number, last: TaskRef | undefined) => Promise<TaskRef>
  >;
};

const followedBy: Record<ActionKind, ActionKind> = {
  delegate: "comment",
  comment: "start",
  start: "delegate",
};
const actionsBefore = 3;

const producedBy: Record<ActionKind, (event: Event) => boolean> = {
  delegate: (event) => event.type === "task.delegated",
  comment: (event) => event.type === "comment.created",
  start: (event) =>
    event.type === "task.updated" && "statusId" in event.data.previous,
};

function eventOf(
  action: ProducedAction,
  feed: readonly Event[],
): Event | undefined {
  return feed.find(
    (event) => event.taskId === action.taskId && producedBy[action.kind](event),
  );
}

function seqsOf(
  actions: readonly ProducedAction[],
  feed: readonly Event[],
): number[] {
  return actions.flatMap((action) => eventOf(action, feed)?.seq ?? []);
}

const iso = (ms: number) => new Date(ms).toISOString();
const messageOf = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  return error.cause === undefined
    ? error.message
    : `${error.message}: ${messageOf(error.cause)}`;
};

function parseDelivery(
  body: string,
  headers: IncomingHttpHeaders,
  secret: string,
): Delivery {
  const event = verifyWebhook(body, headers as Record<string, string>, secret);
  const seq = Number(headers["resolay-event-seq"]);
  if (seq !== event.seq) {
    throw new Error(
      `resolay-event-seq ${headers["resolay-event-seq"]} differs from the event's seq ${event.seq}.`,
    );
  }
  const attempt = Number(headers["resolay-delivery-attempt"]);
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(
      `Seq ${seq} has resolay-delivery-attempt ${headers["resolay-delivery-attempt"]}.`,
    );
  }
  const prevSeq = headers["resolay-prev-seq"];
  return {
    webhookId: String(headers["webhook-id"]),
    seq,
    prevSeq: prevSeq === undefined ? null : Number(prevSeq),
    attempt,
    receivedAt: Date.now(),
    event,
  };
}

function receiverFor(run: Run, secret: string): Receiver {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let delivery: Delivery;
      try {
        delivery = parseDelivery(
          Buffer.concat(chunks).toString("utf8"),
          request.headers,
          secret,
        );
      } catch (error) {
        run.rejections.push(messageOf(error));
        response.writeHead(400).end();
        return;
      }
      response.writeHead(204).end();
      if (run.deliveries.has(delivery.webhookId)) run.duplicates += 1;
      else run.deliveries.set(delivery.webhookId, delivery);
    });
  });
  return {
    start: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(listen.port, listen.host, () => {
          server.off("error", reject);
          resolve();
        });
      }),
    stop: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

async function readFeed(agent: Client): Promise<Event[]> {
  const events: Event[] = [];
  for (let after = 0; ; ) {
    const page = await agent.request(listEventsRoute, {
      query: { after, limit: feedPageSize },
    });
    events.push(...page.data);
    if (page.data.length < feedPageSize) return events;
    after = page.lastSeq;
  }
}

function deliveredSeqs(run: Run): Set<number> {
  return new Set([...run.deliveries.values()].map((each) => each.seq));
}

async function waitForDelivery(
  run: Run,
  seqs: readonly number[],
  ms: number,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    const delivered = deliveredSeqs(run);
    if (seqs.every((seq) => delivered.has(seq))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(1000, deadline - Date.now()));
  }
}

async function setUp(): Promise<Workspace> {
  const admin = sessionClient(baseUrl);
  await admin.request(setupRoute, {
    body: {
      token: setupToken,
      workspaceName: "Acme",
      admin: {
        email: "admin@example.test",
        handle: "admin",
        displayName: "Admin",
        password: "agent outage test password",
      },
    },
  });
  const me = await admin.request(meRoute);
  const project = await admin.request(createProjectRoute, {
    body: { key: "OUT", name: "Outage" },
  });
  const statuses = await admin.request(listStatusesRoute, {
    params: { key: "OUT" },
  });
  const started = statuses.data.find((status) => status.type === "started");
  if (!started) throw new Error("The project has no started status.");
  const created = await admin.request(createAgentRoute, {
    body: { handle: "outage-agent", displayName: "Outage agent" },
  });
  await admin.request(setProjectMemberRoute, {
    params: { key: "OUT", actorId: created.id },
    body: { role: "member" },
  });
  const agent = createClient({
    baseUrl,
    clientId: created.clientId,
    clientSecret: created.clientSecret,
  });
  if ((await agent.request(meRoute)).id !== created.id) {
    throw new Error(
      "The agent's client ID and secret sign in as another actor.",
    );
  }
  const webhook = await admin.request(setAgentWebhookRoute, {
    params: { id: created.id },
    body: { url: receiverUrl.href },
  });
  if (!("secret" in webhook)) {
    throw new Error("The webhook came without a secret.");
  }
  const held = (last: TaskRef | undefined) => {
    if (!last) throw new Error("The rotation must start with a delegation.");
    return last;
  };
  return {
    admin,
    agent,
    webhookId: webhook.id,
    secret: webhook.secret,
    perform: {
      delegate: async (number) => {
        const { task } = await admin.request(createTaskRoute, {
          body: {
            projectId: project.id,
            title: `Outage check ${number}`,
            assigneeId: me.id,
            delegateId: created.id,
          },
        });
        return { taskId: task.id, identifier: task.identifier };
      },
      comment: async (number, last) => {
        const task = held(last);
        await admin.request(createCommentRoute, {
          params: { ref: task.identifier },
          body: { body: `Comment ${number}.` },
        });
        return task;
      },
      start: async (_, last) => {
        const task = held(last);
        await admin.request(updateTaskRoute, {
          params: { ref: task.identifier },
          body: { statusId: started.id },
        });
        return task;
      },
    },
  };
}

async function exercise(run: Run, workspace: Workspace, receiver: Receiver) {
  const act = async (phase: Phase, kind: ActionKind) => {
    const number = run.actions.length + 1;
    const task = await workspace.perform[kind](number, run.actions.at(-1));
    run.actions.push({ ...task, kind, phase, at: Date.now() });
  };
  const nextKind = (): ActionKind => {
    const last = run.actions.at(-1);
    return last ? followedBy[last.kind] : "delegate";
  };

  while (run.actions.length < actionsBefore) await act("before", nextKind());
  run.feed = await readFeed(workspace.agent);
  const beforeSeqs = seqsOf(run.actions, run.feed);
  if (
    beforeSeqs.length < run.actions.length ||
    !(await waitForDelivery(run, beforeSeqs, baselineWaitMs))
  ) {
    throw new Error(
      `The first ${run.actions.length} events did not reach the receiver within ${baselineWaitMs / 1000} s, so the receiver was never stopped.`,
    );
  }
  run.baselineSeq = Math.max(...deliveredSeqs(run));

  await receiver.stop();
  run.stoppedAt = Date.now();
  const outageEndsAt = run.stoppedAt + outageSeconds * 1000;
  for (
    let next = run.stoppedAt;
    next < outageEndsAt;
    next += activitySeconds * 1000
  ) {
    await sleep(Math.max(0, next - Date.now()));
    await act("outage", nextKind());
  }
  await sleep(Math.max(0, outageEndsAt - Date.now()));
  await receiver.start();
  run.restartedAt = Date.now();

  run.feed = await readFeed(workspace.agent);
  const outageSeqs = seqsOf(
    run.actions.filter((action) => action.phase === "outage"),
    run.feed,
  );
  await waitForDelivery(run, outageSeqs, retryWaitSeconds * 1000);
  const delivered = deliveredSeqs(run);
  const missing = outageSeqs.filter((seq) => !delivered.has(seq));
  if (missing.length > 0) {
    const at = Date.now();
    const fromSeq = Math.min(...missing);
    const { queued } = await workspace.admin.request(replayWebhookRoute, {
      params: { id: workspace.webhookId },
      body: { fromSeq },
    });
    run.replay = { at, fromSeq, queued };
  }

  await act("marker", "delegate");
  run.feed = await readFeed(workspace.agent);
  await waitForDelivery(run, seqsOf(run.actions, run.feed), markerWaitMs);
}

function recordOf(run: Run, finishedAt: number): OutageRecord {
  const problems = [...run.errors];
  const feedBySeq = new Map(run.feed.map((event) => [event.seq, event]));
  const firstCopies = [...run.deliveries.values()].sort(
    (a, b) => a.seq - b.seq,
  );
  const bySeq = new Map(firstCopies.map((each) => [each.seq, each]));
  const mapped = run.actions.map((action) => ({
    action,
    event: eventOf(action, run.feed),
  }));
  const phaseBySeq = new Map(
    mapped.flatMap(({ action, event }) =>
      event ? [[event.seq, action.phase] as const] : [],
    ),
  );
  const arrivedBy = (delivery: Delivery): ArrivedBy => {
    if (phaseBySeq.get(delivery.seq) !== "outage") return "live";
    return run.replay && delivery.receivedAt >= run.replay.at
      ? "replay"
      : "retry";
  };

  const measuredSeconds =
    run.stoppedAt === null || run.restartedAt === null
      ? null
      : (run.restartedAt - run.stoppedAt) / 1000;
  if (measuredSeconds === null) {
    problems.push("The receiver was never stopped and started again.");
  } else if (measuredSeconds < outageSeconds) {
    problems.push(
      `The receiver was stopped for ${measuredSeconds} s, less than the requested ${outageSeconds} s.`,
    );
  }
  const { stoppedAt, restartedAt } = run;
  if (stoppedAt !== null) {
    const duringOutage = firstCopies.filter(
      (each) =>
        each.receivedAt >= stoppedAt &&
        (restartedAt === null || each.receivedAt < restartedAt),
    );
    if (duringOutage.length > 0) {
      problems.push(
        `${duringOutage.length} deliveries arrived while the receiver was stopped.`,
      );
    }
  }
  for (const reason of run.rejections) {
    problems.push(`The receiver rejected a delivery: ${reason}`);
  }
  for (const { action, event } of mapped) {
    const what = `The ${action.kind} action on ${action.identifier} (${action.phase})`;
    if (!event) problems.push(`${what} has no event in the agent's feed.`);
    else if (!bySeq.has(event.seq)) {
      problems.push(`${what} made event ${event.seq}, which never arrived.`);
    }
  }
  if (firstCopies.length === 0) problems.push("No delivery arrived.");
  let previousSeq = 0;
  for (const delivery of firstCopies) {
    if (delivery.prevSeq === null) {
      problems.push(`Seq ${delivery.seq} came without resolay-prev-seq.`);
    } else if (delivery.prevSeq !== previousSeq) {
      problems.push(
        `Seq ${delivery.seq} has resolay-prev-seq ${delivery.prevSeq}, but the delivery before it is ${previousSeq}.`,
      );
    }
    previousSeq = delivery.seq;
    const listed = feedBySeq.get(delivery.seq);
    if (!listed) {
      problems.push(`Seq ${delivery.seq} arrived but is not in the feed.`);
    } else if (listed.id !== delivery.event.id) {
      problems.push(
        `Seq ${delivery.seq} arrived as event ${delivery.event.id}, but the feed has ${listed.id}.`,
      );
    }
  }

  const outageArrivals = mapped.flatMap(({ action, event }) => {
    const delivery = event && bySeq.get(event.seq);
    return action.phase === "outage" && delivery ? [delivery] : [];
  });
  const attemptHistogram: Record<string, number> = {};
  for (const { attempt } of outageArrivals) {
    attemptHistogram[attempt] = (attemptHistogram[attempt] ?? 0) + 1;
  }
  const produced = (phase: Phase) =>
    run.actions.filter((action) => action.phase === phase).length;
  const marker = mapped.find(({ action }) => action.phase === "marker");
  return {
    passed: problems.length === 0,
    problems,
    serverVersion,
    startedAt: iso(run.startedAt),
    receiverStoppedAt: stoppedAt === null ? null : iso(stoppedAt),
    receiverRestartedAt: restartedAt === null ? null : iso(restartedAt),
    replayAt: run.replay ? iso(run.replay.at) : null,
    finishedAt: iso(finishedAt),
    outage: { requestedSeconds: outageSeconds, measuredSeconds },
    activityIntervalSeconds: activitySeconds,
    retryWaitSeconds,
    counts: {
      produced: {
        before: produced("before"),
        outage: produced("outage"),
        marker: produced("marker"),
      },
      expected: mapped.filter(({ event }) => event).length,
      delivered: firstCopies.length,
      duplicates: run.duplicates,
      rejected: run.rejections.length,
    },
    baselineSeq: run.baselineSeq,
    markerSeq: marker?.event?.seq ?? null,
    arrivals: {
      retry: outageArrivals.filter((each) => arrivedBy(each) === "retry")
        .length,
      replay: outageArrivals.filter((each) => arrivedBy(each) === "replay")
        .length,
    },
    attemptHistogram,
    replay: run.replay && {
      fromSeq: run.replay.fromSeq,
      queued: run.replay.queued,
    },
    actions: mapped.map(({ action, event }) => ({
      kind: action.kind,
      phase: action.phase,
      identifier: action.identifier,
      at: iso(action.at),
      seq: event?.seq ?? null,
    })),
    chain: firstCopies.map((delivery) => ({
      seq: delivery.seq,
      prevSeq: delivery.prevSeq,
      attempt: delivery.attempt,
      type: delivery.event.type,
      receivedAt: iso(delivery.receivedAt),
      arrivedBy: arrivedBy(delivery),
    })),
  };
}

function summary(record: OutageRecord): string {
  const { counts, outage, arrivals, replay, chain } = record;
  const attempts = Object.entries(record.attemptHistogram)
    .map(([attempt, count]) => `attempt ${attempt}: ${count}`)
    .join(", ");
  return [
    `Agent outage test ${record.passed ? "passed" : "failed"}.`,
    `Receiver stopped at ${record.receiverStoppedAt ?? "no time"} for ${outage.measuredSeconds ?? 0} s, ${outage.requestedSeconds} s requested.`,
    `Actions: ${counts.produced.before} before, ${counts.produced.outage} during, ${counts.produced.marker} marker. Events: ${counts.expected} expected, ${counts.delivered} delivered, ${counts.duplicates} duplicate copies, ${counts.rejected} rejected.`,
    `Outage events: ${arrivals.retry} by retry, ${arrivals.replay} by replay. ${replay ? `One replay from seq ${replay.fromSeq} queued ${replay.queued}.` : "No replay."}`,
    `First arrivals of outage events by attempt: ${attempts || "none"}.`,
    `Chain: ${chain.length} deliveries from seq ${chain[0]?.seq ?? "none"} to seq ${chain.at(-1)?.seq ?? "none"}, marker seq ${record.markerSeq ?? "none"}.`,
    ...record.problems.map((problem) => `Problem: ${problem}`),
    `Record: ${recordPath}`,
  ].join("\n");
}

const run: Run = {
  startedAt: Date.now(),
  stoppedAt: null,
  restartedAt: null,
  replay: null,
  baselineSeq: null,
  actions: [],
  feed: [],
  deliveries: new Map(),
  duplicates: 0,
  rejections: [],
  errors: [],
};
let receiver: Receiver | undefined;
try {
  const workspace = await setUp();
  receiver = receiverFor(run, workspace.secret);
  await receiver.start();
  await exercise(run, workspace, receiver);
} catch (error) {
  run.errors.push(messageOf(error));
}
await receiver?.stop().catch(() => undefined);
const record = recordOf(run, Date.now());
writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
console.log(summary(record));
process.exitCode = record.passed ? 0 : 1;
