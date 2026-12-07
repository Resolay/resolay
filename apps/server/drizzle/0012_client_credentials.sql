DELETE FROM "api_token" WHERE "kind" = 'agent';--> statement-breakpoint
ALTER TABLE "api_token" ALTER COLUMN "name" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "agent" ADD COLUMN "client_secret_hash" "bytea";--> statement-breakpoint
ALTER TABLE "agent" ADD COLUMN "client_secret_created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "agent" SET "client_id" = replace(gen_random_uuid()::text, '-', ''), "client_secret_hash" = sha256(uuid_send(gen_random_uuid()));--> statement-breakpoint
ALTER TABLE "agent" ALTER COLUMN "client_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "agent" ALTER COLUMN "client_secret_hash" SET NOT NULL;--> statement-breakpoint
UPDATE "event" SET "data" = jsonb_set(jsonb_set("data", '{object,clientId}', to_jsonb("agent"."client_id")), '{object,clientSecretCreatedAt}', to_jsonb(to_char("agent"."client_secret_created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) FROM "agent" WHERE "event"."type" IN ('actor.created', 'actor.updated', 'actor.deactivated') AND "event"."data"->'object'->>'id' = "agent"."actor_id"::text;--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_client_id_unique" UNIQUE("client_id");--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_client_secret_hash_unique" UNIQUE("client_secret_hash");--> statement-breakpoint
ALTER TABLE "agent" ADD CONSTRAINT "agent_client_id_format" CHECK ("agent"."client_id" ~ '^[0-9a-f]{32}$');--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_named_only_when_personal" CHECK (("api_token"."kind" = 'human') = ("api_token"."name" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_agent_token_expires" CHECK ("api_token"."kind" = 'human' OR "api_token"."expires_at" IS NOT NULL);
