ALTER TABLE "auth_audit" DROP CONSTRAINT "auth_audit_known_action";--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "registration" text DEFAULT 'dynamic' NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
UPDATE "oauth_client" SET "registration" = 'document' WHERE "metadata_expires_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client" ALTER COLUMN "registration" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_created_by_actor_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_audit" ADD CONSTRAINT "auth_audit_known_action" CHECK ("auth_audit"."action" IN ('setup', 'login', 'logout', 'inviteAccept', 'adminCreate', 'resetPassword', 'setPolicy', 'transferBreakGlass', 'breakGlass', 'deactivate', 'userUpdate', 'ssoLogin', 'ssoLink', 'ssoUnlink', 'identityProviderChange', 'clientAuth', 'totpEnable', 'totpDisable', 'totpReset', 'recoveryCodesRegenerate', 'oauthAuthorize', 'oauthClientPolicyChange', 'oauthClientRegister', 'oauthClientDisable', 'oauthClientEnable', 'oauthClientSecretRotate', 'oauthRevoke'));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_registration" CHECK ("oauth_client"."registration" IN ('document', 'dynamic', 'admin'));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_document_expires" CHECK (("oauth_client"."registration" = 'document') = ("oauth_client"."metadata_expires_at" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_admin_creator" CHECK (("oauth_client"."registration" = 'admin') = ("oauth_client"."created_by" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_only_admin_disabled" CHECK ("oauth_client"."disabled_at" IS NULL OR "oauth_client"."registration" = 'admin');