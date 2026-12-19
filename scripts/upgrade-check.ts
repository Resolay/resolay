import {
  createCommentRoute,
  pingChatIntegrationRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { verifyWebhook } from "@resolay/sdk";
import { listenAddress, required } from "./agent-common.ts";
import {
  type CallerName,
  type Credential,
  type Difference,
  differencesFromSeeded,
  type Json,
  messageOf,
  numberAt,
  ok,
  readEventLog,
  readManifest,
  type SignedIn,
  seqsRunFromOneWithoutGap,
  signIn,
  startReceiver,
  textAt,
} from "./upgrade-common.ts";

const baseUrl = required("RESOLAY_URL");
const receiverUrl = new URL(required("UPGRADE_RECEIVER_URL"));
const listen = listenAddress("UPGRADE_RECEIVER_LISTEN", receiverUrl);
const manifest = readManifest(required("UPGRADE_MANIFEST"));
const differencesShown = 10;

const credentialNames: Record<Credential["kind"], string> = {
  password: "password",
  clientCredentials: "client ID and secret",
  personalAccessToken: "personal access token",
};

const failures: string[] = [];

async function step<Result>(
  what: string,
  run: () => Promise<Result>,
): Promise<Result | undefined> {
  try {
    return await run();
  } catch (error) {
    const failure = `${what}: ${messageOf(error)}`;
    failures.push(failure);
    console.log(`FAILED: ${failure}`);
    return undefined;
  }
}

function brief(json: Json | undefined): string {
  if (json === undefined) return "missing";
  const text = JSON.stringify(json);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function described(differences: readonly Difference[]): string {
  const shown = differences
    .slice(0, differencesShown)
    .map(
      ({ path, seeded, current }) =>
        `${path} seeded ${brief(seeded)}, now ${brief(current)}`,
    );
  const more = differences.length - shown.length;
  return [...shown, ...(more > 0 ? [`and ${more} more`] : [])].join("; ");
}

const typeOf = (event: Json) => textAt(event, "type");
const idOf = (event: Json) => textAt(event, "id");

const receiver = await startReceiver(listen);
try {
  const callers = new Map<CallerName, SignedIn>();
  for (const [name, credential] of Object.entries(manifest.callers)) {
    if (!credential) continue;
    await step(`the ${name} signs in`, async () => {
      callers.set(
        name as CallerName,
        await signIn(baseUrl, name as CallerName, credential),
      );
      ok(
        `the ${name} signs in with its seeded ${credentialNames[credential.kind]}`,
      );
    });
  }
  const callerOf = (name: CallerName): SignedIn => {
    const found = callers.get(name);
    if (!found) throw new Error(`the ${name} did not sign in`);
    return found;
  };

  for (const snapshot of manifest.snapshots) {
    const record = `${snapshot.section}: GET ${snapshot.path} as ${snapshot.caller}`;
    await step(record, async () => {
      const current = await callerOf(snapshot.caller).caller.send(
        "GET",
        snapshot.path,
      );
      const differences = differencesFromSeeded(snapshot.body, current);
      if (differences.length > 0) throw new Error(described(differences));
      ok(`${record} reads back as seeded`);
    });
  }

  const { handOff } = manifest;
  let commentId: string | undefined;
  if (handOff) {
    await step("the admin hands a seeded task to the agent", async () => {
      await callerOf("admin").caller.call(updateTaskRoute, {
        params: { ref: handOff.taskId },
        body: {
          delegateId: handOff.agentId,
          handoffNote: "Carry on after the upgrade.",
        },
      });
      ok("the admin hands a seeded task to the agent with a note");
    });
    commentId = await step(
      "the admin comments on the seeded task",
      async () => {
        const comment = await callerOf("admin").caller.call(
          createCommentRoute,
          {
            params: { ref: handOff.taskId },
            body: { body: `@${handOff.agentHandle} the upgrade is done.` },
          },
        );
        ok("the admin comments on the seeded task and mentions the agent");
        return textAt(comment, "id");
      },
    );
    await step("the agent reports progress on the seeded task", async () => {
      await callerOf("agent").caller.call(createCommentRoute, {
        params: { ref: handOff.taskId },
        body: { type: "agent_progress", body: "Picked up after the upgrade." },
      });
      ok("the agent reports progress on the seeded task");
    });
  }

  const lastSeeded = manifest.events.at(-1);
  const lastSeededSeq =
    lastSeeded === undefined ? 0 : numberAt(lastSeeded, "seq");
  const appended =
    (await step("the event log", async () => {
      const admin = callerOf("admin").caller;
      const log = await readEventLog(admin, 0);
      const seqs = log.map((event) => numberAt(event, "seq"));
      if (!seqsRunFromOneWithoutGap(seqs)) {
        const breaksAt = seqs.findIndex((seq, index) => seq !== index + 1);
        throw new Error(
          `position ${breaksAt} holds seq ${seqs[breaksAt]}, not ${breaksAt + 1}`,
        );
      }
      ok(`the admin reads every seq from 1 to ${seqs.length} without a gap`);
      manifest.events.forEach((seeded, index) => {
        const differences = differencesFromSeeded(seeded, log[index]);
        if (differences.length > 0) {
          throw new Error(
            `seeded event seq ${numberAt(seeded, "seq")} (${typeOf(seeded)}) changed: ${described(differences)}`,
          );
        }
      });
      ok(
        `the ${manifest.events.length} seeded events read back unchanged as the first ${manifest.events.length}`,
      );
      const appendedAfterSeed = log.slice(manifest.events.length);
      const after = await readEventLog(admin, lastSeededSeq);
      const ids = (events: Json[]) => events.map(idOf).join(",");
      if (
        appendedAfterSeed.length === 0 ||
        ids(after) !== ids(appendedAfterSeed)
      ) {
        throw new Error(
          `GET /events?after=${lastSeededSeq} returned ${after.length} events; ${appendedAfterSeed.length} follow the seeded ones in the full log`,
        );
      }
      ok(
        `GET /events?after=${lastSeededSeq} returns exactly the ${after.length} events appended after the upgrade`,
      );
      return appendedAfterSeed;
    })) ?? [];

  if (handOff) {
    const delegated = appended.find(
      (event) =>
        typeOf(event) === "task.delegated" &&
        textAt(event, "taskId") === handOff.taskId &&
        textAt(event, "data", "delegate", "current", "id") === handOff.agentId,
    );
    const commented = appended.find(
      (event) =>
        typeOf(event) === "comment.created" &&
        textAt(event, "subject", "id") === commentId,
    );
    for (const webhook of manifest.webhooks) {
      await step(`the ${webhook.section}`, async () => {
        for (const event of [delegated, commented]) {
          if (!event)
            throw new Error("the check's writes made no event to wait for");
          const id = idOf(event);
          const delivery = await receiver.waitFor(
            `${typeOf(event)} ${id} at ${webhook.receiverPath}`,
            () =>
              receiver
                .at(webhook.receiverPath)
                .find((each) => each.headers["webhook-id"] === id),
          );
          try {
            verifyWebhook(delivery.body, delivery.headers, webhook.secret);
          } catch (error) {
            throw new Error(
              `its delivery of ${typeOf(event)} ${id} does not verify with the seeded secret: ${messageOf(error)}`,
            );
          }
        }
        ok(
          `the ${webhook.section} delivers the hand-off and the comment, signed with its seeded secret`,
        );
      });
    }
  }

  for (const chat of manifest.chats) {
    await step(`the chat integration at ${chat.receiverPath}`, async () => {
      await callerOf(chat.manager).caller.call(pingChatIntegrationRoute, {
        params: { id: chat.integrationId },
      });
      await receiver.waitFor(`a chat post at ${chat.receiverPath}`, () =>
        receiver.at(chat.receiverPath).at(0),
      );
      ok(
        `the chat integration at ${chat.receiverPath} posts to its sealed URL after the upgrade`,
      );
    });
  }
} catch (error) {
  failures.push(messageOf(error));
} finally {
  await receiver.close();
}

if (failures.length > 0) {
  console.error(`upgrade check: failed, problems: ${failures.length}`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exitCode = 1;
} else {
  console.log("upgrade check: passed");
}
