ALTER TABLE "project"
  ADD COLUMN "deleted_at" timestamptz,
  ADD COLUMN "deletion_deadline" timestamptz,
  ADD COLUMN "removal_started_at" timestamptz,
  ADD COLUMN "removal_finished_at" timestamptz,
  ADD COLUMN "deletion_generation" integer DEFAULT 0 NOT NULL,
  ADD COLUMN "skip_delivery_through_seq" bigint DEFAULT 0 NOT NULL,
  ADD CONSTRAINT "project_deletion_times" CHECK (
    (deleted_at IS NULL) = (deletion_deadline IS NULL)
    AND (deleted_at IS NULL OR deletion_deadline > deleted_at)
    AND (removal_started_at IS NULL OR deleted_at IS NOT NULL)
    AND (removal_finished_at IS NULL OR (
      removal_started_at IS NOT NULL AND removal_finished_at >= removal_started_at
    ))
  ),
  ADD CONSTRAINT "project_deletion_counters" CHECK (
    deletion_generation >= 0 AND skip_delivery_through_seq >= 0
  );
--> statement-breakpoint
CREATE INDEX "project_pending_deletion_deadline" ON "project" ("deletion_deadline")
  WHERE deletion_deadline IS NOT NULL AND removal_finished_at IS NULL;
