CREATE TABLE "outcome_notice" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"outcome_update_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"read_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	CONSTRAINT "outcome_notice_user_update" UNIQUE("user_id","outcome_update_id"),
	CONSTRAINT "outcome_notice_kind" CHECK ("outcome_notice"."kind" IN ('mention', 'posted'))
);
--> statement-breakpoint
ALTER TABLE "outcome_notice" ADD CONSTRAINT "outcome_notice_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outcome_notice" ADD CONSTRAINT "outcome_notice_outcome_update_id_outcome_update_id_fk" FOREIGN KEY ("outcome_update_id") REFERENCES "public"."outcome_update"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outcome_notice_user_active" ON "outcome_notice" USING btree ("user_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "outcome_notice"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "outcome_notice_update" ON "outcome_notice" USING btree ("outcome_update_id");