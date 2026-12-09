CREATE TABLE "view_preferences" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"type" text NOT NULL,
	"view_type" text NOT NULL,
	"project_id" uuid,
	"user_id" uuid,
	"preferences" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "view_preferences_scope" UNIQUE NULLS NOT DISTINCT("type","view_type","project_id","user_id"),
	CONSTRAINT "view_preferences_type" CHECK ("view_preferences"."type" IN ('user', 'workspace')),
	CONSTRAINT "view_preferences_view_type" CHECK ("view_preferences"."view_type" IN ('allTasks', 'myTasks', 'myTasksCreatedByMe', 'myTasksSubscribedTo', 'myTasksActivity')),
	CONSTRAINT "view_preferences_owner" CHECK (("view_preferences"."type" = 'user') = ("view_preferences"."user_id" IS NOT NULL)),
	CONSTRAINT "view_preferences_project" CHECK (("view_preferences"."view_type" = 'allTasks') = ("view_preferences"."project_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "view_preferences" ADD CONSTRAINT "view_preferences_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "view_preferences" ADD CONSTRAINT "view_preferences_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "view_preferences_user" ON "view_preferences" USING btree ("user_id");