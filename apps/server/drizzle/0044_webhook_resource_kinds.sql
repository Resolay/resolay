ALTER TABLE "webhook_subscription" RENAME COLUMN "filter" TO "event_filter";--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD COLUMN "resource" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD COLUMN "team_id" uuid;--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD CONSTRAINT "webhook_subscription_team_id_project_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD CONSTRAINT "webhook_subscription_resource" CHECK ("webhook_subscription"."resource" IN ('legacy', 'team', 'workspace'));--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD CONSTRAINT "webhook_subscription_team_resource_has_team" CHECK (("webhook_subscription"."resource" = 'team') = ("webhook_subscription"."team_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "webhook_subscription" ADD CONSTRAINT "webhook_subscription_agent_is_legacy" CHECK ("webhook_subscription"."owner_kind" <> 'agent' OR "webhook_subscription"."resource" = 'legacy');