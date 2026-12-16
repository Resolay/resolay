CREATE TABLE "sign_in_link" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sign_in_link_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "sign_in_link_expires_after_creation" CHECK ("sign_in_link"."expires_at" > "sign_in_link"."created_at")
);
--> statement-breakpoint
ALTER TABLE "sign_in_link" ADD CONSTRAINT "sign_in_link_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
UPDATE "workspace" SET "settings" = ("settings" - 'localLogin') || jsonb_build_object('passwordSignIn', "settings" ->> 'localLogin' IS DISTINCT FROM 'admins');