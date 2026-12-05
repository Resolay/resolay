CREATE TABLE "identity_provider" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"preset" text NOT NULL,
	"protocol" text NOT NULL,
	"config" jsonb NOT NULL,
	"email_trust" text NOT NULL,
	"jit" jsonb NOT NULL,
	CONSTRAINT "identity_provider_slug_unique" UNIQUE("slug"),
	CONSTRAINT "identity_provider_slug_format" CHECK ("identity_provider"."slug" ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
	CONSTRAINT "identity_provider_protocol" CHECK ("identity_provider"."protocol" IN ('oidc', 'saml')),
	CONSTRAINT "identity_provider_email_trust" CHECK ("identity_provider"."email_trust" IN ('claim', 'always', 'never'))
);
--> statement-breakpoint
CREATE TABLE "user_identity" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"break_glass" boolean DEFAULT false NOT NULL,
	"provider_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"email_at_link" text,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone,
	CONSTRAINT "user_identity_provider_subject" UNIQUE("provider_id","subject"),
	CONSTRAINT "user_identity_never_break_glass" CHECK (NOT "user_identity"."break_glass"),
	CONSTRAINT "user_identity_email_lowercase" CHECK ("user_identity"."email_at_link" = lower("user_identity"."email_at_link"))
);
--> statement-breakpoint
ALTER TABLE "user_identity" ADD CONSTRAINT "user_identity_provider_id_identity_provider_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."identity_provider"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identity" ADD CONSTRAINT "user_identity_user_not_break_glass" FOREIGN KEY ("user_id","break_glass") REFERENCES "public"."app_user"("actor_id","break_glass") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_identity_user" ON "user_identity" USING btree ("user_id");