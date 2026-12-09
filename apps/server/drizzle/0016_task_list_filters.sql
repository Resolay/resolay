CREATE INDEX "comment_author" ON "comment" USING btree ("author_id","created_at");--> statement-breakpoint
CREATE INDEX "task_creator" ON "task" USING btree ("creator_id");--> statement-breakpoint
CREATE INDEX "task_assignee" ON "task" USING btree ("assignee_id") WHERE "task"."assignee_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_change_actor" ON "task_change" USING btree ("actor_id","created_at");