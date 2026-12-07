CREATE TABLE "notification_email" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "notification_email_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" uuid NOT NULL,
	"notification_ids" uuid[] NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" smallint,
	"last_error" text,
	CONSTRAINT "notification_email_state" CHECK ("notification_email"."state" IN ('pending', 'succeeded', 'dead'))
);
--> statement-breakpoint
ALTER TABLE "notification_email" ADD CONSTRAINT "notification_email_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_email_due" ON "notification_email" USING btree ("next_attempt_at") WHERE "notification_email"."state" = 'pending';