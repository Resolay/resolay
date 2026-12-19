CREATE UNLOGGED TABLE "rate_limit_bucket" (
	"key" text PRIMARY KEY NOT NULL,
	"level" double precision NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_limit_bucket_level_not_negative" CHECK ("rate_limit_bucket"."level" >= 0)
);
