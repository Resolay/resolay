import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import {
  createTaskRoute,
  getProjectRoute,
  listActorsRoute,
  meRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { clientOptionsFromEnv, createClient } from "@resolay/sdk";

const ownerHandle = required("PUSH_LATENCY_OWNER");
const projectKey = required("PUSH_LATENCY_PROJECT");
const trials = Number(process.env.PUSH_LATENCY_TRIALS ?? "20");
if (!Number.isInteger(trials) || trials < 1) {
  throw new Error("PUSH_LATENCY_TRIALS is a whole number of trials.");
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function median(sorted: readonly number[]): number {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

const api = createClient(clientOptionsFromEnv(process.env));
const me = await api.request(meRoute);
if (me.kind !== "agent") {
  throw new Error(
    "Run this as an agent: set RESOLAY_CLIENT_ID and RESOLAY_CLIENT_SECRET.",
  );
}
const owner = (await api.requestAll(listActorsRoute)).find(
  (actor) => actor.kind === "human" && actor.handle === ownerHandle,
);
if (owner === undefined) throw new Error(`No person has @${ownerHandle}.`);
const project = await api.request(getProjectRoute, {
  params: { key: projectKey },
});

console.log(
  `${trials} trials. Each delegates a new ${project.key} task from ${me.displayName} to ${owner.displayName}.`,
);
console.log(
  "Each gap runs from the delegation request to your Enter, so it includes your reaction time.",
);
const prompt = createInterface({ input: stdin, output: stdout });
const gaps: number[] = [];
for (let trial = 1; trial <= trials; trial++) {
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Push latency trial ${trial} of ${trials}`,
      assigneeId: me.id,
    },
  });
  const sentAt = performance.now();
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { delegateId: owner.id },
  });
  await prompt.question(
    `Trial ${trial}: ${task.identifier} delegated. Press Enter when the banner shows.`,
  );
  const gap = performance.now() - sentAt;
  gaps.push(gap);
  console.log(`Trial ${trial}: ${seconds(gap)}`);
}
prompt.close();

const sorted = gaps.toSorted((a, b) => a - b);
console.log(`Gaps: ${gaps.map(seconds).join(", ")}`);
console.log(`Max: ${seconds(sorted.at(-1) ?? 0)}`);
console.log(`Median: ${seconds(median(sorted))}`);
