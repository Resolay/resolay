CREATE TABLE "event" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"id" uuid DEFAULT uuidv7() NOT NULL,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" uuid NOT NULL,
	"actor_kind" "actor_kind" NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"task_id" uuid,
	"project_id" uuid,
	"data" jsonb NOT NULL,
	"schema_version" smallint DEFAULT 1 NOT NULL,
	CONSTRAINT "event_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "event_log_head" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "event_log_head_singleton" CHECK ("event_log_head"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "webhook_delivery" (
	"subscription_id" uuid NOT NULL,
	"event_seq" bigint NOT NULL,
	"prev_seq" bigint,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" smallint,
	"last_error" text,
	CONSTRAINT "webhook_delivery_subscription_id_event_seq_pk" PRIMARY KEY("subscription_id","event_seq"),
	CONSTRAINT "webhook_delivery_state" CHECK ("webhook_delivery"."state" IN ('pending', 'succeeded', 'dead'))
);
--> statement-breakpoint
CREATE TABLE "webhook_subscription" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner_id" uuid NOT NULL,
	"url" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"filter" jsonb NOT NULL,
	"signing_secret" "bytea" NOT NULL,
	"previous_secret" "bytea",
	"secret_rotated_at" timestamp with time zone,
	"disabled_reason" text,
	"fanout_seq" bigint NOT NULL,
	"last_matched_seq" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_subscription_disabled_reason" CHECK ("webhook_subscription"."disabled_reason" IN ('paused', 'gone', 'failing')),
	CONSTRAINT "webhook_subscription_previous_secret_has_rotation_time" CHECK ("webhook_subscription"."previous_secret" IS NULL OR "webhook_subscription"."secret_rotated_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "webhook_delivery" ADD CONSTRAINT "webhook_delivery_subscription_id_webhook_subscription_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."webhook_subscription"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD CONSTRAINT "webhook_subscription_owner_id_actor_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_occurred_at" ON "event" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "event_task" ON "event" USING btree ("task_id","seq") WHERE "event"."task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "webhook_delivery_due" ON "webhook_delivery" USING btree ("next_attempt_at") WHERE "webhook_delivery"."state" = 'pending';