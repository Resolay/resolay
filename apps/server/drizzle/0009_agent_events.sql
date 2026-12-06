ALTER TABLE "event" ADD COLUMN "involved_actor_ids" uuid[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD COLUMN "owner_kind" "actor_kind";--> statement-breakpoint
UPDATE "webhook_subscription" SET "owner_kind" = "actor"."kind" FROM "actor" WHERE "actor"."id" = "webhook_subscription"."owner_id";--> statement-breakpoint
ALTER TABLE "webhook_subscription" ALTER COLUMN "owner_kind" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD CONSTRAINT "webhook_subscription_owner_kind" FOREIGN KEY ("owner_id","owner_kind") REFERENCES "public"."actor"("id","kind") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_subscription_one_per_agent" ON "webhook_subscription" USING btree ("owner_id") WHERE "webhook_subscription"."owner_kind" = 'agent';
