import {
  createCommentRoute,
  createTaskRoute,
  getInviteRoute,
  getTaskRoute,
  listCommentsRoute,
  listDeliveriesRoute,
  listIdentitiesRoute,
  meRoute,
  pingChatIntegrationRoute,
  unlinkIdentityRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { verifyWebhook } from "@resolay/sdk";
import { listenAddress, required } from "./agent-common.ts";
import {
  at,
  type CallerName,
  type Credential,
  type Difference,
  deliveredEventDifferences,
  differencesFromSeeded,
  headerCaller,
  itemsAt,
  type Json,
  manifestGaps,
  messageOf,
  numberAt,
  ok,
  pingChat,
  readBackProblems,
  readEventLog,
  readManifest,
  type SignedIn,
  seqsRunFromOneWithoutGap,
  sessionCaller,
  signIn,
  startPointFromEnvironment,
  startReceiver,
  textAt,
  valueAt,
  type WrittenComment,
} from "./upgrade-common.ts";

const baseUrl = required("RESOLAY_URL");
const receiverUrl = new URL(required("UPGRADE_RECEIVER_URL"));
const listen = listenAddress("UPGRADE_RECEIVER_LISTEN", receiverUrl);
const manifest = readManifest(required("UPGRADE_MANIFEST"));
const gaps = manifestGaps(manifest, startPointFromEnvironment());
if (gaps.length > 0) {
  console.error(
    `upgrade check: refused, the manifest lacks ${gaps.join("; ")}`,
  );
  process.exit(1);
}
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
  for (const [name, held] of Object.entries(manifest.signedIn)) {
    const what = `the ${name}'s session or token from before the upgrade`;
    await step(what, async () => {
      const as = headerCaller(baseUrl, name as CallerName, held.headers);
      const me = await as.call(meRoute);
      if (textAt(me, "id") !== held.id) throw new Error("now another actor's");
      ok(`${what} still works before anyone signs in again`);
    });
  }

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

  const pendingInvite = manifest.pendingInvite;
  if (pendingInvite) {
    await step("the pending invitation preview", async () => {
      const preview = await sessionCaller(baseUrl, "admin").call(
        getInviteRoute,
        { params: { token: pendingInvite.token } },
      );
      const differences = differencesFromSeeded(pendingInvite.preview, preview);
      if (differences.length) throw new Error(described(differences));
      ok("the pending invitation token resolves to its seeded preview");
    });
  }

  const createdTasks: { id: string; projectId: string }[] = [];
  for (const project of manifest.projectCounters) {
    await step(`the next task in ${project.key}`, async () => {
      const title = "Created after the upgrade";
      const admin = callerOf("admin").caller;
      const created = await admin.call(createTaskRoute, {
        body: { projectId: project.id, title },
      });
      const id = textAt(created, "task", "id");
      createdTasks.push({ id, projectId: project.id });
      const expected = {
        id,
        projectId: project.id,
        number: project.nextNumber,
        identifier: `${project.key}-${project.nextNumber}`,
        title,
      };
      const differences = differencesFromSeeded(expected, at(created, "task"));
      const readBack = await admin.call(getTaskRoute, { params: { ref: id } });
      differences.push(...differencesFromSeeded(expected, readBack));
      if (differences.length) throw new Error(described(differences));
      ok(
        `the next task in ${project.key} has identifier ${expected.identifier} and reads back`,
      );
    });
  }

  const { handOff } = manifest;
  const written: WrittenComment[] = [];
  const write = async (what: string, run: () => Promise<WrittenComment>) => {
    const comment = await step(what, run);
    if (!comment) return;
    written.push(comment);
    ok(what);
  };
  const writtenNote = () => written.find(({ type }) => type === "handoff");
  if (handOff) {
    const ref = handOff.taskId;
    await step("the seeded task keeps its identifier", async () => {
      const seeded = manifest.snapshots.find(
        (snapshot) =>
          valueAt(snapshot.body, "id") === ref &&
          valueAt(snapshot.body, "identifier") !== undefined,
      );
      if (!seeded) throw new Error("Missing seeded task snapshot");
      const identifier = textAt(seeded.body, "identifier");
      const current = await callerOf("admin").caller.call(getTaskRoute, {
        params: { ref: identifier },
      });
      const differences = differencesFromSeeded(
        { id: ref, identifier },
        current,
      );
      if (differences.length) throw new Error(described(differences));
      ok("the seeded task keeps its identifier");
    });
    const handoffNote = "Carry on after the upgrade.";
    const comment = async (
      as: CallerName,
      author: CallerName,
      what: string,
      body: { type: "comment" | "agent_progress"; body: string },
    ): Promise<WrittenComment> => {
      const created = await callerOf(as).caller.call(createCommentRoute, {
        params: { ref },
        body,
      });
      return {
        what,
        id: textAt(created, "id"),
        authorId: callerOf(author).id,
        ...body,
      };
    };
    await write(
      "the admin hands a seeded task to the agent with a note",
      async () => {
        const result = await callerOf("admin").caller.call(updateTaskRoute, {
          params: { ref },
          body: { delegateId: handOff.agentId, handoffNote },
        });
        return {
          what: "the hand-off note",
          id: textAt(result, "change", "handoff", "id"),
          authorId: callerOf("admin").id,
          type: "handoff",
          body: handoffNote,
        };
      },
    );
    await write(
      "the admin comments on the seeded task and mentions the agent",
      () =>
        comment("admin", "admin", "the admin's comment", {
          type: "comment",
          body: `@${handOff.agentHandle} the upgrade is done.`,
        }),
    );
    await write("the agent reports progress on the seeded task", () =>
      comment("agent", "agent", "the agent's progress report", {
        type: "agent_progress",
        body: "Picked up after the upgrade.",
      }),
    );
    await write(
      "the member comments on the seeded task with the seeded personal access token",
      () =>
        comment("memberToken", "member", "the member's comment by token", {
          type: "comment",
          body: "Commented with a personal access token after the upgrade.",
        }),
    );

    await step("the seeded task after the hand-off", async () => {
      const task = await callerOf("admin").caller.call(getTaskRoute, {
        params: { ref },
        query: { include: "relay" },
      });
      const note = writtenNote();
      const lastHandOff = itemsAt(task, "relay").at(-1);
      const differences = differencesFromSeeded(
        {
          delegateId: handOff.agentId,
          holderId: handOff.agentId,
          handoff: note
            ? { id: note.id, body: note.body }
            : "the hand-off write's note",
        },
        {
          delegateId: at(task, "delegateId"),
          holderId: at(task, "holderId"),
          handoff:
            lastHandOff === undefined ? null : at(lastHandOff, "handoff"),
        },
      );
      if (differences.length > 0) throw new Error(described(differences));
      ok(
        "the seeded task reads back delegated to and held by the agent, its relay trail ending in the check's hand-off note",
      );
    });

    await step("the comments the check wrote", async () => {
      const listed = await callerOf("admin").caller.call(listCommentsRoute, {
        params: { ref },
        query: { limit: 200 },
      });
      if (valueAt(listed, "nextCursor") !== null) {
        throw new Error("the task has more comments than one page holds");
      }
      const problems = readBackProblems(
        itemsAt(listed, "data"),
        written,
        "the task's comments",
      );
      if (problems.length > 0) throw new Error(problems.join("; "));
      ok(
        `the task's comments hold each of the ${written.length} comments the check wrote with its id, author, type and body`,
      );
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

  await step("the events of the new tasks", async () => {
    const missing = createdTasks.filter(
      ({ id, projectId }) =>
        !appended.some(
          (event) =>
            valueAt(event, "type") === "task.created" &&
            valueAt(event, "taskId") === id &&
            valueAt(event, "projectId") === projectId,
        ),
    );
    if (missing.length)
      throw new Error(
        `the event log lacks task.created for ${missing.map(({ id }) => id).join(", ")}`,
      );
    ok(
      `the event log holds task.created for each of the ${createdTasks.length} new tasks`,
    );
  });

  if (handOff) {
    const note = writtenNote();
    const delegated = appended.find(
      (event) =>
        valueAt(event, "type") === "task.delegated" &&
        valueAt(event, "taskId") === handOff.taskId &&
        valueAt(event, "data", "delegate", "current", "id") ===
          handOff.agentId &&
        note !== undefined &&
        valueAt(event, "data", "handoff", "id") === note.id,
    );
    const createdEventOf = (comment: WrittenComment) =>
      appended.find(
        (event) =>
          valueAt(event, "type") === "comment.created" &&
          valueAt(event, "subject", "id") === comment.id &&
          valueAt(event, "actor", "id") === comment.authorId,
      );
    await step("the events of the check's writes", async () => {
      const missing = [
        ...(delegated
          ? []
          : [
              "the task.delegated of the hand-off to the agent, carrying its note",
            ]),
        ...written
          .filter((comment) => !createdEventOf(comment))
          .map(
            (comment) => `the comment.created of ${comment.what} ${comment.id}`,
          ),
      ];
      if (missing.length > 0) {
        throw new Error(`the admin's event log lacks ${missing.join("; ")}`);
      }
      ok(
        `the admin's event log holds the task.delegated of the hand-off and a comment.created by its author for each of the ${written.length} comments the check wrote`,
      );
    });
    const adminComment = written.find(
      ({ what }) => what === "the admin's comment",
    );
    const commented = adminComment && createdEventOf(adminComment);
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
          let delivered: Json;
          try {
            delivered = verifyWebhook(
              delivery.body,
              delivery.headers,
              webhook.secret,
            ) as unknown as Json;
          } catch (error) {
            throw new Error(
              `its delivery of ${typeOf(event)} ${id} does not verify with the seeded secret: ${messageOf(error)}`,
            );
          }
          const differences = deliveredEventDifferences(event, delivered);
          if (differences.length > 0) {
            throw new Error(
              `its delivery of ${typeOf(event)} ${id} carries another event than the API lists: ${described(differences)}`,
            );
          }
        }
        const { lastSeq, receiverPath, webhookId } = webhook;
        const listed = await callerOf("admin").caller.call(
          listDeliveriesRoute,
          { params: { id: webhookId }, query: { limit: 200 } },
        );
        const seqs = itemsAt(listed, "data")
          .map((delivery) => numberAt(delivery, "eventSeq"))
          .filter((seq) => seq > lastSeq);
        const first = String(Math.min(...seqs));
        const { headers } = await receiver.waitFor(
          `event seq ${first} at ${receiverPath}`,
          () =>
            receiver
              .at(receiverPath)
              .find((each) => each.headers["resolay-event-seq"] === first),
        );
        const previous = headers["resolay-prev-seq"];
        if (previous !== String(lastSeq))
          throw new Error(
            `its first delivery after the upgrade, seq ${first}, has resolay-prev-seq ${previous ?? "absent"}, not ${lastSeq}, the last event the seed made for it`,
          );
        ok(
          `the ${webhook.section} delivers the hand-off and the comment, signed with its seeded secret, each with the id, type, task, subject, actor payload ids, comment body and hand-off body that the API lists, and its first delivery after the upgrade, seq ${first}, names seq ${lastSeq} as the previous one`,
        );
      });
    }
  }

  for (const chat of manifest.chats) {
    await step(`the chat integration at ${chat.receiverPath}`, async () => {
      await pingChat(receiver, chat, () =>
        callerOf(chat.manager).caller.call(pingChatIntegrationRoute, {
          params: { id: chat.integrationId },
        }),
      );
      ok(
        `the ${chat.target} integration at ${chat.receiverPath} posts a new delivery of its own ping to its sealed URL after the upgrade`,
      );
    });
  }

  const { identityFixture } = manifest;
  if (identityFixture) {
    await step("the member's identities after migration 0022", async () => {
      const member = callerOf("member").caller;
      const { earlier, later } = identityFixture;
      const atProvider = async () =>
        itemsAt(
          await member.call(listIdentitiesRoute, { query: { limit: 200 } }),
          "data",
        ).filter(
          (identity) =>
            valueAt(identity, "provider", "id") === identityFixture.providerId,
        );
      const linked = await atProvider();
      const problems = [
        ...readBackProblems(
          linked,
          [
            { what: "the earlier identity", ...earlier },
            { what: "the later identity", ...later },
          ],
          "the member's identities at the provider",
        ),
        ...(linked.length === 2
          ? []
          : [
              `the member has ${linked.length} identities at the provider, not 2`,
            ]),
      ];
      if (problems.length > 0) throw new Error(problems.join("; "));
      await member.call(unlinkIdentityRoute, { params: { id: earlier.id } });
      const left = (await atProvider()).map((identity) =>
        valueAt(identity, "id"),
      );
      if (left.length !== 1 || left[0] !== later.id) {
        throw new Error(
          `after unlinking the earlier identity the member's identities at the provider are ${JSON.stringify(left)}, not only the later ${later.id}`,
        );
      }
      ok(
        "migration 0022 keeps both of the member's identities at one provider, and unlinking the earlier one leaves the later one",
      );
    });
  }
} catch (error) {
  failures.push(messageOf(error));
} finally {
  await receiver.close();
}

if (startPointFromEnvironment() === "0.12.0")
  failures.push("Deliberate upgrade failure");
if (failures.length > 0) {
  console.error(`upgrade check: failed, problems: ${failures.length}`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exitCode = 1;
} else {
  console.log("upgrade check: passed");
}
