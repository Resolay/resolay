import pg from "pg";
import { expect } from "vitest";
import type { Workspace } from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";

const lock = "SELECT FROM project WHERE id = $1 FOR UPDATE";
const hide =
  "UPDATE project SET deleted_at = now(), deletion_deadline = now() + interval '720 hours' WHERE id = $1";
const restore =
  "UPDATE project SET deleted_at = NULL, deletion_deadline = NULL WHERE id = $1";

const tables = [
  "project",
  "project_key",
  "project_member",
  "status",
  "task_template",
  "label_group",
  "label",
  "task_label",
  "task",
  "task_change",
  "task_alias",
  "task_pull_request",
  "dependency",
  "comment",
  "task_subscriber",
  "outcome",
  "outcome_team",
  "outcome_update",
  "view_preferences",
  "saved_view",
  "favorite",
  "chat_integration",
  "chat_ping",
  "webhook_subscription",
  "webhook_delivery",
  "event",
];

async function snapshot({ pool }: Workspace) {
  const { rows } = await pool.query(
    tables
      .map(
        (table) =>
          `SELECT '${table}' AS name, md5(string_agg(r::text, ',' ORDER BY r::text)) AS contents FROM ${table} r`,
      )
      .join(" UNION ALL "),
  );
  return rows;
}

export async function raceDeletion<T>(
  workspace: Workspace,
  teamId: string,
  request: (deleted: boolean) => Promise<T>,
  check: (answer: T, deleted: boolean) => void,
) {
  const before = await snapshot(workspace);
  const deletion = await heldTransaction(workspace);
  await deletion.query(lock, [teamId]);
  await deletion.query(hide, [teamId]);
  const pending = request(true);
  settledBeforeTeardown(pending);
  await untilWaitingOnALock(workspace, {
    waiters: [pending],
    blockedBy: deletion.pid,
  });
  await deletion.end("COMMIT");
  check(await pending, true);
  await workspace.pool.query(restore, [teamId]);
  expect(await snapshot(workspace)).toEqual(before);

  const later = await heldTransaction(workspace);
  let changed = false;
  const commit = holdQuery(
    workspace,
    (text) => {
      const table = /^\s*(?:insert into|update|delete from) "?(\w+)/i.exec(
        text,
      )?.[1];
      if (table && tables.includes(table)) changed = true;
      return changed && text.toLowerCase() === "commit";
    },
    pg.Client.prototype,
  );
  const writing = request(false);
  settledBeforeTeardown(writing);
  await Promise.race([
    commit.queried,
    writing.then((answer) => {
      check(answer, false);
      throw new Error("The write finished before the commit barrier");
    }),
  ]);
  const waiting = later.query(lock, [teamId]);
  settledBeforeTeardown(waiting);
  await untilWaitingOnALock(workspace, { waiters: [waiting] });
  commit.resume();
  await waiting;
  check(await writing, false);
  await later.query(hide, [teamId]);
  await later.end("COMMIT");
  await workspace.pool.query(restore, [teamId]);
  expect(await snapshot(workspace)).not.toEqual(before);
}
