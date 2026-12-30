import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { dispatchOnce } from "../src/events/dispatcher.ts";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { type Credentials, dispatcherFor, send } from "./client.ts";
import {
  addAgent,
  addUser,
  adminId,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { type Receiver, startReceiver } from "./receiver.ts";
import {
  act,
  commentOn,
  eventsAfter,
  inEvents,
  lastSeq,
  link,
  newTask,
  patchTask,
  projectWithStatuses,
  type TestProject,
  written,
} from "./task-fixtures.ts";

type Hook = { id: string; receiver: Receiver };

type Changes = Record<string, { from: unknown; to: unknown }>;

type Payload = {
  seq: number;
  type: string;
  projectId: string | null;
  teamId: string | null;
  body: string;
  data: {
    object: Record<string, unknown>;
    previous: Record<string, unknown>;
    change: { changes: Changes };
    blockers: unknown[];
    children: unknown[];
    context: {
      task: Record<string, unknown>;
      relayTrail: { change: { changes: Changes } }[];
      graph: Record<string, unknown>;
      comments: { body: string }[];
    };
  };
};

async function hookOf(
  workspace: Workspace,
  scope: { teamId: string } | "workspace",
  as: Credentials = workspace.admin,
): Promise<Hook> {
  const receiver = await startReceiver();
  const { id } = await addOlderWebhook(workspace, as, { url: receiver.url });
  await workspace.pool.query(
    "UPDATE webhook_subscription SET resource = $2, team_id = $3 WHERE id = $1",
    scope === "workspace"
      ? [id, "workspace", null]
      : [id, "team", scope.teamId],
  );
  return { id, receiver };
}

async function setVisibility(
  { pool }: Workspace,
  team: TestProject,
  visibility: "public" | "private",
) {
  await pool.query("UPDATE project SET visibility = $2 WHERE id = $1", [
    team.id,
    visibility,
  ]);
}

async function delivered(
  workspace: Workspace,
  hook: Hook,
  after: number,
): Promise<Payload[]> {
  await dispatchOnce(dispatcherFor(workspace));
  return hook.receiver.received
    .map(({ body }) => ({ ...(JSON.parse(body) as Payload), body }))
    .filter((event) => event.seq > after)
    .sort((a, b) => a.seq - b.seq);
}

const named = (events: readonly { seq: number; type: string }[]) =>
  events.map((event) => `${event.seq} ${event.type}`);

function only(events: readonly Payload[], type: string): Payload {
  const matching = events.filter((event) => event.type === type);
  expect(matching.length, `${type} among ${events.map((e) => e.type)}`).toBe(1);
  return matching[0] as Payload;
}

async function addLabel(workspace: Workspace, name: string) {
  await act(workspace, workspace.admin, "POST", "/api/v1/labels", {
    name,
    color: "#eb5757",
  });
}

async function twoTeams(workspace: Workspace) {
  const eng = await projectWithStatuses(workspace, workspace.admin, "ENG");
  const ops = await projectWithStatuses(workspace, workspace.admin, "OPS");
  return { eng, ops };
}

test("an older webhook skips events while its creator is a member and resumes as admin, while an agent keeps receiving assignments", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const team = await projectWithStatuses(workspace, admin, "ENG");
  const creator = await adminWhoIsNotAnOwner(workspace, "creator");
  const agent = await addAgent(workspace, "planner");
  for (const { id } of [creator, agent])
    await setMember(workspace, team.key, id);
  const person = await startReceiver();
  const bot = await startReceiver();
  const hook = await addOlderWebhook(workspace, creator.credentials, {
    url: person.url,
    filter: { types: ["task.created"] },
  });
  await act(workspace, admin, "PUT", `/api/v1/agents/${agent.id}/webhook`, {
    url: bot.url,
  });
  const role = (workspaceRole: "member" | "admin") =>
    act(workspace, admin, "PATCH", `/api/v1/users/${creator.id}`, {
      workspaceRole,
    });
  const create = (title: string) =>
    newTask(workspace, admin, {
      projectId: team.id,
      title,
      assigneeId: agent.id,
    });
  const titles = (receiver: Receiver) =>
    receiver.received
      .map(({ body }) => (JSON.parse(body) as Payload).data.object.title)
      .sort();

  await create("Before");
  await dispatchOnce(dispatcherFor(workspace));
  expect(titles(person)).toEqual(["Before"]);
  expect(titles(bot)).toEqual(["Before"]);

  await role("member");
  const fromSeq = (await lastSeq(workspace)) + 1;
  await create("During");
  await dispatchOnce(dispatcherFor(workspace));
  expect(titles(person)).toEqual(["Before"]);
  expect(titles(bot)).toEqual(["Before", "During"]);

  await create("Pending");
  const toSeq = await lastSeq(workspace);
  await role("admin");
  await create("After");
  await dispatchOnce(dispatcherFor(workspace));
  expect(titles(person)).toEqual(["After", "Before"]);
  expect(titles(bot)).toEqual(["After", "Before", "During", "Pending"]);
  const replay = await send(
    workspace.app,
    "POST",
    `/api/v1/webhooks/${hook.id}/replay`,
    {
      as: creator.credentials,
      body: { fromSeq, toSeq },
    },
  );
  expect(replay.body).toEqual({ queued: 0 });
});

describe("which events a team or workspace webhook receives", () => {
  test("a team webhook receives every event of its private team, and none of another team, of the workspace, or about an agent's access", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { eng, ops } = await twoTeams(workspace);
    const hook = await hookOf(workspace, { teamId: eng.id });
    const from = await lastSeq(workspace);
    const task = await newTask(workspace, admin, {
      projectId: eng.id,
      title: "Ship",
    });
    await commentOn(workspace, admin, task.id, "Ready");
    await newTask(workspace, admin, { projectId: ops.id, title: "Prepare" });
    await addUser(workspace, "mia");
    await addLabel(workspace, "urgent");
    const agent = await addAgent(workspace, "coder");
    await setMember(workspace, "ENG", agent.id);

    const all = await eventsAfter(workspace, from, "*");
    const ofTeam = all.filter((event) => event.projectId === eng.id);
    expect(ofTeam.map((event) => event.type)).toEqual([
      "task.created",
      "comment.created",
      "project.member_added",
    ]);
    expect(all.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "actor.created",
        "label.created",
        "agent.project_access_changed",
      ]),
    );
    expect(named(await delivered(workspace, hook, from))).toEqual(
      named(ofTeam),
    );
  });

  test("a workspace webhook that fans out after a team closed again receives the team's events from its public time only, no event of a team that stayed private, and the events outside teams except an agent's access change", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { eng, ops } = await twoTeams(workspace);
    const hook = await hookOf(workspace, "workspace");
    const from = await lastSeq(workspace);
    await newTask(workspace, admin, { projectId: eng.id, title: "Before" });
    await setVisibility(workspace, eng, "public");
    const opened = await lastSeq(workspace);
    const during = await newTask(workspace, admin, {
      projectId: eng.id,
      title: "During",
    });
    await commentOn(workspace, admin, during.id, "Seen");
    await setVisibility(workspace, eng, "private");
    const closed = await lastSeq(workspace);
    await newTask(workspace, admin, { projectId: eng.id, title: "After" });
    await newTask(workspace, admin, { projectId: ops.id, title: "Prepare" });
    await addUser(workspace, "mia");
    await addLabel(workspace, "urgent");
    const agent = await addAgent(workspace, "coder");
    await setMember(workspace, "ENG", agent.id);

    const all = await eventsAfter(workspace, from, "*");
    const expected = all.filter((event) =>
      event.projectId === null
        ? event.type !== "agent.project_access_changed"
        : event.seq > opened && event.seq <= closed,
    );
    expect(expected.map((event) => event.type)).toEqual([
      "task.created",
      "comment.created",
      "actor.created",
      "label.created",
      "actor.created",
    ]);
    expect(named(await delivered(workspace, hook, from))).toEqual(
      named(expected),
    );
  });

  test("a paused workspace webhook that resumes after a team opened sends no event from the team's private time, and a replay selects the same events again", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { eng } = await twoTeams(workspace);
    const hook = await hookOf(workspace, "workspace");
    const path = `/api/v1/webhooks/${hook.id}`;
    await act(workspace, admin, "PATCH", path, { disabledReason: "paused" });
    const from = await lastSeq(workspace);
    await newTask(workspace, admin, { projectId: eng.id, title: "Private" });
    await setVisibility(workspace, eng, "public");
    await newTask(workspace, admin, { projectId: eng.id, title: "Public" });
    expect(await delivered(workspace, hook, from)).toEqual([]);

    await act(workspace, admin, "PATCH", path, { disabledReason: null });
    const titles = async () =>
      (await delivered(workspace, hook, from)).map(
        (event) => event.data.object.title,
      );
    expect(await titles()).toEqual(["Public"]);

    const replay = await send(workspace.app, "POST", `${path}/replay`, {
      as: admin,
      body: { fromSeq: from + 1 },
    });
    expect([replay.status, replay.body]).toEqual([202, { queued: 1 }]);
    expect(await titles()).toEqual(["Public", "Public"]);
  });

  test("webhook.disabled names the team of a team webhook: the team's webhooks receive it, a workspace webhook receives it for a public team and for a webhook outside teams, and another team's webhook does not", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { eng, ops } = await twoTeams(workspace);
    await setVisibility(workspace, ops, "public");
    const ofEng = await hookOf(workspace, { teamId: eng.id });
    const ofOps = await hookOf(workspace, { teamId: ops.id });
    const ofWorkspace = await hookOf(workspace, "workspace");
    const goneOfEng = await hookOf(workspace, { teamId: eng.id });
    const goneOfOps = await hookOf(workspace, { teamId: ops.id });
    const goneOfWorkspace = await hookOf(workspace, "workspace");
    for (const { receiver } of [goneOfEng, goneOfOps, goneOfWorkspace]) {
      receiver.respondWith([{ status: 410 }]);
    }
    const from = await lastSeq(workspace);
    await newTask(workspace, admin, { projectId: eng.id, title: "Ship" });
    await newTask(workspace, admin, { projectId: ops.id, title: "Prepare" });
    await dispatchOnce(dispatcherFor(workspace));

    const disabledAbout = async (hook: Hook) =>
      (await delivered(workspace, hook, from))
        .filter((event) => event.type === "webhook.disabled")
        .map((event) => [event.data.object.id, event.teamId]);
    expect(await disabledAbout(ofEng)).toEqual([[goneOfEng.id, eng.id]]);
    expect(await disabledAbout(ofOps)).toEqual([[goneOfOps.id, ops.id]]);
    expect((await disabledAbout(ofWorkspace)).sort()).toEqual(
      [
        [goneOfOps.id, ops.id],
        [goneOfWorkspace.id, null],
      ].sort(),
    );
  });

  test("a ping reaches only the pinged team or workspace webhook, also after its creator was deactivated", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { eng } = await twoTeams(workspace);
    const noa = await addUser(workspace, "noa", "admin");
    const hooks = [
      await hookOf(workspace, { teamId: eng.id }, noa.credentials),
      await hookOf(workspace, { teamId: eng.id }, noa.credentials),
      await hookOf(workspace, "workspace", noa.credentials),
      await hookOf(workspace, "workspace", noa.credentials),
    ];
    await act(workspace, admin, "PATCH", `/api/v1/users/${noa.id}`, {
      deactivated: true,
    });
    const from = await lastSeq(workspace);
    const pinged = [hooks[0], hooks[2]] as Hook[];
    for (const hook of pinged) {
      await act(workspace, admin, "POST", `/api/v1/webhooks/${hook.id}/ping`);
    }
    const pings: string[][] = [];
    for (const hook of hooks) {
      pings.push(
        (await delivered(workspace, hook, from))
          .filter((event) => event.type === "webhook.ping")
          .map((event) => String(event.data.object.id)),
      );
    }
    expect(pings).toEqual([[hooks[0]?.id], [], [hooks[2]?.id], []]);
  });
});

type Step =
  | { kind: "role" | "status" | "label" }
  | { kind: "membership" | "task"; team: "eng" | "ops" };

const aTeam = fc.constantFrom("eng" as const, "ops" as const);
const aStep: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constantFrom("role" as const, "status" as const, "label" as const),
  }),
  fc.record({
    kind: fc.constantFrom("membership" as const, "task" as const),
    team: aTeam,
  }),
);

describe("the creator of a team or workspace webhook", () => {
  test("random changes of the creator's role, teams and status between writes, each on a new workspace: a team webhook delivers exactly its team's events and a workspace webhook exactly the public team's and the workspace's, and a replay sends each of them once more", {
    timeout: 300_000,
  }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(aStep, { minLength: 1, maxLength: 8 }),
        async (steps) => {
          const workspace = await setUpWorkspace();
          const { app, admin } = workspace;
          const teams = await twoTeams(workspace);
          await setVisibility(workspace, teams.ops, "public");
          const noa = await addUser(workspace, "noa", "admin");
          const hooks = {
            ofTeam: await hookOf(
              workspace,
              { teamId: teams.eng.id },
              noa.credentials,
            ),
            ofWorkspace: await hookOf(workspace, "workspace", noa.credentials),
          };
          const creator = {
            role: "admin",
            deactivated: false,
            member: { eng: false, ops: false },
          };
          const change = async (body: Record<string, unknown>) => {
            const sent = await send(app, "PATCH", `/api/v1/users/${noa.id}`, {
              as: admin,
              body,
            });
            expect([sent.status, sent.body]).toEqual([
              200,
              expect.objectContaining({
                role: creator.role,
                deactivatedAt: creator.deactivated ? expect.any(String) : null,
              }),
            ]);
          };
          const from = await lastSeq(workspace);
          for (const [index, step] of steps.entries()) {
            switch (step.kind) {
              case "role":
                creator.role = creator.role === "admin" ? "member" : "admin";
                await change({ role: creator.role });
                break;
              case "status":
                creator.deactivated = !creator.deactivated;
                await change({ deactivated: creator.deactivated });
                break;
              case "membership": {
                const joins = !creator.member[step.team];
                if (joins && creator.deactivated) break;
                creator.member[step.team] = joins;
                const sent = await send(
                  app,
                  joins ? "PUT" : "DELETE",
                  `/api/v1/projects/${teams[step.team].key}/members/${noa.id}`,
                  { as: admin, ...(joins && { body: { role: "member" } }) },
                );
                expect(sent.status, JSON.stringify(sent.body)).toBe(
                  joins ? 201 : 204,
                );
                break;
              }
              case "task":
                await newTask(workspace, admin, {
                  projectId: teams[step.team].id,
                  title: "Write",
                });
                break;
              case "label":
                await addLabel(workspace, `label ${index}`);
                break;
            }
          }
          const all = await eventsAfter(workspace, from, "*");
          const expected = [
            [
              hooks.ofTeam,
              all.filter((event) => event.projectId === teams.eng.id),
            ],
            [
              hooks.ofWorkspace,
              all.filter(
                (event) =>
                  event.projectId === null || event.projectId === teams.ops.id,
              ),
            ],
          ] as const;
          for (const [hook, events] of expected) {
            const sent = named(events);
            const received = async () =>
              named(await delivered(workspace, hook, from));
            expect(await received()).toEqual(sent);
            const replay = await send(
              app,
              "POST",
              `/api/v1/webhooks/${hook.id}/replay`,
              { as: admin, body: { fromSeq: from + 1 } },
            );
            expect(replay.body).toEqual({ queued: sent.length });
            expect(await received()).toEqual(
              sent.flatMap((each) => [each, each]),
            );
          }
        },
      ),
      { numRuns: 15 },
    );
  });
});

describe("what a team or workspace webhook shows", () => {
  async function hooksOfPublicOps(workspace: Workspace) {
    const teams = await twoTeams(workspace);
    await setVisibility(workspace, teams.eng, "public");
    await setVisibility(workspace, teams.ops, "public");
    return {
      ...teams,
      hooks: [
        await hookOf(workspace, { teamId: teams.ops.id }),
        await hookOf(workspace, "workspace"),
      ],
    };
  }

  async function movedIntoOps(workspace: Workspace) {
    const { admin } = workspace;
    const { eng, ops, hooks } = await hooksOfPublicOps(workspace);
    const mia = await addUser(workspace, "mia");
    await setMember(workspace, "ENG", mia.id);
    await setMember(workspace, "OPS", mia.id);
    const item = result(
      await outcomes(workspace, admin).create({
        name: "Release",
        leadTeamId: eng.id,
      }),
      201,
    );
    const created = await newTask(workspace, admin, {
      projectId: eng.id,
      title: "Ship",
      assigneeId: await adminId(workspace),
      outcomeId: item.id,
    });
    await commentOn(workspace, admin, created.id, "Checked before the move");
    const from = await lastSeq(workspace);
    const { task: moved } = written(
      await patchTask(workspace, admin, created.id, {
        projectId: ops.id,
        assigneeId: mia.id,
      }),
    );
    const sent: { updated: Payload; assigned: Payload }[] = [];
    for (const hook of hooks) {
      const events = (await delivered(workspace, hook, from)).filter(
        (event) => event.projectId === ops.id,
      );
      sent.push({
        updated: only(events, "task.updated"),
        assigned: only(events, "task.assigned"),
      });
    }
    return { eng, ops, item, created, moved, mia, hooks, sent };
  }

  test("a parent, a child, a blocker and a blocked task of another team are placeholders, also when that team is public, and a child of the event's team is shown", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { eng, ops, hooks } = await hooksOfPublicOps(workspace);
    const inEng = (title: string, more: Record<string, unknown> = {}) =>
      newTask(workspace, admin, { projectId: eng.id, title, ...more });
    const parent = await inEng("Plan");
    const task = await newTask(workspace, admin, {
      projectId: ops.id,
      title: "Ship",
      parentId: parent.id,
    });
    const near = await newTask(workspace, admin, {
      projectId: ops.id,
      title: "Near",
      parentId: task.id,
    });
    const far = await inEng("Far", { parentId: task.id });
    const blocker = await inEng("Blocker");
    const blocked = await inEng("Blocked");
    expect((await link(workspace, admin, task.id, blocker.id)).status).toBe(
      201,
    );
    expect((await link(workspace, admin, blocked.id, task.id)).status).toBe(
      201,
    );
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, admin, task.id, {
        assigneeId: await adminId(workspace),
      }),
    );
    for (const [id, team] of [
      [blocker.id, eng],
      [near.id, ops],
      [far.id, eng],
    ] as const) {
      written(
        await patchTask(workspace, admin, id, { statusId: team.statuses.done }),
      );
    }

    const hidden = (id: string) => ({ id, hidden: true });
    const shownNear = expect.objectContaining({
      id: near.id,
      identifier: near.identifier,
    });
    for (const hook of hooks) {
      const events = (await delivered(workspace, hook, from)).filter(
        (event) => event.data.object.id === task.id,
      );
      expect(only(events, "task.assigned").data.context.graph).toEqual({
        parent: hidden(parent.id),
        children: [shownNear, hidden(far.id)],
        blockers: [hidden(blocker.id)],
        blocking: [hidden(blocked.id)],
      });
      expect(only(events, "task.unblocked").data.blockers).toEqual([
        hidden(blocker.id),
      ]);
      expect(only(events, "task.children_resolved").data.children).toEqual([
        shownNear,
        hidden(far.id),
      ]);
    }
  });

  test("a link to a project that the event's team takes no part in is null, and a change says that a hidden project was there", async () => {
    const workspace = await setUpWorkspace();
    const { item, sent } = await movedIntoOps(workspace);
    for (const { updated, assigned } of sent) {
      expect(updated.data.previous.outcomeId).toBeNull();
      const hiddenLink = { from: null, to: null, fromHidden: { hidden: true } };
      expect(assigned.data.change.changes.outcomeId).toEqual(hiddenLink);
      expect(
        assigned.data.context.relayTrail.map(
          ({ change }) => change.changes.outcomeId,
        ),
      ).toEqual([
        { from: null, to: null, toHidden: { hidden: true } },
        hiddenLink,
      ]);
      expect(updated.body + assigned.body).not.toContain(item.id);
    }
  });

  test("the earlier team, identifier and number of a task that moved in are left out of the previous values and of the history", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { eng, ops, created, hooks, sent } = await movedIntoOps(workspace);
    const coder = await addAgent(workspace, "coder");
    await setMember(workspace, "OPS", coder.id);
    const other = await newTask(workspace, admin, {
      projectId: eng.id,
      title: "Plan",
    });
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, admin, other.id, {
        projectId: ops.id,
        delegateId: coder.id,
      }),
    );
    await commentOn(workspace, admin, created.id, "Over to @mia");
    for (const [index, { updated, assigned }] of sent.entries()) {
      expect(Object.keys(updated.data.previous).sort()).toEqual([
        "assigneeId",
        "holderId",
        "outcomeId",
        "statusId",
      ]);
      const later = (
        await delivered(workspace, hooks[index] as Hook, from)
      ).filter((event) => event.projectId === ops.id);
      const delegated = only(later, "task.delegated");
      const commented = only(later, "comment.created");
      const histories = [assigned, delegated, commented].map((event) => [
        ...(event.data.change ? [event.data.change] : []),
        ...event.data.context.relayTrail.map(({ change }) => change),
      ]);
      expect(histories.map((history) => history.length)).toEqual([3, 2, 2]);
      for (const { changes } of histories.flat()) {
        expect(changes).not.toHaveProperty("projectId");
        expect(changes).not.toHaveProperty("identifier");
      }
      const body = [updated, assigned, delegated, commented]
        .map((event) => event.body)
        .join();
      expect(body).not.toContain(eng.id);
      expect(body).not.toContain(created.identifier);
      expect(body).not.toContain(other.identifier);
    }
  });

  test("a task that moved in is sent whole, with its comments and its history from before the move", async () => {
    const workspace = await setUpWorkspace();
    const { created, moved, mia, sent } = await movedIntoOps(workspace);
    for (const { updated, assigned } of sent) {
      expect(updated.data.object).toEqual({
        ...inEvents(moved),
        teamId: moved.projectId,
      });
      const { context } = assigned.data;
      expect(context.task).toEqual(updated.data.object);
      expect(context.comments.map((comment) => comment.body)).toEqual([
        "Checked before the move",
      ]);
      expect(context.relayTrail.map(({ change }) => change.changes)).toEqual([
        expect.objectContaining({
          title: { from: null, to: "Ship" },
          assigneeId: { from: null, to: created.assigneeId },
        }),
        expect.objectContaining({
          assigneeId: { from: created.assigneeId, to: mia.id },
        }),
      ]);
    }
  });

  test("bare IDs are sent: a parent and a blocker of another team, and the status a moved task had in its earlier team", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { created, moved, hooks, sent } = await movedIntoOps(workspace);
    for (const { updated } of sent) {
      expect(updated.data.previous.statusId).toBe(created.statusId);
    }
    const [parent, blocker] = [
      await newTask(workspace, admin, {
        projectId: created.projectId,
        title: "Plan",
      }),
      await newTask(workspace, admin, {
        projectId: created.projectId,
        title: "Blocker",
      }),
    ];
    const task = await newTask(workspace, admin, {
      projectId: moved.projectId,
      title: "Prepare",
    });
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, admin, task.id, { parentId: parent.id }),
    );
    expect((await link(workspace, admin, task.id, blocker.id)).status).toBe(
      201,
    );
    for (const hook of hooks) {
      const events = (await delivered(workspace, hook, from)).filter(
        (event) => event.projectId === task.projectId,
      );
      const { object, previous } = only(events, "task.updated").data;
      expect([object.parentId, previous.parentId]).toEqual([parent.id, null]);
      expect(only(events, "dependency.created").data.object).toMatchObject({
        blockerId: blocker.id,
        blockedId: task.id,
      });
    }
  });

  test("text that people wrote is sent as written, also when it names a task of another team", async () => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const { eng, ops, hooks } = await hooksOfPublicOps(workspace);
    const other = await newTask(workspace, admin, {
      projectId: eng.id,
      title: "Plan",
    });
    const from = await lastSeq(workspace);
    const text = `Waits for ${other.identifier}: ${other.title}`;
    const task = await newTask(workspace, admin, {
      projectId: ops.id,
      title: text,
      description: text,
    });
    await commentOn(workspace, admin, task.id, text);
    for (const hook of hooks) {
      const events = (await delivered(workspace, hook, from)).filter(
        (event) => event.projectId === ops.id,
      );
      expect(only(events, "task.created").data.object).toMatchObject({
        title: text,
        description: text,
      });
      expect(only(events, "comment.created").data.object.body).toBe(text);
    }
  });
});
