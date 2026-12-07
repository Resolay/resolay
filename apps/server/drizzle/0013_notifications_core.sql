CREATE TABLE "notification" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"event_seq" bigint NOT NULL,
	"type" text NOT NULL,
	"task_id" uuid NOT NULL,
	"comment_id" uuid,
	"actor_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"read_at" timestamp with time zone,
	"snoozed_until_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"emailed_at" timestamp with time zone,
	CONSTRAINT "notification_user_event" UNIQUE("user_id","event_seq"),
	CONSTRAINT "notification_type" CHECK ("notification"."type" IN ('taskAssignedToYou', 'taskDelegatedToYou', 'taskReturnedToYou', 'taskUnassignedFromYou', 'taskMention', 'taskCommentMention', 'taskNewComment', 'taskStatusChanged', 'taskPriorityUrgent', 'taskUnblocked'))
);
--> statement-breakpoint
CREATE TABLE "notification_fanout" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"fanout_seq" bigint NOT NULL,
	CONSTRAINT "notification_fanout_singleton" CHECK ("notification_fanout"."id")
);
--> statement-breakpoint
CREATE TABLE "notification_settings" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"category_preferences" jsonb NOT NULL,
	"channel_preferences" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_subscriber" (
	"task_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_subscriber_task_id_user_id_pk" PRIMARY KEY("task_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "notifications" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_comment_id_comment_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."comment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_actor_id_actor_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_subscriber" ADD CONSTRAINT "task_subscriber_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_subscriber" ADD CONSTRAINT "task_subscriber_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_group" ON "notification" USING btree ("user_id","task_id","event_seq") WHERE "notification"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "notification_unemailed" ON "notification" USING btree ("user_id","created_at") WHERE "notification"."read_at" IS NULL AND "notification"."emailed_at" IS NULL AND "notification"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_subscriber_user" ON "task_subscriber" USING btree ("user_id");--> statement-breakpoint
INSERT INTO "notification_fanout" ("fanout_seq") VALUES (coalesce((SELECT "last_seq" FROM "event_log_head"), 0));