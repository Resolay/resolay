CREATE TABLE "agent" (
	"actor_id" uuid PRIMARY KEY NOT NULL,
	"kind" "actor_kind" DEFAULT 'agent' NOT NULL,
	"owner_id" uuid NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	CONSTRAINT "agent_is_agent" CHECK ("agent"."kind" = 'agent')
);
--> statement-breakpoint
ALTER TABLE "api_token" ADD COLUMN "kind" "actor_kind" DEFAULT 'human' NOT NULL;--> statement-breakpoint
ALTER TABLE "api_token" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
UPDATE "event" SET "data" = jsonb_set("data", '{object,actor,ownerId}', 'null'::jsonb) WHERE "type" IN ('project.member_added', 'project.member_updated', 'project.member_removed');--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_owner_id_app_user_actor_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_actor" FOREIGN KEY ("actor_id","kind") REFERENCES "public"."actor"("id","kind") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_owner" ON "agent" USING btree ("owner_id");--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_actor_kind" FOREIGN KEY ("actor_id","kind") REFERENCES "public"."actor"("id","kind") ON DELETE no action ON UPDATE no action;