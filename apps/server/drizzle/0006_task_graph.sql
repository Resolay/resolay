CREATE TABLE "dependency" (
	"id" uuid DEFAULT uuidv7() NOT NULL,
	"blocker_id" uuid NOT NULL,
	"blocked_id" uuid NOT NULL,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dependency_blocker_id_blocked_id_pk" PRIMARY KEY("blocker_id","blocked_id"),
	CONSTRAINT "dependency_id" UNIQUE("id"),
	CONSTRAINT "dependency_not_on_itself" CHECK ("dependency"."blocker_id" <> "dependency"."blocked_id")
);
--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "dependency" ADD CONSTRAINT "dependency_blocker_id_task_id_fk" FOREIGN KEY ("blocker_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dependency" ADD CONSTRAINT "dependency_blocked_id_task_id_fk" FOREIGN KEY ("blocked_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dependency" ADD CONSTRAINT "dependency_created_by_id_actor_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dependency_blocked" ON "dependency" USING btree ("blocked_id");--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_parent_id_task_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_parent" ON "task" USING btree ("parent_id") WHERE "task"."parent_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_parent_is_not_self" CHECK ("task"."parent_id" <> "task"."id");