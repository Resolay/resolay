CREATE INDEX "comment_parent" ON "comment" USING btree ("parent_id","task_id") WHERE "comment"."parent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "favorite_team" ON "favorite" USING btree ("team_id") WHERE "favorite"."team_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "favorite_task" ON "favorite" USING btree ("task_id") WHERE "favorite"."task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idempotency_key_tasks" ON "idempotency_key" USING gin ((array[
  response_body #>> '{task,id}', response_body ->> 'taskId',
  response_body ->> 'blockerId', response_body ->> 'blockedId',
  case when response_body ? 'identifier' then response_body ->> 'id' end
]));--> statement-breakpoint
CREATE INDEX "notification_task" ON "notification" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "notification_comment" ON "notification" USING btree ("comment_id") WHERE "notification"."comment_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "notification_email_ids" ON "notification_email" USING gin ("notification_ids");--> statement-breakpoint
CREATE INDEX "push_delivery_notification" ON "push_delivery" USING btree ("notification_id");--> statement-breakpoint
CREATE INDEX "task_project_id" ON "task" USING btree ("project_id","id");--> statement-breakpoint
CREATE INDEX "task_label_group" ON "task_label" USING btree ("group_id") WHERE "task_label"."group_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "view_preferences_project_id" ON "view_preferences" USING btree ("project_id") WHERE "view_preferences"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "webhook_subscription_team" ON "webhook_subscription" USING btree ("team_id") WHERE "webhook_subscription"."team_id" IS NOT NULL;