CREATE TABLE "view_display" (
	"view_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"preferences" jsonb NOT NULL,
	CONSTRAINT "view_display_view_id_user_id_pk" PRIMARY KEY("view_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "view_display" ADD CONSTRAINT "view_display_view_id_saved_view_id_fk" FOREIGN KEY ("view_id") REFERENCES "public"."saved_view"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "view_display" ADD CONSTRAINT "view_display_user_id_app_user_actor_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("actor_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "view_display_user" ON "view_display" USING btree ("user_id");