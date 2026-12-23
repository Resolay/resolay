ALTER TABLE "event" ADD COLUMN "connection" jsonb;--> statement-breakpoint
CREATE INDEX "event_connection" ON "event" USING btree ("seq") WHERE "event"."connection" IS NOT NULL;