CREATE TABLE "outcome_update" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"outcome_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"health" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "outcome_update_health" CHECK ("outcome_update"."health" IN ('onTrack', 'atRisk', 'offTrack')),
	CONSTRAINT "outcome_update_body" CHECK ("outcome_update"."body" ~ '[^[:space:]]')
);
--> statement-breakpoint
ALTER TABLE "outcome_update" ADD CONSTRAINT "outcome_update_outcome_id_outcome_id_fk" FOREIGN KEY ("outcome_id") REFERENCES "public"."outcome"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outcome_update" ADD CONSTRAINT "outcome_update_author_id_actor_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outcome_update_latest" ON "outcome_update" USING btree ("outcome_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "outcome_update"."deleted_at" is null;