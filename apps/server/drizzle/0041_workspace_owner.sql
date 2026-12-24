ALTER TABLE "app_user" ADD COLUMN "owner" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "app_user" SET "owner" = true WHERE "role" = 'admin';--> statement-breakpoint
ALTER TABLE "app_user" ADD CONSTRAINT "app_user_owner" CHECK ("app_user"."owner" = ("app_user"."role" = 'admin'));