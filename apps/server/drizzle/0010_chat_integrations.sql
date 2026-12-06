CREATE TABLE "chat_delivery" (
	"integration_id" uuid NOT NULL,
	"event_seq" bigint NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" smallint,
	"last_error" text,
	CONSTRAINT "chat_delivery_integration_id_event_seq_pk" PRIMARY KEY("integration_id","event_seq"),
	CONSTRAINT "chat_delivery_state" CHECK ("chat_delivery"."state" IN ('pending', 'succeeded', 'dead'))
);
--> statement-breakpoint
CREATE TABLE "chat_integration" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"target" text NOT NULL,
	"url" "bytea" NOT NULL,
	"url_hint" text NOT NULL,
	"project_id" uuid,
	"types" text[] DEFAULT '{}' NOT NULL,
	"user_id" uuid,
	"mentions" boolean,
	"created_by_id" uuid NOT NULL,
	"disabled_reason" text,
	"fanout_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_integration_target" CHECK ("chat_integration"."target" IN ('discord', 'slack')),
	CONSTRAINT "chat_integration_known_types" CHECK ("chat_integration"."types" <@ ARRAY['task.created', 'task.assigned', 'task.delegated', 'task.unblocked', 'task.children_resolved', 'task.updated', 'comment.created']::text[]),
	CONSTRAINT "chat_integration_disabled_reason" CHECK ("chat_integration"."disabled_reason" IN ('paused', 'gone', 'failing')),
	CONSTRAINT "chat_integration_project_or_user_scope" CHECK (("chat_integration"."project_id" IS NOT NULL AND "chat_integration"."user_id" IS NULL AND "chat_integration"."mentions" IS NULL) OR ("chat_integration"."project_id" IS NULL AND "chat_integration"."user_id" IS NOT NULL AND "chat_integration"."mentions" IS NOT NULL AND "chat_integration"."types" = '{}'))
);
--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "notifies_channel" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "notified_actor_ids" uuid[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_delivery" ADD CONSTRAINT "chat_delivery_integration_id_chat_integration_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."chat_integration"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_integration" ADD CONSTRAINT "chat_integration_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_integration" ADD CONSTRAINT "chat_integration_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_integration" ADD CONSTRAINT "chat_integration_created_by_id_actor_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_delivery_due" ON "chat_delivery" USING btree ("next_attempt_at") WHERE "chat_delivery"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "chat_integration_project" ON "chat_integration" USING btree ("project_id") WHERE "chat_integration"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "chat_integration_user" ON "chat_integration" USING btree ("user_id") WHERE "chat_integration"."user_id" IS NOT NULL;