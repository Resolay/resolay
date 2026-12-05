CREATE TYPE "public"."actor_kind" AS ENUM('human', 'agent', 'system');--> statement-breakpoint
CREATE TABLE "actor" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" "actor_kind" NOT NULL,
	"handle" text NOT NULL,
	"display_name" text NOT NULL,
	"avatar_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deactivated_at" timestamp with time zone,
	CONSTRAINT "actor_handle_unique" UNIQUE("handle"),
	CONSTRAINT "actor_id_kind" UNIQUE("id","kind"),
	CONSTRAINT "actor_handle_format" CHECK ("actor"."handle" ~ '^[a-z0-9][a-z0-9_-]{0,38}$')
);
--> statement-breakpoint
CREATE TABLE "api_token" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"actor_id" uuid NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"hash" "bytea" NOT NULL,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "api_token_hash_unique" UNIQUE("hash"),
	CONSTRAINT "api_token_known_scopes" CHECK ("api_token"."scopes" <@ ARRAY['read', 'tasks:write', 'comments:write', 'webhooks:manage', 'admin']::text[])
);
--> statement-breakpoint
CREATE TABLE "app_user" (
	"actor_id" uuid PRIMARY KEY NOT NULL,
	"kind" "actor_kind" DEFAULT 'human' NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"password_hash" text,
	"break_glass" boolean DEFAULT false NOT NULL,
	CONSTRAINT "app_user_email_unique" UNIQUE("email"),
	CONSTRAINT "app_user_actor_break_glass" UNIQUE("actor_id","break_glass"),
	CONSTRAINT "app_user_is_human" CHECK ("app_user"."kind" = 'human'),
	CONSTRAINT "app_user_email_lowercase" CHECK ("app_user"."email" = lower("app_user"."email")),
	CONSTRAINT "app_user_role" CHECK ("app_user"."role" IN ('admin', 'member')),
	CONSTRAINT "app_user_break_glass_is_password_admin" CHECK (NOT "app_user"."break_glass" OR ("app_user"."role" = 'admin' AND "app_user"."password_hash" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "auth_audit" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" uuid,
	"provider_id" uuid,
	"action" text NOT NULL,
	"outcome" text NOT NULL,
	"ip" "inet",
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invite" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	CONSTRAINT "invite_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "invite_email_lowercase" CHECK ("invite"."email" = lower("invite"."email")),
	CONSTRAINT "invite_role" CHECK ("invite"."role" IN ('admin', 'member'))
);
--> statement-breakpoint
CREATE TABLE "setup_token" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"token_hash" "bytea" NOT NULL,
	CONSTRAINT "setup_token_singleton" CHECK ("setup_token"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "web_session" (
	"id_hash" "bytea" PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ip" "inet",
	"user_agent" text
);
--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_actor_id_actor_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_user" ADD CONSTRAINT "app_user_actor" FOREIGN KEY ("actor_id","kind") REFERENCES "public"."actor"("id","kind") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite" ADD CONSTRAINT "invite_created_by_app_user_actor_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_session" ADD CONSTRAINT "web_session_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "actor_one_system" ON "actor" USING btree ("kind") WHERE "actor"."kind" = 'system';--> statement-breakpoint
CREATE INDEX "api_token_actor" ON "api_token" USING btree ("actor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "app_user_one_break_glass" ON "app_user" USING btree ("break_glass") WHERE "app_user"."break_glass";--> statement-breakpoint
CREATE INDEX "auth_audit_action_at" ON "auth_audit" USING btree ("action","at");--> statement-breakpoint
CREATE INDEX "web_session_user" ON "web_session" USING btree ("user_id");