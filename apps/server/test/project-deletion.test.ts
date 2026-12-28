import { expect, test } from "vitest";
import type { ProjectDeletionState } from "../src/db/schema.ts";
import { createDatabase } from "./database.ts";

const allowedTimes = {
  active: 0b0000,
  deleted: 0b1100,
  removing: 0b1110,
  removed: 0b1111,
} satisfies Record<ProjectDeletionState, number>;

test("the database accepts exactly the four team deletion states", async () => {
  const { pool } = await createDatabase();
  await pool.query(
    "INSERT INTO project_key (key, project_id) VALUES ('ENG', uuidv7())",
  );
  await pool.query(
    "INSERT INTO project (id, key, name) SELECT project_id, key, 'Engineering' FROM project_key",
  );
  const readState = () =>
    pool.query(
      `SELECT deleted_at, deletion_deadline, removal_started_at, removal_finished_at,
              deletion_generation, skip_delivery_through_seq FROM project`,
    );
  const active = {
    deleted_at: null,
    deletion_deadline: null,
    removal_started_at: null,
    removal_finished_at: null,
    deletion_generation: 0,
    skip_delivery_through_seq: "0",
  };
  expect((await readState()).rows).toEqual([active]);

  const {
    rows: [times],
  } = await pool.query<{
    deleted: Date;
    deadline: Date;
  }>("SELECT now() AS deleted, now() + interval '720 hours' AS deadline");
  if (!times) throw new Error("Database did not return deletion times");
  const { deleted, deadline } = times;
  const setTimes = (timestamps: Array<Date | null>) =>
    pool.query(
      `UPDATE project SET deleted_at = $1, deletion_deadline = $2,
                          removal_started_at = $3, removal_finished_at = $4`,
      timestamps,
    );
  for (let mask = 0; mask < 16; mask++) {
    const update = setTimes(
      [deleted, deadline, deadline, deadline].map((time, i) =>
        mask & (0b1000 >> i) ? time : null,
      ),
    );
    const assertion = expect(update, `timestamp mask ${mask.toString(2)}`);
    if (Object.values(allowedTimes).includes(mask)) {
      await assertion.resolves.toMatchObject({ rowCount: 1 });
    } else {
      await assertion.rejects.toMatchObject({
        code: "23514",
        constraint: "project_deletion_times",
      });
    }
  }
  for (const invalid of [
    [deadline, deleted, null, null],
    [deleted, deleted, null, null],
    [deleted, deadline, deadline, deleted],
  ]) {
    await expect(setTimes(invalid)).rejects.toMatchObject({
      code: "23514",
      constraint: "project_deletion_times",
    });
  }
  for (const update of [
    "SET deletion_generation = -1",
    "SET skip_delivery_through_seq = -1",
  ]) {
    await expect(pool.query(`UPDATE project ${update}`)).rejects.toMatchObject({
      code: "23514",
      constraint: "project_deletion_counters",
    });
  }

  await setTimes([deleted, deadline, null, null]);
  await pool.query(
    "UPDATE project SET deletion_generation = 1, skip_delivery_through_seq = 10",
  );
  await setTimes([null, null, null, null]);
  expect((await readState()).rows).toEqual([
    { ...active, deletion_generation: 1, skip_delivery_through_seq: "10" },
  ]);
});

type Removal = "keep" | "hide" | "remove" | "cascade";

const foreignKeys = {
  "chat_delivery.integration_id -> chat_integration.id": "cascade",
  "chat_integration.project_id -> project.id": "cascade",
  "chat_ping.integration_id -> chat_integration.id": "cascade",
  "comment.change_id -> task_change.id": "remove",
  "comment.parent_id -> comment.id": "remove",
  "comment.task_id -> comment.task_id": "remove",
  "comment.task_id -> task.id": "remove",
  "comment.task_id -> task_change.task_id": "remove",
  "dependency.blocked_id -> task.id": "remove",
  "dependency.blocker_id -> task.id": "remove",
  "favorite.outcome_id -> outcome.id": "cascade",
  "favorite.task_id -> task.id": "cascade",
  "favorite.team_id -> project.id": "cascade",
  "favorite.view_id -> saved_view.id": "cascade",
  "label.group_id -> label_group.id": "remove",
  "label.project_id -> project.id": "remove",
  "label_group.project_id -> project.id": "remove",
  "notification.comment_id -> comment.id": "remove",
  "notification.task_id -> task.id": "cascade",
  "outcome.id -> outcome_team.outcome_id": "keep",
  "outcome.lead_team_id -> outcome_team.team_id": "remove",
  "outcome_team.outcome_id -> outcome.id": "remove",
  "outcome_team.team_id -> project.id": "remove",
  "project.id -> project_key.project_id": "remove",
  "project.key -> project_key.key": "remove",
  "project_member.project_id -> project.id": "remove",
  "push_delivery.notification_id -> notification.id": "cascade",
  "removed_pull_request.task_id -> task.id": "remove",
  "saved_view.project_id -> project.id": "remove",
  "status.project_id -> project.id": "remove",
  "task.id -> task_alias.task_id": "remove",
  "task.number -> task_alias.number": "remove",
  "task.outcome_id -> outcome_team.outcome_id": "remove",
  "task.parent_id -> task.id": "remove",
  "task.project_id -> outcome_team.team_id": "remove",
  "task.project_id -> project.id": "remove",
  "task.project_id -> status.project_id": "remove",
  "task.project_id -> task_alias.project_id": "remove",
  "task.status_id -> status.id": "remove",
  "task_alias.project_id -> project.id": "remove",
  "task_change.task_id -> task.id": "remove",
  "task_label.group_id -> label_group.id": "remove",
  "task_label.label_id -> label.id": "remove",
  "task_label.task_id -> task.id": "remove",
  "task_pull_request.task_id -> task.id": "remove",
  "task_subscriber.task_id -> task.id": "cascade",
  "task_template.team_id -> project.id": "remove",
  "team_pull_request_status.project_id -> project.id": "remove",
  "team_pull_request_status.project_id -> status.project_id": "cascade",
  "team_pull_request_status.status_id -> status.id": "cascade",
  "view_display.view_id -> saved_view.id": "cascade",
  "view_preferences.project_id -> project.id": "remove",
  "webhook_delivery.subscription_id -> webhook_subscription.id": "cascade",
  "webhook_subscription.team_id -> project.id": "remove",
} satisfies Record<string, Removal>;

const referencesWithoutForeignKeys = {
  "auth_audit.detail": "keep",
  "chat_delivery.event_seq": "remove",
  "chat_integration.fanout_seq": "keep",
  "connection_event.event_id": "keep",
  "connection_event.subject_id": "hide",
  "connection_event.task_id": "hide",
  "event.data": "hide",
  "event.notifications": "hide",
  "event.project_id": "hide",
  "event.subject_id": "hide",
  "event.task_id": "hide",
  "event_log_head.last_seq": "keep",
  "idempotency_key.response_body": "remove",
  "notification.event_seq": "cascade",
  "notification_fanout.fanout_seq": "keep",
  "project.skip_delivery_through_seq": "remove",
  "project_key.project_id": "keep",
  "push_delivery.event_seq": "cascade",
  "saved_view.filter": "keep",
  "task_alias.task_id": "keep",
  "task_change.changes": "keep",
  "webhook_delivery.event_seq": "remove",
  "webhook_delivery.prev_seq": "remove",
  "webhook_subscription.event_filter": "keep",
  "webhook_subscription.fanout_seq": "keep",
  "webhook_subscription.last_matched_seq": "keep",
} satisfies Record<string, Removal>;

test("every foreign key into team data has a removal decision", async () => {
  const { pool } = await createDatabase();
  const { rows } = await pool.query<{ reference: string; cascades: boolean }>(
    `SELECT concat_ws('.', nullif(source_schema.nspname, 'public'), source.relname, source_col.attname)
              || ' -> ' || target.relname || '.' || target_col.attname AS reference,
            fk.confdeltype = 'c' AS cascades
       FROM pg_constraint AS fk
       JOIN pg_class AS source ON source.oid = fk.conrelid
       JOIN pg_namespace AS source_schema ON source_schema.oid = source.relnamespace
       JOIN pg_class AS target ON target.oid = fk.confrelid
       CROSS JOIN LATERAL unnest(fk.conkey, fk.confkey) AS pair(source_num, target_num)
       JOIN pg_attribute AS source_col ON source_col.attrelid = source.oid AND source_col.attnum = pair.source_num
       JOIN pg_attribute AS target_col ON target_col.attrelid = target.oid AND target_col.attnum = pair.target_num
      WHERE fk.contype = 'f' AND target.relnamespace = 'public'::regnamespace
        AND target.relname IN ('chat_integration', 'comment', 'label', 'label_group',
          'notification', 'outcome', 'outcome_team', 'project', 'project_key',
          'saved_view', 'status', 'task', 'task_alias', 'task_change', 'webhook_subscription')`,
  );
  expect(
    rows.map(({ reference }) => reference).sort(),
    "For each new reference, decide whether team removal should keep, hide, remove, or cascade it. Drop decisions for references that are gone.",
  ).toEqual(Object.keys(foreignKeys).sort());
  expect(
    rows
      .filter(({ cascades }) => cascades)
      .map(({ reference }) => reference)
      .sort(),
    "Match cascade decisions to the database foreign keys.",
  ).toEqual(
    Object.entries(foreignKeys)
      .filter(([, removal]) => removal === "cascade")
      .map(([reference]) => reference)
      .sort(),
  );

  const columns = Object.keys(referencesWithoutForeignKeys).sort();
  const result = await pool.query<{ name: string }>(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name || '.' || column_name = ANY($1)`,
    [columns],
  );
  expect(result.rows.map(({ name }) => name).sort()).toEqual(columns);
});
