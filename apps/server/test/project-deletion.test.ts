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
  "notification_email.notification_ids": "remove",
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

test("team references without foreign keys still name existing columns", async () => {
  const { pool } = await createDatabase();
  const columns = Object.keys(referencesWithoutForeignKeys).sort();
  const result = await pool.query<{ name: string }>(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name || '.' || column_name = ANY($1)`,
    [columns],
  );
  expect(result.rows.map(({ name }) => name).sort()).toEqual(columns);
});
