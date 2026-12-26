ALTER TABLE "task" ADD COLUMN "status_since" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "holder_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "awaits_holder" boolean DEFAULT false NOT NULL;--> statement-breakpoint
WITH "entry" AS (
	SELECT "id", "task_id", "actor_id", "created_at", "changes",
		count("changes" -> 'assigneeId') OVER "history" AS "assignments",
		count("changes" -> 'delegateId') OVER "history" AS "delegations"
	FROM "task_change"
	WHERE "changes" ?| ARRAY['statusId', 'assigneeId', 'delegateId']
	WINDOW "history" AS (PARTITION BY "task_id" ORDER BY "id")
), "held" AS (
	SELECT *, coalesce(
		first_value("changes" #>> '{delegateId,to}') OVER (PARTITION BY "task_id", "delegations" ORDER BY "id"),
		first_value("changes" #>> '{assigneeId,to}') OVER (PARTITION BY "task_id", "assignments" ORDER BY "id")
	) AS "holder"
	FROM "entry"
), "step" AS (
	SELECT "held".*,
		"holder" IS DISTINCT FROM lag("holder") OVER (PARTITION BY "task_id" ORDER BY "held"."id") AS "changes_hands",
		"left"."type" IN ('completed', 'canceled') AND "entered"."type" NOT IN ('completed', 'canceled') AS "reopened"
	FROM "held"
	LEFT JOIN "status" AS "left" ON "left"."id" = ("changes" #>> '{statusId,from}')::uuid
	LEFT JOIN "status" AS "entered" ON "entered"."id" = ("changes" #>> '{statusId,to}')::uuid
), "times" AS (
	SELECT "task_id",
		max("created_at") FILTER (WHERE "changes" ? 'statusId') AS "status_since",
		max("created_at") FILTER (WHERE "changes_hands" OR ("changes" ? 'statusId' AND "reopened" IS NOT FALSE)) AS "holder_since"
	FROM "step"
	GROUP BY "task_id"
), "given" AS (
	SELECT DISTINCT ON ("task_id") "task_id", "id", "actor_id"
	FROM "step"
	WHERE "changes_hands" OR "reopened"
	ORDER BY "task_id", "id" DESC
)
UPDATE "task" SET
	"status_since" = date_trunc('milliseconds', coalesce("times"."status_since", "task"."created_at")),
	"holder_since" = CASE WHEN "task"."holder_id" IS NOT NULL THEN date_trunc('milliseconds', coalesce("times"."holder_since", "task"."created_at")) END,
	"awaits_holder" = coalesce("given"."actor_id" <> "task"."holder_id" AND NOT EXISTS (
		SELECT 1 FROM "task_change" AS "later"
		WHERE "later"."task_id" = "task"."id" AND "later"."id" > "given"."id"
			AND "later"."actor_id" = "task"."holder_id" AND "later"."changes" ? 'statusId'
	), false)
FROM "task" AS "filled"
LEFT JOIN "times" ON "times"."task_id" = "filled"."id"
LEFT JOIN "given" ON "given"."task_id" = "filled"."id"
WHERE "filled"."id" = "task"."id";
