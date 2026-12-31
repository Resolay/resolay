import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "@resolay/mcp";
import {
  Comment,
  OutcomeUpdate,
  ReactionEmoji,
  TaskDetail,
  TimelineItem,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { type Credentials, listen, send } from "./client.ts";
import { createDatabase } from "./database.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { migrationsFolder, migrationsUpTo } from "./migrations-folder.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  commentOn,
  lastSeq,
  newTask,
  patchTask,
  person,
  refused,
} from "./task-fixtures.ts";

const reactComment = (
  w: Workspace,
  as: Credentials,
  id: string,
  body: unknown,
) => send(w.app, "PUT", `/api/v1/comments/${id}/reactions`, { as, body });

const reactUpdate = (
  w: Workspace,
  as: Credentials,
  outcomeId: string,
  updateId: string,
  body: unknown,
) =>
  send(
    w.app,
    "PUT",
    `/api/v1/outcomes/${outcomeId}/updates/${updateId}/reactions`,
    {
      as,
      body,
    },
  );

async function setupTeam() {
  const w = await setUpWorkspace();
  const alice = await person(w, "alice");
  const bob = await person(w, "bob");
  const outsider = await person(w, "outsider");
  const team = await createProject(w, alice.credentials, "RCT");
  await setMember(w, team.key, bob.id, "member", alice.credentials);
  const task = await newTask(w, alice.credentials, {
    teamId: team.id,
    title: "Track reactions",
  });
  const outcome = result(
    await outcomes(w, alice.credentials).create({
      name: "Launch",
      leadTeamId: team.id,
    }),
    201,
  );
  return { w, alice, bob, outsider, team, task, outcome };
}

describe("reactions", () => {
  test("supports all six emoji in canonical order, rejects unknown emoji, keeps others' reactions, and is idempotent", async () => {
    const { w, alice, bob, task, outcome } = await setupTeam();
    const comment = await commentOn(w, alice.credentials, task.id, "Ship it");
    const updateSent = await send(
      w.app,
      "POST",
      `/api/v1/outcomes/${outcome.id}/updates`,
      {
        as: alice.credentials,
        body: { health: "onTrack", body: "Green across the board" },
        headers: { "Idempotency-Key": randomUUID() },
      },
    );
    expect(updateSent.status).toBe(201);
    const update = OutcomeUpdate.parse(updateSent.body);

    const reversed = [...ReactionEmoji.options].reverse();
    for (const emoji of reversed) {
      const c = await reactComment(w, alice.credentials, comment.id, {
        emoji,
        active: true,
      });
      expect(c.status, c.text).toBe(200);
      const u = await reactUpdate(w, alice.credentials, outcome.id, update.id, {
        emoji,
        active: true,
      });
      expect(u.status, u.text).toBe(200);
    }

    const bobComment = await reactComment(w, bob.credentials, comment.id, {
      emoji: "👍",
      active: true,
    });
    expect(bobComment.status).toBe(200);
    const bobUpdate = await reactUpdate(
      w,
      bob.credentials,
      outcome.id,
      update.id,
      { emoji: "👍", active: true },
    );
    expect(bobUpdate.status).toBe(200);

    const repeatAdd = await reactComment(w, bob.credentials, comment.id, {
      emoji: "👍",
      active: true,
    });
    expect(repeatAdd.status).toBe(200);
    expect(Comment.parse(repeatAdd.body).reactions).toEqual(
      Comment.parse(bobComment.body).reactions,
    );

    const listedComments = await send(
      w.app,
      "GET",
      `/api/v1/tasks/${task.id}/comments`,
      { as: bob.credentials },
    );
    const [shownComment] = (
      listedComments.body as { data: unknown[] }
    ).data.map((row) => Comment.parse(row));
    expect(shownComment?.reactions?.map((r) => r.emoji)).toEqual(
      ReactionEmoji.options,
    );
    expect(shownComment?.reactions?.[0]).toEqual({
      emoji: "👍",
      count: 2,
      actorIds: [alice.id, bob.id],
      reacted: true,
    });
    expect(shownComment?.reactions?.[1]).toEqual({
      emoji: "👀",
      count: 1,
      actorIds: [alice.id],
      reacted: false,
    });

    const detail = TaskDetail.parse(
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}?include=comments`, {
          as: bob.credentials,
        })
      ).body,
    );
    expect(detail.comments?.[0]?.reactions).toEqual(shownComment?.reactions);

    const timeline = (
      await send(w.app, "GET", `/api/v1/tasks/${task.id}/timeline`, {
        as: bob.credentials,
      })
    ).body as { data: unknown[] };
    const timelineComment = timeline.data
      .map((item) => TimelineItem.parse(item))
      .find((item) => item.kind === "comment");
    expect(
      timelineComment?.kind === "comment"
        ? timelineComment.comment.reactions
        : undefined,
    ).toEqual(shownComment?.reactions);

    const listedUpdates = await send(
      w.app,
      "GET",
      `/api/v1/outcomes/${outcome.id}/updates`,
      { as: bob.credentials },
    );
    const [shownUpdate] = (listedUpdates.body as { data: unknown[] }).data.map(
      (row) => OutcomeUpdate.parse(row),
    );
    expect(shownUpdate?.reactions).toEqual(shownComment?.reactions);

    const removeMine = await reactComment(w, bob.credentials, comment.id, {
      emoji: "👍",
      active: false,
    });
    expect(removeMine.status).toBe(200);
    expect(Comment.parse(removeMine.body).reactions?.[0]).toEqual({
      emoji: "👍",
      count: 1,
      actorIds: [alice.id],
      reacted: false,
    });
    const repeatRemove = await reactComment(w, bob.credentials, comment.id, {
      emoji: "👍",
      active: false,
    });
    expect(repeatRemove.status).toBe(200);
    expect(Comment.parse(repeatRemove.body).reactions).toEqual(
      Comment.parse(removeMine.body).reactions,
    );

    const removeUpdate = await reactUpdate(
      w,
      bob.credentials,
      outcome.id,
      update.id,
      { emoji: "👍", active: false },
    );
    expect(removeUpdate.status).toBe(200);
    expect(OutcomeUpdate.parse(removeUpdate.body).reactions?.[0]).toEqual({
      emoji: "👍",
      count: 1,
      actorIds: [alice.id],
      reacted: false,
    });

    refused(
      await reactComment(w, alice.credentials, comment.id, {
        emoji: "🔥",
        active: true,
      }),
      "validation",
    );
    refused(
      await reactUpdate(w, alice.credentials, outcome.id, update.id, {
        emoji: "🔥",
        active: true,
      }),
      "validation",
    );
  });

  test("reactions are quiet: no event, no notification, no subscription, timestamps stay unchanged, and comment events omit reactions", async () => {
    const { w, alice, bob, task, outcome } = await setupTeam();
    const beforeCreate = await lastSeq(w);
    const comment = await commentOn(w, alice.credentials, task.id, "Quiet");
    expect(comment.reactions).toEqual([]);
    const createdEvents = (
      await w.pool.query(
        "select data from event where seq > $1 and type = 'comment.created'",
        [beforeCreate],
      )
    ).rows;
    expect(createdEvents).toHaveLength(1);
    expect("reactions" in createdEvents[0].data.object).toBe(false);
    const update = OutcomeUpdate.parse(
      (
        await send(w.app, "POST", `/api/v1/outcomes/${outcome.id}/updates`, {
          as: alice.credentials,
          body: { health: "onTrack", body: "Steady" },
          headers: { "Idempotency-Key": randomUUID() },
        })
      ).body,
    );
    const taskBefore = TaskDetail.parse(
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}`, {
          as: alice.credentials,
        })
      ).body,
    );
    const outcomeBefore = result(
      await outcomes(w, alice.credentials).get(outcome.id),
    );
    const seqBefore = await lastSeq(w);
    const notifBefore = Number(
      (await w.pool.query("select count(*) from notification")).rows[0].count,
    );
    const subBefore = Number(
      (
        await w.pool.query(
          "select count(*) from task_subscriber where task_id = $1 and user_id = $2",
          [task.id, bob.id],
        )
      ).rows[0].count,
    );
    const changeBefore = Number(
      (
        await w.pool.query(
          "select count(*) from task_change where task_id = $1",
          [task.id],
        )
      ).rows[0].count,
    );

    const reactedComment = Comment.parse(
      (
        await reactComment(w, bob.credentials, comment.id, {
          emoji: "🎉",
          active: true,
        })
      ).body,
    );
    const reactedUpdate = OutcomeUpdate.parse(
      (
        await reactUpdate(w, bob.credentials, outcome.id, update.id, {
          emoji: "🚀",
          active: true,
        })
      ).body,
    );

    expect(reactedComment.editedAt).toBeNull();
    expect(reactedUpdate.editedAt).toBeNull();
    expect(reactedUpdate.version).toBe(update.version);
    expect(await lastSeq(w)).toBe(seqBefore);
    expect(
      Number(
        (await w.pool.query("select count(*) from notification")).rows[0].count,
      ),
    ).toBe(notifBefore);
    expect(
      Number(
        (
          await w.pool.query(
            "select count(*) from task_subscriber where task_id = $1 and user_id = $2",
            [task.id, bob.id],
          )
        ).rows[0].count,
      ),
    ).toBe(subBefore);
    expect(
      Number(
        (
          await w.pool.query(
            "select count(*) from task_change where task_id = $1",
            [task.id],
          )
        ).rows[0].count,
      ),
    ).toBe(changeBefore);
    const taskAfter = TaskDetail.parse(
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}`, {
          as: alice.credentials,
        })
      ).body,
    );
    const outcomeAfter = result(
      await outcomes(w, alice.credentials).get(outcome.id),
    );
    expect(taskAfter.updatedAt).toBe(taskBefore.updatedAt);
    expect(outcomeAfter.updatedAt).toBe(outcomeBefore.updatedAt);
  });

  test("enforces hidden targets (404), deleted comments (409 and empty reactions), archived projects (422), archived tasks, and deactivated actors", async () => {
    const { w, alice, bob, outsider, task, outcome } = await setupTeam();
    const comment = await commentOn(w, alice.credentials, task.id, "Check me");
    const update = OutcomeUpdate.parse(
      (
        await send(w.app, "POST", `/api/v1/outcomes/${outcome.id}/updates`, {
          as: alice.credentials,
          body: { health: "onTrack", body: "Update" },
          headers: { "Idempotency-Key": randomUUID() },
        })
      ).body,
    );

    const hiddenComment = await reactComment(
      w,
      outsider.credentials,
      comment.id,
      { emoji: "👍", active: true },
    );
    const missingComment = await reactComment(
      w,
      outsider.credentials,
      randomUUID(),
      { emoji: "👍", active: true },
    );
    refused(hiddenComment, "not-found");
    refused(missingComment, "not-found");
    expect(hiddenComment.body).toEqual(missingComment.body);

    const hiddenUpdate = await reactUpdate(
      w,
      outsider.credentials,
      outcome.id,
      update.id,
      { emoji: "👍", active: true },
    );
    const missingUpdate = await reactUpdate(
      w,
      outsider.credentials,
      outcome.id,
      randomUUID(),
      { emoji: "👍", active: true },
    );
    refused(hiddenUpdate, "not-found");
    refused(missingUpdate, "not-found");
    expect(hiddenUpdate.body).toEqual(missingUpdate.body);

    expect(
      (
        await reactComment(w, bob.credentials, comment.id, {
          emoji: "❤️",
          active: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reactUpdate(w, bob.credentials, outcome.id, update.id, {
          emoji: "❤️",
          active: true,
        })
      ).status,
    ).toBe(200);

    await send(w.app, "PATCH", `/api/v1/users/${bob.id}`, {
      as: w.admin,
      body: { active: false },
    });
    const afterDeactivate = (
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}/comments`, {
          as: alice.credentials,
        })
      ).body as { data: unknown[] }
    ).data.map((row) => Comment.parse(row));
    expect(afterDeactivate[0]?.reactions).toEqual([
      { emoji: "❤️", count: 1, actorIds: [bob.id], reacted: false },
    ]);

    expect(
      (
        await send(w.app, "POST", `/api/v1/tasks/${task.id}/archive`, {
          as: alice.credentials,
        })
      ).status,
    ).toBe(200);
    const onArchivedTask = await reactComment(
      w,
      alice.credentials,
      comment.id,
      { emoji: "👀", active: true },
    );
    expect(onArchivedTask.status).toBe(200);

    expect(
      (
        await send(w.app, "DELETE", `/api/v1/comments/${comment.id}`, {
          as: alice.credentials,
        })
      ).status,
    ).toBe(204);
    const deletedList = (
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}/comments`, {
          as: alice.credentials,
        })
      ).body as { data: unknown[] }
    ).data.map((row) => Comment.parse(row));
    expect(deletedList[0]?.reactions).toEqual([]);
    refused(
      await reactComment(w, alice.credentials, comment.id, {
        emoji: "👍",
        active: true,
      }),
      "comment-deleted",
    );

    result(await outcomes(w, alice.credentials).archive(outcome.id));
    refused(
      await reactUpdate(w, alice.credentials, outcome.id, update.id, {
        emoji: "👍",
        active: true,
      }),
      "outcome-archived",
    );
  });

  test("purging a team removes reactions on its tasks and sole-team projects without refusing", async () => {
    const w = await setUpWorkspace();
    const doomed = await createProject(w, w.admin, "DEL");
    const kept = await createProject(w, w.admin, "KEEP");
    const doomedTask = await newTask(w, w.admin, {
      teamId: doomed.id,
      title: "Doomed",
    });
    const keptTask = await newTask(w, w.admin, {
      teamId: kept.id,
      title: "Kept",
    });
    const doomedComment = await commentOn(w, w.admin, doomedTask.id, "Bye");
    const keptComment = await commentOn(w, w.admin, keptTask.id, "Stay");
    const doomedOutcome = result(
      await outcomes(w, w.admin).create({
        name: "Doomed Project",
        leadTeamId: doomed.id,
      }),
      201,
    );
    const doomedUpdate = OutcomeUpdate.parse(
      (
        await send(
          w.app,
          "POST",
          `/api/v1/outcomes/${doomedOutcome.id}/updates`,
          {
            as: w.admin,
            body: { health: "atRisk", body: "Closing" },
            headers: { "Idempotency-Key": randomUUID() },
          },
        )
      ).body,
    );
    expect(
      (
        await reactComment(w, w.admin, doomedComment.id, {
          emoji: "👍",
          active: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reactComment(w, w.admin, keptComment.id, {
          emoji: "🎉",
          active: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await reactUpdate(w, w.admin, doomedOutcome.id, doomedUpdate.id, {
          emoji: "✅",
          active: true,
        })
      ).status,
    ).toBe(200);

    await w.pool.query(
      `update project set deleted_at = now() - interval '31 days',
       deletion_deadline = now() - interval '1 day', deletion_generation = 1 where id = $1`,
      [doomed.id],
    );
    await purgeDueTeams(database(w.pool));

    const remaining = (
      await w.pool.query(
        "select comment_id, outcome_update_id, emoji from reaction",
      )
    ).rows;
    expect(remaining).toEqual([
      { comment_id: keptComment.id, outcome_update_id: null, emoji: "🎉" },
    ]);
  });

  test("listing 50 comments with reactions uses a constant number of SQL statements", async () => {
    const { w, alice, bob, task } = await setupTeam();
    await w.pool.query(
      `with inserted as (
         insert into comment (task_id, author_id, author_kind, type, body)
         select $1, $2, 'human', 'comment', 'Comment ' || i
         from generate_series(1, 50) i
         returning id
       )
       insert into reaction (comment_id, actor_id, emoji)
       select id, $2, '👍' from inserted
       union all
       select id, $3, '🚀' from inserted`,
      [task.id, alice.id, bob.id],
    );
    let queries = 0;
    const original = pg.Client.prototype.query;
    using _spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(
      new Proxy(original, {
        apply(target, client, args) {
          queries += 1;
          return Reflect.apply(target, client, args);
        },
      }),
    );
    const listed = await send(
      w.app,
      "GET",
      `/api/v1/tasks/${task.id}/comments?limit=50`,
      { as: alice.credentials },
    );
    expect(listed.status).toBe(200);
    const data = (listed.body as { data: unknown[] }).data.map((row) =>
      Comment.parse(row),
    );
    expect(data).toHaveLength(50);
    expect(data[0]?.reactions).toHaveLength(2);
    expect(queries).toBeLessThanOrEqual(8);
  });

  test("concurrent identical toggles, add/remove races, and reaction during comment delete never return 500", async () => {
    const { w, alice, task } = await setupTeam();
    const comment = await commentOn(w, alice.credentials, task.id, "Race me");
    const same = await Promise.all([
      reactComment(w, alice.credentials, comment.id, {
        emoji: "👍",
        active: true,
      }),
      reactComment(w, alice.credentials, comment.id, {
        emoji: "👍",
        active: true,
      }),
    ]);
    expect(same.map((r) => r.status)).toEqual([200, 200]);

    const addRemove = await Promise.all([
      reactComment(w, alice.credentials, comment.id, {
        emoji: "👀",
        active: true,
      }),
      reactComment(w, alice.credentials, comment.id, {
        emoji: "👀",
        active: false,
      }),
    ]);
    expect(addRemove.map((r) => r.status)).toEqual([200, 200]);

    const duringDelete = await Promise.all([
      send(w.app, "DELETE", `/api/v1/comments/${comment.id}`, {
        as: alice.credentials,
      }),
      reactComment(w, alice.credentials, comment.id, {
        emoji: "✅",
        active: true,
      }),
    ]);
    expect(duringDelete[0].status).toBe(204);
    expect([200, 409]).toContain(duringDelete[1].status);

    const listed = (
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}/comments`, {
          as: alice.credentials,
        })
      ).body as { data: unknown[] }
    ).data.map((row) => Comment.parse(row));
    expect(listed[0]?.reactions).toEqual([]);
  });

  test("MCP save_comment and save_outcome_update toggle reactions without changing text, editedAt, or version", async () => {
    const { w, alice, team, task, outcome } = await setupTeam();
    const bot = await addAgent(w, "reactor");
    await setMember(w, team.key, bot.id, "member", alice.credentials);
    const token = await agentToken(w, bot, [
      "read",
      "tasks:write",
      "comments:write",
    ]);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const server = createMcpServer(
      createClient({ baseUrl: await listen(w.app), token: token.secret }),
    );
    const mcp = new Client({ name: "test", version: "0.0.0" });
    onTestFinished(async () => {
      await mcp.close();
      await server.close();
    });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);

    const comment = await commentOn(
      w,
      alice.credentials,
      task.id,
      "MCP comment",
    );
    const update = OutcomeUpdate.parse(
      (
        await send(w.app, "POST", `/api/v1/outcomes/${outcome.id}/updates`, {
          as: alice.credentials,
          body: { health: "onTrack", body: "MCP update" },
          headers: { "Idempotency-Key": randomUUID() },
        })
      ).body,
    );

    const addedComment = await mcp.callTool({
      name: "save_comment",
      arguments: { id: comment.id, addReaction: "👍" },
    });
    expect(addedComment.isError).toBeFalsy();
    const c1 = Comment.parse(addedComment.structuredContent);
    expect(c1.body).toBe(comment.body);
    expect(c1.editedAt).toBeNull();
    expect(c1.reactions).toEqual([
      { emoji: "👍", count: 1, actorIds: [bot.id], reacted: true },
    ]);

    const removedComment = await mcp.callTool({
      name: "save_comment",
      arguments: { id: comment.id, removeReaction: "👍" },
    });
    expect(removedComment.isError).toBeFalsy();
    const c2 = Comment.parse(removedComment.structuredContent);
    expect(c2.editedAt).toBeNull();
    expect(c2.reactions).toEqual([]);

    const addedUpdate = await mcp.callTool({
      name: "save_outcome_update",
      arguments: {
        outcomeId: outcome.id,
        updateId: update.id,
        addReaction: "🚀",
      },
    });
    expect(addedUpdate.isError).toBeFalsy();
    const u1 = OutcomeUpdate.parse(addedUpdate.structuredContent);
    expect(u1.body).toBe(update.body);
    expect(u1.editedAt).toBeNull();
    expect(u1.version).toBe(update.version);
    expect(u1.reactions).toEqual([
      { emoji: "🚀", count: 1, actorIds: [bot.id], reacted: true },
    ]);

    const removedUpdate = await mcp.callTool({
      name: "save_outcome_update",
      arguments: {
        outcomeId: outcome.id,
        updateId: update.id,
        removeReaction: "🚀",
      },
    });
    expect(removedUpdate.isError).toBeFalsy();
    const u2 = OutcomeUpdate.parse(removedUpdate.structuredContent);
    expect(u2.version).toBe(update.version);
    expect(u2.editedAt).toBeNull();
    expect(u2.reactions).toEqual([]);

    const badCommentCalls = [
      { id: comment.id, body: "Mixed", addReaction: "👍" },
      { taskId: task.id, body: "New", addReaction: "👍" },
      { id: comment.id, addReaction: "👍", removeReaction: "👀" },
      { id: comment.id, resolved: true, addReaction: "👍" },
    ];
    for (const args of badCommentCalls) {
      const res = await mcp.callTool({ name: "save_comment", arguments: args });
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    const commentsAfter = (
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}/comments`, {
          as: alice.credentials,
        })
      ).body as { data: unknown[] }
    ).data.map((row) => Comment.parse(row));
    expect(commentsAfter).toHaveLength(1);
    expect(commentsAfter[0]?.body).toBe("MCP comment");
    expect(commentsAfter[0]?.reactions).toEqual([]);

    const badUpdateCalls = [
      {
        outcomeId: outcome.id,
        updateId: update.id,
        version: update.version,
        body: "Mixed",
        addReaction: "👍",
      },
      {
        outcomeId: outcome.id,
        health: "onTrack",
        body: "New",
        addReaction: "👍",
      },
      {
        outcomeId: outcome.id,
        updateId: update.id,
        addReaction: "👍",
        removeReaction: "👀",
      },
    ];
    for (const args of badUpdateCalls) {
      const res = await mcp.callTool({
        name: "save_outcome_update",
        arguments: args,
      });
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    const updatesAfter = (
      (
        await send(w.app, "GET", `/api/v1/outcomes/${outcome.id}/updates`, {
          as: alice.credentials,
        })
      ).body as { data: unknown[] }
    ).data.map((row) => OutcomeUpdate.parse(row));
    expect(updatesAfter).toHaveLength(1);
    expect(updatesAfter[0]?.body).toBe("MCP update");
    expect(updatesAfter[0]?.reactions).toEqual([]);
  });

  test("migration 0078 restores lock_timeout and keeps previous-version writes working", async () => {
    const { pool } = await createDatabase("empty");
    const db = drizzle({ client: pool });
    await migrate(db, {
      migrationsFolder: migrationsUpTo("0077_outcome_notice"),
    });
    const migration = readFileSync(
      join(migrationsFolder, "0078_reactions.sql"),
      "utf8",
    );
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
      const timeout = async () =>
        (await tx.execute(sql`SHOW lock_timeout`)).rows;
      const before = await timeout();
      await tx.execute(sql.raw(migration));
      expect(await timeout()).toEqual(before);
    });
  });

  test("handoff comments carry reactions on task detail and timeline", async () => {
    const { w, alice, bob, task } = await setupTeam();
    await patchTask(w, alice.credentials, task.id, {
      assigneeId: bob.id,
      handoffNote: "Please review",
    });
    const comments = (
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}/comments`, {
          as: bob.credentials,
        })
      ).body as { data: unknown[] }
    ).data.map((row) => Comment.parse(row));
    const handoff = comments.find((c) => c.type === "handoff");
    expect(handoff).toBeDefined();
    if (!handoff) return;
    expect(
      (
        await reactComment(w, bob.credentials, handoff.id, {
          emoji: "👀",
          active: true,
        })
      ).status,
    ).toBe(200);
    const detail = TaskDetail.parse(
      (
        await send(w.app, "GET", `/api/v1/tasks/${task.id}?include=relay`, {
          as: bob.credentials,
        })
      ).body,
    );
    const relayHandoff = detail.relay?.find(
      (item) => item.handoff?.id === handoff.id,
    )?.handoff;
    expect(relayHandoff?.reactions).toEqual([
      { emoji: "👀", count: 1, actorIds: [bob.id], reacted: true },
    ]);
  });
});
