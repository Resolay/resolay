CREATE TABLE "connection_event" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" uuid NOT NULL,
	"actor_kind" "actor_kind" NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"task_id" uuid,
	"connection" jsonb NOT NULL,
	CONSTRAINT "connection_event_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE INDEX "connection_event_occurred_at" ON "connection_event" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "connection_event_task" ON "connection_event" USING btree ("task_id","seq") WHERE "connection_event"."task_id" IS NOT NULL;