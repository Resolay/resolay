ALTER TABLE "api_token" DROP CONSTRAINT "api_token_grant_is_human";--> statement-breakpoint
ALTER TABLE "api_token" DROP CONSTRAINT "api_token_grant_held_by_actor";--> statement-breakpoint
ALTER TABLE "oauth_grant" DROP CONSTRAINT "oauth_grant_id_user";--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD COLUMN "subject_id" uuid GENERATED ALWAYS AS (coalesce(agent_id, user_id)) STORED;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_id_subject" UNIQUE("id","subject_id");--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_grant_held_by_subject" FOREIGN KEY ("grant_id","actor_id") REFERENCES "public"."oauth_grant"("id","subject_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_agent_id_agent_actor_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agent"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_grant_agent" ON "oauth_grant" USING btree ("agent_id") WHERE "oauth_grant"."agent_id" IS NOT NULL;