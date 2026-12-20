CREATE TABLE "oauth_client_approval" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"client_id" text NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"approved_by" uuid NOT NULL,
	"approved_at" timestamp with time zone NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_client_approval_clientId_unique" UNIQUE("client_id"),
	CONSTRAINT "oauth_client_approval_redirect_uris" CHECK (cardinality("oauth_client_approval"."redirect_uris") BETWEEN 1 AND 20)
);
--> statement-breakpoint
ALTER TABLE "auth_audit" DROP CONSTRAINT "auth_audit_known_action";--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "fetched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "oauth_grant" ADD COLUMN "redirect_uri" text;--> statement-breakpoint
ALTER TABLE "oauth_client_approval" ADD CONSTRAINT "oauth_client_approval_approved_by_actor_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_audit" ADD CONSTRAINT "auth_audit_known_action" CHECK ("auth_audit"."action" IN ('setup', 'login', 'logout', 'inviteAccept', 'adminCreate', 'resetPassword', 'setPolicy', 'transferBreakGlass', 'breakGlass', 'deactivate', 'userUpdate', 'ssoLogin', 'ssoLink', 'ssoUnlink', 'identityProviderChange', 'clientAuth', 'totpEnable', 'totpDisable', 'totpReset', 'recoveryCodesRegenerate', 'oauthAuthorize', 'oauthClientPolicyChange', 'oauthClientDocumentApprove', 'oauthClientDocumentDisable', 'oauthClientRegister', 'oauthClientDisable', 'oauthClientEnable', 'oauthClientSecretRotate', 'oauthRevoke'));
--> statement-breakpoint
UPDATE "oauth_grant"
SET "redirect_uri" = "oauth_code"."redirect_uri"
FROM "oauth_code"
WHERE "oauth_code"."grant_id" = "oauth_grant"."id";
