import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import {
  acceptInviteWithTokenRoute,
  createAgentRoute,
  createCommentRoute,
  createDependencyRoute,
  createInviteRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  type Event,
  getTaskRoute,
  listOutcomesRoute,
  listStatusesRoute,
  meRoute,
  type StatusType,
  setAgentWebhookRoute,
  setProjectMemberRoute,
  setupRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { type Client, createClient, verifyWebhook } from "@resolay/sdk";
import { listenAddress, required, sessionClient } from "./agent-common.ts";

const baseUrl = required("RESOLAY_URL");
const setupToken = required("RESOLAY_SETUP_TOKEN");
const receiverUrl = new URL(required("AGENT_E2E_RECEIVER_URL"));
const listen = listenAddress("AGENT_E2E_RECEIVER_LISTEN", receiverUrl);
const waitMs = 30_000;

function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`Failed: ${what}`);
  console.log(`ok: ${what}`);
}

type Inbox = { secret: string; events: Event[]; waiters: (() => void)[] };

const deliverySources = new Set<string>();

function startReceiver(inboxes: Map<string, Inbox>) {
  const server = createServer((request, response) => {
    deliverySources.add(request.socket.remoteAddress ?? "unknown");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const name = request.url?.slice(1) ?? "";
      const inbox = inboxes.get(name);
      if (!inbox) {
        response.writeHead(404).end();
        return;
      }
      try {
        const event = verifyWebhook(
          Buffer.concat(chunks).toString("utf8"),
          request.headers as Record<string, string>,
          inbox.secret,
        );
        response.writeHead(204).end();
        if (!inbox.events.some((seen) => seen.id === event.id)) {
          inbox.events.push(event);
          for (const wake of inbox.waiters.splice(0)) wake();
        }
      } catch {
        response.writeHead(400).end();
      }
    });
  });
  server.listen(listen.port, listen.host);
  return server;
}

type Agent = { name: string; id: string; client: Client; inbox: Inbox };

async function nextEvent<Type extends Event["type"]>(
  agent: Agent,
  type: Type,
  about: Task,
): Promise<Extract<Event, { type: Type }>> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const index = agent.inbox.events.findIndex(
      (event) => event.type === type && event.taskId === about.id,
    );
    if (index >= 0) {
      const [event] = agent.inbox.events.splice(index, 1);
      return event as Extract<Event, { type: Type }>;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(`${agent.name} got no ${type} for ${about.identifier}`);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, left);
      agent.inbox.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function noEvent(agent: Agent, type: Event["type"], about: Task): boolean {
  return !agent.inbox.events.some(
    (event) => event.type === type && event.taskId === about.id,
  );
}

const alice = sessionClient(baseUrl);
await alice.request(setupRoute, {
  body: {
    token: setupToken,
    workspaceName: "Acme",
    admin: {
      email: "alice@example.test",
      handle: "alice",
      displayName: "Alice",
      password: "agent end to end password",
    },
  },
});
const project = await alice.request(createProjectRoute, {
  body: { key: "ENG", name: "Engineering" },
});
const statuses = await alice.request(listStatusesRoute, {
  params: { key: "ENG" },
});
const statusOf = (type: StatusType) => {
  const found = statuses.data.find((status) => status.type === type);
  if (!found) throw new Error(`ENG has no ${type} status`);
  return found.id;
};

const invite = await alice.request(createInviteRoute, {
  body: { email: "bob@example.test", role: "member" },
});
const bob = sessionClient(baseUrl);
const bobUser = await bob.request(acceptInviteWithTokenRoute, {
  body: {
    token: new URLSearchParams(new URL(invite.url).hash.slice(1)).get(
      "token",
    ) as string,
    handle: "bob",
    displayName: "Bob",
    password: "bob end to end password",
  },
});
await alice.request(setProjectMemberRoute, {
  params: { key: "ENG", actorId: bobUser.id },
  body: { role: "member" },
});

const inboxes = new Map<string, Inbox>();
const receiver = startReceiver(inboxes);

async function addAgent(name: string): Promise<Agent> {
  const agent = await alice.request(createAgentRoute, {
    body: { handle: name, displayName: name },
  });
  await alice.request(setProjectMemberRoute, {
    params: { key: "ENG", actorId: agent.id },
    body: { role: "member" },
  });
  const client = createClient({
    baseUrl,
    clientId: agent.clientId,
    clientSecret: agent.clientSecret,
  });
  check(
    (await client.request(meRoute)).id === agent.id,
    `${name} calls the API with its client ID and secret`,
  );
  const webhook = await alice.request(setAgentWebhookRoute, {
    params: { id: agent.id },
    body: { url: new URL(name, receiverUrl).href },
  });
  if (!("secret" in webhook)) throw new Error(`${name} got no webhook secret`);
  const inbox: Inbox = { secret: webhook.secret, events: [], waiters: [] };
  inboxes.set(name, inbox);
  return { name, id: agent.id, client, inbox };
}

const planner = await addAgent("planner");
const reviewer = await addAgent("reviewer");
const coder = await addAgent("coder");
const uiAgent = await addAgent("ui-agent");

const handOff = (
  as: Client,
  task: Task,
  delegateId: string | null,
  handoffNote: string,
) =>
  as.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { delegateId, handoffNote },
  });
const close = (as: Client, task: Task) =>
  as.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { statusId: statusOf("completed") },
  });

const me = await alice.request(meRoute);
const outcome = await alice.request(createOutcomeRoute, {
  body: { name: "CSV delivery", leadTeamId: project.id },
});

console.log("Example 1: human to agent A to agent B to human");
const { task: eng42 } = await alice.request(createTaskRoute, {
  body: {
    projectId: project.id,
    title: "Add CSV export",
    description: "Export the task list as CSV.",
    assigneeId: me.id,
  },
});
const found = (
  await planner.client.request(listOutcomesRoute, {
    query: { team: project.key },
  })
).data.find((item) => item.id === outcome.id);
if (!found) throw new Error("Planner cannot find its project");
const linked = await planner.client.request(updateTaskRoute, {
  params: { ref: eng42.identifier },
  body: { outcomeId: found.id },
});
check(
  linked.task.outcomeId === outcome.id,
  "the planner finds its project and links its task",
);
await handOff(
  alice,
  eng42,
  planner.id,
  "Add CSV export, see the spec in the description.",
);
const assigned = await nextEvent(planner, "task.delegated", eng42);
check(
  assigned.data.delegate.current?.id === planner.id &&
    assigned.data.context?.relayTrail.at(-1)?.handoff?.body ===
      "Add CSV export, see the spec in the description." &&
    assigned.data.context.task.description === "Export the task list as CSV.",
  "1. the planner receives task.delegated with the note and the task in its context",
);

const started = await planner.client.request(updateTaskRoute, {
  params: { ref: eng42.identifier },
  body: { statusId: statusOf("started") },
});
const progress = await planner.client.request(createCommentRoute, {
  params: { ref: eng42.identifier },
  body: { type: "agent_progress", body: "Reading the spec." },
});
check(
  started.task.statusId === statusOf("started") &&
    progress.type === "agent_progress" &&
    progress.authorId === planner.id,
  "2. the planner starts the task and posts agent_progress as itself",
);

await handOff(planner.client, eng42, null, "Postgres or SQLite for tests?");
await nextEvent(planner, "task.delegated", eng42);
check(
  (await alice.request(getTaskRoute, { params: { ref: eng42.identifier } }))
    .holderId === me.id,
  "3. the planner hands the question back, and Alice holds the task",
);

await handOff(alice, eng42, planner.id, "Postgres.");
const answered = await nextEvent(planner, "task.delegated", eng42);
check(
  answered.data.handoff?.body === "Postgres.",
  "4. the planner receives the answer as the note of a new task.delegated",
);

await handOff(
  planner.client,
  eng42,
  reviewer.id,
  "Review PR #7 against the acceptance criteria.",
);
const toReview = await nextEvent(reviewer, "task.delegated", eng42);
const stopped = await nextEvent(planner, "task.delegated", eng42);
check(
  toReview.data.delegate.previous?.id === planner.id &&
    stopped.data.delegate.current?.id === reviewer.id,
  "5. the reviewer receives the task, and the planner learns it no longer holds it",
);

await handOff(
  reviewer.client,
  eng42,
  null,
  "Approved. One follow-up filed as ENG-43.",
);
await nextEvent(reviewer, "task.delegated", eng42);
await close(alice, eng42);
const done42 = await alice.request(getTaskRoute, {
  params: { ref: eng42.identifier },
  query: { include: "relay" },
});
const delegates = (done42.relay ?? [])
  .filter((item) => "delegateId" in item.change.changes)
  .map((item) => item.change.changes.delegateId?.to ?? null);
check(
  done42.assigneeId === me.id &&
    done42.holderId === me.id &&
    done42.completedAt !== null &&
    JSON.stringify(delegates) ===
      JSON.stringify([planner.id, null, planner.id, reviewer.id, null]),
  "6, 7. five hand-offs, the assignee never changed, and Alice closes the task",
);

console.log("Example 2: fan-out and fan-in");
const { task: eng50 } = await alice.request(createTaskRoute, {
  body: {
    projectId: project.id,
    title: "Ship CSV export",
    assigneeId: me.id,
    delegateId: planner.id,
    handoffNote: "Plan and ship the export.",
  },
});
await nextEvent(planner, "task.delegated", eng50);
const child = async (
  title: string,
  delegateId: string | undefined,
): Promise<Task> =>
  (
    await planner.client.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title,
        parentId: eng50.id,
        assigneeId: planner.id,
        ...(delegateId && {
          delegateId,
          handoffNote: "Close the task when done.",
        }),
      },
    })
  ).task;
const eng51 = await child("Export API", coder.id);
const eng52 = await child("Export button", uiAgent.id);
const eng53 = await child("Document the export", bobUser.id);
const eng54 = await child("Integration test", undefined);
check(
  [eng51, eng52, eng53, eng54].every(
    (task) => task.parentId === eng50.id && task.assigneeId === planner.id,
  ),
  "1. the planner creates four sub-tasks it owns",
);
for (const blocker of [eng51, eng52]) {
  await planner.client.request(createDependencyRoute, {
    params: { ref: eng54.identifier },
    body: { blockerId: blocker.identifier },
  });
}
check(
  (await alice.request(getTaskRoute, { params: { ref: eng54.identifier } }))
    .isBlocked,
  "2. ENG-51 and ENG-52 block ENG-54",
);

const toCoder = await nextEvent(coder, "task.delegated", eng51);
const toUi = await nextEvent(uiAgent, "task.delegated", eng52);
check(
  [toCoder, toUi].every(
    (event) =>
      event.data.delegate.previous === null &&
      event.data.handoff?.body === "Close the task when done.",
  ),
  "3. each delegate receives its sub-task, with the note, from the create call",
);

await close(coder.client, eng51);
check(
  noEvent(planner, "task.unblocked", eng54),
  "4. closing ENG-51 alone does not unblock ENG-54",
);
await close(uiAgent.client, eng52);
const unblocked = await nextEvent(planner, "task.unblocked", eng54);
check(
  unblocked.data.blockers.length === 2 &&
    noEvent(planner, "task.unblocked", eng54),
  "5. task.unblocked reaches the planner once, after the last blocker closes",
);

await close(planner.client, eng54);
await close(bob, eng53);
const resolved = await nextEvent(planner, "task.children_resolved", eng50);
check(
  resolved.data.children.length === 4,
  "6. task.children_resolved reaches the planner when the last child closes",
);

await handOff(
  planner.client,
  eng50,
  null,
  "Shipped: API, button, docs, and a test.",
);
check(
  (await alice.request(getTaskRoute, { params: { ref: eng50.identifier } }))
    .holderId === me.id,
  "7. the planner hands the summary back, and Alice holds ENG-50",
);

receiver.close();
const serverHost = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
const serverAddresses = await lookup(serverHost, { all: true });
console.log(`delivery source addresses: ${[...deliverySources].join(", ")}`);
console.log(
  `${serverHost} resolves to: ${serverAddresses.map((each) => each.address).join(", ")}`,
);
console.log("agent end to end: passed");
