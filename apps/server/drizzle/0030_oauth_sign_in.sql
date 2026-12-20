CREATE TABLE "oauth_client" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"auth_method" text NOT NULL,
	"secret_hash" "bytea",
	"metadata_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_granted_at" timestamp with time zone,
	CONSTRAINT "oauth_client_secret_hash_unique" UNIQUE("secret_hash"),
	CONSTRAINT "oauth_client_auth_method" CHECK ("oauth_client"."auth_method" IN ('none', 'client_secret_basic', 'client_secret_post')),
	CONSTRAINT "oauth_client_secret_unless_public" CHECK (("oauth_client"."auth_method" = 'none') = ("oauth_client"."secret_hash" IS NULL)),
	CONSTRAINT "oauth_client_metadata_document_is_public" CHECK ("oauth_client"."metadata_expires_at" IS NULL OR "oauth_client"."auth_method" = 'none')
);
--> statement-breakpoint
CREATE TABLE "oauth_code" (
	"code_hash" "bytea" PRIMARY KEY NOT NULL,
	"grant_id" uuid NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_grant" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"resource" text NOT NULL,
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_grant_id_user" UNIQUE("id","user_id"),
	CONSTRAINT "oauth_grant_resource" CHECK ("oauth_grant"."resource" IN ('/mcp', '/mcp/readonly')),
	CONSTRAINT "oauth_grant_scopes" CHECK ("oauth_grant"."scopes" IN ('{read}', '{read,write}')),
	CONSTRAINT "oauth_grant_read_only_endpoint_reads" CHECK ("oauth_grant"."resource" = '/mcp' OR "oauth_grant"."scopes" = '{read}')
);
--> statement-breakpoint
CREATE TABLE "oauth_refresh_token" (
	"hash" "bytea" PRIMARY KEY NOT NULL,
	"grant_id" uuid NOT NULL,
	"access_token_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"replaced_by" "bytea"
);
--> statement-breakpoint
ALTER TABLE "api_token" DROP CONSTRAINT "api_token_agent_token_expires";--> statement-breakpoint
ALTER TABLE "api_token" DROP CONSTRAINT "api_token_named_only_when_personal";--> statement-breakpoint
ALTER TABLE "auth_audit" DROP CONSTRAINT "auth_audit_known_action";--> statement-breakpoint
ALTER TABLE "api_token" ADD COLUMN "grant_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_code" ADD CONSTRAINT "oauth_code_grant_id_oauth_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_client_id_oauth_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_client"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_grant_id_oauth_grant_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_grant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_access_token_id_api_token_id_fk" FOREIGN KEY ("access_token_id") REFERENCES "public"."api_token"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_replaced_by_oauth_refresh_token_hash_fk" FOREIGN KEY ("replaced_by") REFERENCES "public"."oauth_refresh_token"("hash") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_code_grant" ON "oauth_code" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "oauth_grant_user" ON "oauth_grant" USING btree ("user_id","client_id");--> statement-breakpoint
CREATE INDEX "oauth_grant_client" ON "oauth_grant" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_grant" ON "oauth_refresh_token" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_access_token" ON "oauth_refresh_token" USING btree ("access_token_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_replaced_by" ON "oauth_refresh_token" USING btree ("replaced_by");--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_grant_held_by_actor" FOREIGN KEY ("grant_id","actor_id") REFERENCES "public"."oauth_grant"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_token_grant" ON "api_token" USING btree ("grant_id");--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_access_token_expires" CHECK (("api_token"."kind" = 'human' AND "api_token"."grant_id" IS NULL) OR "api_token"."expires_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_grant_is_human" CHECK ("api_token"."grant_id" IS NULL OR "api_token"."kind" = 'human');--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_named_only_when_personal" CHECK (("api_token"."name" IS NOT NULL) = ("api_token"."kind" = 'human' AND "api_token"."grant_id" IS NULL));--> statement-breakpoint
ALTER TABLE "auth_audit" ADD CONSTRAINT "auth_audit_known_action" CHECK ("auth_audit"."action" IN ('setup', 'login', 'logout', 'inviteAccept', 'adminCreate', 'resetPassword', 'setPolicy', 'transferBreakGlass', 'breakGlass', 'deactivate', 'userUpdate', 'ssoLogin', 'ssoLink', 'ssoUnlink', 'identityProviderChange', 'clientAuth', 'totpEnable', 'totpDisable', 'totpReset', 'recoveryCodesRegenerate', 'oauthAuthorize', 'oauthRevoke'));