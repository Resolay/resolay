ALTER TABLE "app_user" ALTER COLUMN "owner" DROP EXPRESSION;--> statement-breakpoint
ALTER TABLE "app_user" ALTER COLUMN "owner" SET DEFAULT false;--> statement-breakpoint
ALTER TABLE "app_user" ADD CONSTRAINT "app_user_owner_is_admin" CHECK (NOT "app_user"."owner" OR "app_user"."role" = 'admin');--> statement-breakpoint
ALTER TABLE "app_user" ADD CONSTRAINT "app_user_break_glass_is_owner" CHECK (NOT "app_user"."break_glass" OR "app_user"."owner");