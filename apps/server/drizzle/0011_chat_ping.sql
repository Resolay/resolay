CREATE TABLE "chat_ping" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "chat_ping_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"integration_id" uuid NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" smallint,
	"last_error" text,
	CONSTRAINT "chat_ping_state" CHECK ("chat_ping"."state" IN ('pending', 'succeeded', 'dead'))
);
--> statement-breakpoint
ALTER TABLE "chat_ping" ADD CONSTRAINT "chat_ping_integration_id_chat_integration_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."chat_integration"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_ping_due" ON "chat_ping" USING btree ("next_attempt_at") WHERE "chat_ping"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "chat_ping_integration" ON "chat_ping" USING btree ("integration_id");