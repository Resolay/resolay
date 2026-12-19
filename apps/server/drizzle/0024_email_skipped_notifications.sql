CREATE TABLE "instance_email" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"configured" boolean NOT NULL,
	CONSTRAINT "instance_email_singleton" CHECK ("instance_email"."id")
);
--> statement-breakpoint
DROP INDEX "notification_unemailed";--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "email_skipped_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "notification_unemailed" ON "notification" USING btree ("user_id","created_at") WHERE "notification"."read_at" IS NULL AND "notification"."emailed_at" IS NULL AND "notification"."email_skipped_at" IS NULL AND "notification"."archived_at" IS NULL;