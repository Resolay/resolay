CREATE TABLE "user_recovery_code" (
	"user_id" uuid NOT NULL,
	"code_hash" "bytea" NOT NULL,
	CONSTRAINT "user_recovery_code_user_id_code_hash_pk" PRIMARY KEY("user_id","code_hash")
);
--> statement-breakpoint
CREATE TABLE "user_totp" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"secret" "bytea" NOT NULL,
	"last_used_step" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_totp_last_used_step_positive" CHECK ("user_totp"."last_used_step" > 0)
);
--> statement-breakpoint
CREATE TABLE "user_totp_enrollment" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"completed_count" integer NOT NULL,
	CONSTRAINT "user_totp_enrollment_completed_count_positive" CHECK ("user_totp_enrollment"."completed_count" > 0)
);
--> statement-breakpoint
ALTER TABLE "user_recovery_code" ADD CONSTRAINT "user_recovery_code_user_id_user_totp_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user_totp"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_totp" ADD CONSTRAINT "user_totp_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_totp_enrollment" ADD CONSTRAINT "user_totp_enrollment_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_audit_failure_user_at" ON "auth_audit" USING btree ("user_id","at") WHERE "auth_audit"."outcome" = 'failure';