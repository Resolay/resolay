CREATE TABLE "github_app" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"app_id" bigint NOT NULL,
	"client_id" text NOT NULL,
	"slug" text NOT NULL,
	"account_id" bigint NOT NULL,
	"account" text NOT NULL,
	"installation_id" bigint,
	"private_key" "bytea" NOT NULL,
	"webhook_secrets" "bytea" NOT NULL,
	"listed_at" timestamp with time zone,
	CONSTRAINT "github_app_singleton" CHECK ("github_app"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "github_repository" (
	"github_id" bigint PRIMARY KEY NOT NULL,
	"app" smallint DEFAULT 1 NOT NULL,
	"owner" text NOT NULL,
	"name" text NOT NULL,
	"private" boolean NOT NULL,
	CONSTRAINT "github_repository_lower_case" CHECK ("github_repository"."owner" = lower("github_repository"."owner") AND "github_repository"."name" = lower("github_repository"."name"))
);
--> statement-breakpoint
ALTER TABLE "auth_audit" DROP CONSTRAINT "auth_audit_known_action";--> statement-breakpoint
ALTER TABLE "github_repository" ADD CONSTRAINT "github_repository_app_github_app_id_fk" FOREIGN KEY ("app") REFERENCES "public"."github_app"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_audit" ADD CONSTRAINT "auth_audit_known_action" CHECK ("auth_audit"."action" IN ('setup', 'login', 'logout', 'inviteAccept', 'adminCreate', 'resetPassword', 'setPolicy', 'auditRetentionChange', 'transferBreakGlass', 'breakGlass', 'deactivate', 'userUpdate', 'ssoLogin', 'ssoLink', 'ssoUnlink', 'identityProviderChange', 'clientAuth', 'totpEnable', 'totpDisable', 'totpReset', 'recoveryCodesRegenerate', 'oauthAuthorize', 'oauthClientPolicyChange', 'oauthClientDocumentApprove', 'oauthClientDocumentDisable', 'oauthClientAccessChange', 'oauthClientRegister', 'oauthClientDisable', 'oauthClientEnable', 'oauthClientSecretRotate', 'oauthRevoke', 'teamCreationChange', 'teamVisibilityChange', 'githubConnect', 'githubDisconnect', 'githubSecretChange'));